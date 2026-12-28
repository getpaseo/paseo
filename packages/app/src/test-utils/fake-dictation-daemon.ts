import type { ConnectionState } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { DaemonDictationClientSource } from "@/dictation";

export interface FakeDictationDaemonOptions {
  connected?: boolean;
  startDictationStream?: DaemonDictationClientSource["startDictationStream"];
  sendDictationStreamChunk?: DaemonDictationClientSource["sendDictationStreamChunk"];
  finishDictationStream?: DaemonDictationClientSource["finishDictationStream"];
}

export interface FakeDictationDaemon {
  client: DaemonDictationClientSource;
  /** Partial DaemonClient surface for host-level test fixtures. */
  answers: Partial<DaemonClient>;
  started: string[];
  chunkStreams: string[];
  chunks: Array<{ dictationId: string; seq: number }>;
  chunkPayloads: Array<{ dictationId: string; seq: number; audio: string; format: string }>;
  finishing: string[];
  cancelled: string[];
  setConnected(connected: boolean): void;
  setConnectionState(next: ConnectionState): void;
  emitPartial(dictationId: string, text: string): void;
  emitStreamError(dictationId: string, error: string, retryable?: boolean): void;
  waitFor(predicate: () => boolean): Promise<void>;
}

/** Shared in-memory dictation stream client for browser tests. */
export function createFakeDictationDaemon(
  options?: FakeDictationDaemonOptions,
): FakeDictationDaemon {
  let connectionState: ConnectionState =
    options?.connected === false ? { status: "disconnected" } : { status: "connected" };
  const connectionListeners = new Set<(status: ConnectionState) => void>();
  const rawListeners = new Set<(message: SessionOutboundMessage) => void>();
  const observers = new Set<() => void>();

  const started: string[] = [];
  const chunkStreams: string[] = [];
  const chunks: Array<{ dictationId: string; seq: number }> = [];
  const chunkPayloads: Array<{ dictationId: string; seq: number; audio: string; format: string }> =
    [];
  const finishing: string[] = [];
  const cancelled: string[] = [];

  const notify = () => {
    for (const observer of Array.from(observers)) {
      observer();
    }
  };

  const emitRaw = (message: SessionOutboundMessage) => {
    for (const listener of Array.from(rawListeners)) {
      listener(message);
    }
    notify();
  };

  const setConnectionState = (next: ConnectionState) => {
    connectionState = next;
    for (const listener of Array.from(connectionListeners)) {
      listener(next);
    }
    notify();
  };

  const finishDictationStream: DaemonDictationClientSource["finishDictationStream"] = (
    dictationId,
    finalSeq,
  ) => {
    finishing.push(dictationId);
    notify();
    if (options?.finishDictationStream) {
      return options.finishDictationStream(dictationId, finalSeq);
    }
    return new Promise(() => {});
  };

  const startDictationStream: DaemonDictationClientSource["startDictationStream"] = (
    dictationId,
    format,
    startOptions,
  ) => {
    started.push(dictationId);
    notify();
    if (options?.startDictationStream) {
      return options.startDictationStream(dictationId, format, startOptions);
    }
    return Promise.resolve();
  };

  const sendDictationStreamChunk: DaemonDictationClientSource["sendDictationStreamChunk"] = (
    dictationId,
    seq,
    audio,
    format,
  ) => {
    chunkStreams.push(dictationId);
    chunks.push({ dictationId, seq });
    chunkPayloads.push({ dictationId, seq, audio, format });
    notify();
    if (options?.sendDictationStreamChunk) {
      return options.sendDictationStreamChunk(dictationId, seq, audio, format);
    }
    queueMicrotask(() => {
      emitRaw({ type: "dictation_stream_ack", payload: { dictationId, ackSeq: seq } });
    });
    return Promise.resolve();
  };

  const client: DaemonDictationClientSource = {
    get isConnected() {
      return connectionState.status === "connected";
    },
    subscribeConnectionStatus: (listener) => {
      connectionListeners.add(listener);
      listener(connectionState);
      return () => {
        connectionListeners.delete(listener);
      };
    },
    subscribeRawMessages: (listener) => {
      rawListeners.add(listener);
      return () => {
        rawListeners.delete(listener);
      };
    },
    startDictationStream,
    sendDictationStreamChunk,
    finishDictationStream,
    cancelDictationStream: (dictationId) => {
      cancelled.push(dictationId);
      notify();
    },
  };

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
    chunkPayloads,
    finishing,
    cancelled,
    setConnected: (connected: boolean) => {
      setConnectionState(connected ? { status: "connected" } : { status: "disconnected" });
    },
    setConnectionState,
    emitPartial: (dictationId: string, text: string) => {
      emitRaw({ type: "dictation_stream_partial", payload: { dictationId, text } });
    },
    emitStreamError: (dictationId: string, error: string, retryable = true) => {
      emitRaw({
        type: "dictation_stream_error",
        payload: { dictationId, error, retryable },
      });
    },
    waitFor: (predicate: () => boolean) => {
      if (predicate()) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const check = () => {
          if (predicate()) {
            observers.delete(check);
            resolve();
          }
        };
        observers.add(check);
      });
    },
  };
}
