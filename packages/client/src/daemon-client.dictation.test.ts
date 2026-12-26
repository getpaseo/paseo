import { afterEach, describe, expect, test, vi } from "vitest";
import { DaemonClient, DaemonConnectionError, type DaemonTransport } from "./daemon-client.js";
import { DictationStreamError } from "./index.js";

interface FakeDictationTransport {
  transport: DaemonTransport;
  sent: Array<{ type: string; message?: Record<string, unknown> }>;
  nextSendReject: Error | null;
  triggerOpen(): void;
  triggerClose(): void;
  triggerSessionMessage(message: Record<string, unknown>): void;
}

function createFakeTransport(): FakeDictationTransport {
  const sent: Array<{ type: string; message?: Record<string, unknown> }> = [];
  const openHandlers = new Set<() => void>();
  const messageHandlers = new Set<(data: unknown, isBinary: boolean) => void | Promise<void>>();
  const closeHandlers = new Set<(event?: unknown) => void>();
  const errorHandlers = new Set<(event?: unknown) => void>();

  const state: FakeDictationTransport = {
    sent,
    nextSendReject: null,
    triggerOpen() {
      for (const handler of openHandlers) {
        handler();
      }
      state.triggerSessionMessage({
        type: "status",
        payload: {
          status: "server_info",
          serverId: "srv_dictation_test",
          hostname: null,
          version: null,
          features: { ownedSubscriptions: true },
        },
      });
    },
    triggerClose() {
      for (const handler of closeHandlers) {
        handler({ code: 1006, reason: "connection lost" });
      }
    },
    triggerSessionMessage(message) {
      const encoded = JSON.stringify({ type: "session", message });
      for (const handler of messageHandlers) {
        void handler(encoded, false);
      }
    },
    transport: {
      onOpen(handler) {
        openHandlers.add(handler);
        return () => openHandlers.delete(handler);
      },
      onMessage(handler) {
        messageHandlers.add(handler);
        return () => messageHandlers.delete(handler);
      },
      onClose(handler) {
        closeHandlers.add(handler);
        return () => closeHandlers.delete(handler);
      },
      onError(handler) {
        errorHandlers.add(handler);
        return () => errorHandlers.delete(handler);
      },
      send(data) {
        if (typeof data !== "string") {
          return;
        }
        const parsed = JSON.parse(data) as {
          type: string;
          message?: Record<string, unknown>;
        };
        sent.push(parsed);
        if (state.nextSendReject) {
          const error = state.nextSendReject;
          state.nextSendReject = null;
          return Promise.reject(error);
        }
      },
      close() {
        state.triggerClose();
      },
    },
  };

  return state;
}

const clients: DaemonClient[] = [];

async function connectClient(): Promise<{
  client: DaemonClient;
  fake: FakeDictationTransport;
}> {
  const fake = createFakeTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "clsk_dictation_unit_test",
    reconnect: { enabled: false },
    transportFactory: () => fake.transport,
  });
  clients.push(client);
  const connecting = client.connect();
  fake.triggerOpen();
  await connecting;
  return { client, fake };
}

afterEach(async () => {
  while (clients.length > 0) {
    await clients.pop()?.close();
  }
  vi.useRealTimers();
});

