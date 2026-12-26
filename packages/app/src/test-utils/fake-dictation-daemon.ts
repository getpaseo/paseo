import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { DictationClient } from "@/hooks/use-dictation.shared";

export interface FakeDictationDaemon {
  client: DictationClient;
  /** Partial DaemonClient surface for host-level test fixtures. */
  answers: Partial<DaemonClient>;
  started: string[];
  chunkStreams: string[];
  chunks: Array<{ dictationId: string; seq: number }>;
  finishing: string[];
  cancelled: string[];
}

/** Shared in-memory dictation stream client for browser tests. */
export function createFakeDictationDaemon(options?: {
  finishDictationStream?: DictationClient["finishDictationStream"];
}): FakeDictationDaemon {
  const listeners = new Set<(message: SessionOutboundMessage) => void>();
  const started: string[] = [];
  const chunkStreams: string[] = [];
  const chunks: Array<{ dictationId: string; seq: number }> = [];
  const finishing: string[] = [];
  const cancelled: string[] = [];

  const finishDictationStream: DictationClient["finishDictationStream"] = (
    dictationId,
    finalSeq,
  ) => {
    finishing.push(dictationId);
    if (options?.finishDictationStream) {
      return options.finishDictationStream(dictationId, finalSeq);
    }
    return new Promise(() => {});
  };

  const client = {
    isConnected: true,
    subscribeConnectionStatus: () => () => {},
    on: () => () => {},
    subscribeRawMessages: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    startDictationStream: async (dictationId) => {
      started.push(dictationId);
    },
    sendDictationStreamChunk: (dictationId, seq) => {
      chunkStreams.push(dictationId);
      chunks.push({ dictationId, seq });
      queueMicrotask(() => {
        for (const listener of listeners) {
          listener({ type: "dictation_stream_ack", payload: { dictationId, ackSeq: seq } });
        }
      });
      return Promise.resolve();
    },
    finishDictationStream,
    cancelDictationStream: (dictationId) => {
      cancelled.push(dictationId);
    },
  } satisfies DictationClient;

  return {
    client,
    answers: {
      subscribeRawMessages: client.subscribeRawMessages,
      startDictationStream: client.startDictationStream,
      sendDictationStreamChunk: client.sendDictationStreamChunk,
      finishDictationStream: client.finishDictationStream,
      cancelDictationStream: client.cancelDictationStream,
    },
    started,
    chunkStreams,
    chunks,
    finishing,
    cancelled,
  };
}
