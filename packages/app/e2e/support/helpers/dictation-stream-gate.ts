import {
  DictationStreamCancelMessageSchema,
  DictationStreamChunkMessageSchema,
  DictationStreamFinishMessageSchema,
  DictationStreamStartMessageSchema,
} from "@getpaseo/protocol/messages";
import { expect } from "../fixtures";
import type { DaemonWebSocketGate } from "./daemon-websocket-gate";

interface RecordedStream {
  dictationId: string;
  chunks: Map<number, Buffer>;
  finalSeq: number | null;
  cancelled: boolean;
}

export interface DictationStreamFailure {
  error: string;
  retryable: boolean;
}

interface DictationGateBehavior {
  holdStart?: (attemptIndex: number) => boolean;
  failChunk?: (attemptIndex: number, seq: number) => DictationStreamFailure | null;
  /** Leaves a stream's chunks unanswered. The live microphone sends the next one after a change. */
  holdChunks?: (attemptIndex: number) => boolean;
  holdFinish?: boolean;
  failFinish?: (attemptIndex: number) => DictationStreamFailure | null;
  transcriptText: string;
}

function streamErrorReply(dictationId: string, failure: DictationStreamFailure) {
  return { reply: { type: "dictation_stream_error", payload: { dictationId, ...failure } } };
}

export type DictationStreamController = ReturnType<typeof createDictationStreamController>;

/** Answers dictation streams in the browser's socket, so a spec picks when the host stalls or fails. */
export function createDictationStreamController(gate: DaemonWebSocketGate) {
  const streams = new Map<string, RecordedStream>();
  const streamOrder: string[] = [];
  let behavior: DictationGateBehavior = { transcriptText: "Transcribed dictation" };

  gate.setServerMessageTransformer((message) => {
    const payload = message.payload;
    if (
      message.type !== "status" ||
      !payload ||
      typeof payload !== "object" ||
      (payload as { status?: unknown }).status !== "server_info"
    ) {
      return false;
    }
    (payload as Record<string, unknown>).capabilities = {
      voice: {
        dictation: { enabled: true, reason: "" },
        voice: { enabled: false, reason: "Realtime voice disabled in dictation decoupling spec." },
      },
    };
    return true;
  });

  gate.routeClientRequests((request) => {
    if (request.type === "dictation_stream_start") {
      const parsed = DictationStreamStartMessageSchema.parse(request);
      const attemptIndex = streamOrder.length;
      streamOrder.push(parsed.dictationId);
      streams.set(parsed.dictationId, {
        dictationId: parsed.dictationId,
        chunks: new Map(),
        finalSeq: null,
        cancelled: false,
      });
      if (behavior.holdStart?.(attemptIndex)) {
        return "hold";
      }
      return {
        reply: {
          type: "dictation_stream_ack",
          payload: { dictationId: parsed.dictationId, ackSeq: -1 },
        },
      };
    }

    if (request.type === "dictation_stream_chunk") {
      const parsed = DictationStreamChunkMessageSchema.parse(request);
      const stream = streams.get(parsed.dictationId);
      if (!stream) {
        throw new Error(`Received chunk for unknown dictation stream ${parsed.dictationId}`);
      }
      const bytes = Buffer.from(parsed.audio, "base64");
      expect(bytes.byteLength).toBeGreaterThan(0);
      stream.chunks.set(parsed.seq, bytes);

      const attemptIndex = streamOrder.indexOf(parsed.dictationId);
      const failure = behavior.failChunk?.(attemptIndex, parsed.seq) ?? null;
      if (failure) {
        return streamErrorReply(parsed.dictationId, failure);
      }
      if (behavior.holdChunks?.(attemptIndex)) {
        return "hold";
      }
      return {
        reply: {
          type: "dictation_stream_ack",
          payload: { dictationId: parsed.dictationId, ackSeq: parsed.seq },
        },
      };
    }

    if (request.type === "dictation_stream_finish") {
      const parsed = DictationStreamFinishMessageSchema.parse(request);
      const stream = streams.get(parsed.dictationId);
      if (!stream) {
        throw new Error(`Received finish for unknown dictation stream ${parsed.dictationId}`);
      }
      stream.finalSeq = parsed.finalSeq;
      const failure = behavior.failFinish?.(streamOrder.indexOf(parsed.dictationId)) ?? null;
      if (failure) {
        return streamErrorReply(parsed.dictationId, failure);
      }
      if (behavior.holdFinish) {
        return "hold";
      }
      return {
        reply: {
          type: "dictation_stream_final",
          payload: { dictationId: parsed.dictationId, text: behavior.transcriptText },
        },
      };
    }

    if (request.type === "dictation_stream_cancel") {
      const parsed = DictationStreamCancelMessageSchema.parse(request);
      const stream = streams.get(parsed.dictationId);
      if (stream) {
        stream.cancelled = true;
      }
      return "hold";
    }

    return null;
  }, "Unhandled dictation route error");

  return {
    configure(next: DictationGateBehavior) {
      behavior = next;
    },
    resetStreams() {
      streams.clear();
      streamOrder.length = 0;
    },
    getStreamCount: () => streamOrder.length,
    getStreamAt: (index: number): RecordedStream | undefined => {
      const id = streamOrder[index];
      return id ? streams.get(id) : undefined;
    },
  };
}