describe("DaemonClient dictation stream SDK", () => {
  test("sendDictationStreamChunk returns a promise that rejects when transport send rejects", async () => {
    const { client, fake } = await connectClient();
    fake.nextSendReject = new Error("socket send buffer full");

    const promise = client.sendDictationStreamChunk(
      "dict-1",
      0,
      "AAAA",
      "audio/pcm;rate=16000;bits=16",
    );

    await expect(promise).rejects.toThrow("socket send buffer full");
  });

  test("sendDictationStreamChunk rejects when the client is disconnected", async () => {
    const { client, fake } = await connectClient();
    fake.triggerClose();

    const promise = client.sendDictationStreamChunk(
      "dict-1",
      0,
      "AAAA",
      "audio/pcm;rate=16000;bits=16",
    );

    await expect(promise).rejects.toBeInstanceOf(DaemonConnectionError);
  });

  test("startDictationStream honors custom timeoutMs and throws retryable DictationStreamError", async () => {
    vi.useFakeTimers();
    const { client } = await connectClient();

    const startPromise = client.startDictationStream("dict-timeout", "pcm", {
      timeoutMs: 15_000,
    });
    const caughtPromise = startPromise.then(
      () => null,
      (error) => error,
    );

    await vi.advanceTimersByTimeAsync(14_999);
    let settledEarly = false;
    void caughtPromise.then(() => {
      settledEarly = true;
      return undefined;
    });
    await Promise.resolve();
    expect(settledEarly).toBe(false);

    await vi.advanceTimersByTimeAsync(2);
    const error = await caughtPromise;
    expect(error).toBeInstanceOf(DictationStreamError);
    if (error instanceof DictationStreamError) {
      expect(error.retryable).toBe(true);
      expect(error.reasonCode).toBe("DAEMON_REQUEST_TIMEOUT");
      expect(error.message).toContain("15000ms");
    }
  });

  test("startDictationStream defaults to 30000ms timeout when options are omitted", async () => {
    vi.useFakeTimers();
    const { client } = await connectClient();

    const startPromise = client.startDictationStream("dict-default-timeout", "pcm");
    const caughtPromise = startPromise.then(
      () => null,
      (error) => error,
    );

    await vi.advanceTimersByTimeAsync(29_999);
    let settledEarly = false;
    void caughtPromise.then(() => {
      settledEarly = true;
      return undefined;
    });
    await Promise.resolve();
    expect(settledEarly).toBe(false);

    await vi.advanceTimersByTimeAsync(2);
    const error = await caughtPromise;
    expect(error).toBeInstanceOf(DictationStreamError);
    if (error instanceof DictationStreamError) {
      expect(error.retryable).toBe(true);
      expect(error.reasonCode).toBe("DAEMON_REQUEST_TIMEOUT");
      expect(error.message).toContain("30000ms");
    }
  });

  test("startDictationStream preserves server retryable, reasonCode, and missingModelIds", async () => {
    const { client, fake } = await connectClient();

    const startPromise = client.startDictationStream("dict-err", "pcm");
    fake.triggerSessionMessage({
      type: "dictation_stream_error",
      payload: {
        dictationId: "dict-err",
        error: "Required speech models are not installed",
        retryable: false,
        reasonCode: "SPEECH_MODELS_MISSING",
        missingModelIds: ["sherpa-onnx-en", "silero-vad"],
      },
    });

    const caught = await startPromise.then(
      () => null,
      (error) => error,
    );
    expect(caught).toBeInstanceOf(DictationStreamError);
    if (caught instanceof DictationStreamError) {
      expect(caught.message).toBe("Required speech models are not installed");
      expect(caught.retryable).toBe(false);
      expect(caught.reasonCode).toBe("SPEECH_MODELS_MISSING");
      expect(caught.missingModelIds).toEqual(["sherpa-onnx-en", "silero-vad"]);
    }
  });

  test("startDictationStream rejects with retryable disconnect DictationStreamError when socket closes", async () => {
    const { client, fake } = await connectClient();

    const startPromise = client.startDictationStream("dict-drop", "pcm");
    fake.triggerClose();

    const caught = await startPromise.then(
      () => null,
      (error) => error,
    );
    expect(caught).toBeInstanceOf(DictationStreamError);
    if (caught instanceof DictationStreamError) {
      expect(caught.retryable).toBe(true);
      expect(caught.reasonCode).toBe("DAEMON_CONNECTION_LOST");
      expect(caught.cause).toBeInstanceOf(DaemonConnectionError);
    }
  });

  test("finishDictationStream preserves server retryable, reasonCode, and missingModelIds", async () => {
    const { client, fake } = await connectClient();

    const finishPromise = client.finishDictationStream("dict-fin-err", 3);
    fake.triggerSessionMessage({
      type: "dictation_stream_error",
      payload: {
        dictationId: "dict-fin-err",
        error: "Transcription worker crashed",
        retryable: true,
        reasonCode: "STT_WORKER_CRASH",
        missingModelIds: ["whisper-small"],
      },
    });

    const caught = await finishPromise.then(
      () => null,
      (error) => error,
    );
    expect(caught).toBeInstanceOf(DictationStreamError);
    if (caught instanceof DictationStreamError) {
      expect(caught.message).toBe("Transcription worker crashed");
      expect(caught.retryable).toBe(true);
      expect(caught.reasonCode).toBe("STT_WORKER_CRASH");
      expect(caught.missingModelIds).toEqual(["whisper-small"]);
    }
  });

  test("finishDictationStream rejects with retryable DictationStreamError on finalization timeout", async () => {
    vi.useFakeTimers();
    const { client, fake } = await connectClient();

    const finishPromise = client.finishDictationStream("dict-fin-timeout", 0);
    const caughtPromise = finishPromise.then(
      () => null,
      (error) => error,
    );

    fake.triggerSessionMessage({
      type: "dictation_stream_finish_accepted",
      payload: {
        dictationId: "dict-fin-timeout",
        timeoutMs: 100,
      },
    });

    await vi.advanceTimersByTimeAsync(5_101);
    const caught = await caughtPromise;
    expect(caught).toBeInstanceOf(DictationStreamError);
    if (caught instanceof DictationStreamError) {
      expect(caught.retryable).toBe(true);
      expect(caught.reasonCode).toBe("DAEMON_REQUEST_TIMEOUT");
      expect(caught.message).toContain("Timeout waiting for dictation finalization (5100ms)");
    }
  });
});
