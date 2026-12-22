/**
 * @vitest-environment jsdom
 */
import type { ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { createInstance } from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { en } from "@/i18n/resources/en";
import { useDictation } from "./use-dictation";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTranslator() {
  const instance = createInstance();
  void instance.use(initReactI18next).init({
    compatibilityJSON: "v4",
    lng: "en",
    fallbackLng: "en",
    resources: { en: { translation: en } },
    initAsync: false,
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });
  return instance;
}

class FakeProcessorNode {
  onaudioprocess:
    | ((event: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void)
    | null = null;
  connect = vi.fn();
  disconnect = vi.fn();
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  sampleRate = 16000;
  destination = {};
  processor = new FakeProcessorNode();
  close = vi.fn(async () => {});
  createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
  createScriptProcessor = vi.fn(() => this.processor);
  createGain = vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() }));

  constructor() {
    FakeAudioContext.instances.push(this);
  }
}

type FakeRawMessageListener = (message: SessionOutboundMessage) => void;

class FakeDaemonClient {
  isConnected = true;
  finishes: Array<{ dictationId: string; finalSeq: number }> = [];
  finishImpl: (() => Promise<{ dictationId: string; text: string }>) | null = null;
  private readonly rawMessageListeners = new Set<FakeRawMessageListener>();

  async startDictationStream(): Promise<void> {}

  sendDictationStreamChunk(dictationId: string, seq: number): void {
    this.emitAck(dictationId, seq);
  }

  subscribeRawMessages(handler: FakeRawMessageListener): () => void {
    this.rawMessageListeners.add(handler);
    return () => {
      this.rawMessageListeners.delete(handler);
    };
  }

  subscribeConnectionStatus(): () => void {
    return () => {};
  }

  on(): () => void {
    return () => {};
  }

  emitAck(dictationId: string, ackSeq: number): void {
    const message = {
      type: "dictation_stream_ack",
      payload: { dictationId, ackSeq },
    } as SessionOutboundMessage;
    for (const listener of this.rawMessageListeners) {
      listener(message);
    }
  }

  async finishDictationStream(
    dictationId: string,
    finalSeq: number,
  ): Promise<{ dictationId: string; text: string }> {
    this.finishes.push({ dictationId, finalSeq });
    if (this.finishImpl) {
      return this.finishImpl();
    }
    return { dictationId, text: "hello" };
  }

  cancelDictationStream(): void {}
}

function installAudioGlobals(getUserMedia: () => Promise<unknown>) {
  FakeAudioContext.instances = [];
  Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  Object.defineProperty(window.navigator, "mediaDevices", {
    value: { getUserMedia: vi.fn(getUserMedia) },
    configurable: true,
  });
  Object.defineProperty(window, "AudioContext", {
    value: FakeAudioContext,
    configurable: true,
  });
}

function makeFakeStream() {
  const track = { stop: vi.fn() };
  const stream = { getTracks: () => [track] };
  return { track, stream: stream as unknown as MediaStream };
}

function renderDictation(client: FakeDaemonClient) {
  const onTranscript = vi.fn();
  const onPermanentFailure = vi.fn();
  const onError = vi.fn();
  const i18n = makeTranslator();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
  );
  const rendered = renderHook(
    () =>
      useDictation({
        client: client as unknown as Parameters<typeof useDictation>[0]["client"],
        onTranscript,
        onPermanentFailure,
        onError,
      }),
    { wrapper },
  );
  return { ...rendered, onTranscript, onPermanentFailure, onError };
}

async function flushMicrotasks(times = 30): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useDictation", () => {
  it("does not start capture when cancel lands while getUserMedia is pending", async () => {
    const mic = createDeferred<MediaStream>();
    installAudioGlobals(() => mic.promise);
    const { track, stream } = makeFakeStream();
    const client = new FakeDaemonClient();
    const { result, onTranscript } = renderDictation(client);

    let startPromise: Promise<void> = Promise.resolve();
    act(() => {
      startPromise = result.current.startDictation();
    });
    await act(async () => {
      await result.current.cancelDictation();
    });

    mic.resolve(stream);
    await act(async () => {
      await startPromise;
    });

    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(FakeAudioContext.instances).toHaveLength(0);
    expect(result.current.isRecording).toBe(false);
    expect(onTranscript).not.toHaveBeenCalled();
  });

  async function setupFailedDictation() {
    const { stream } = makeFakeStream();
    installAudioGlobals(async () => stream);
    const client = new FakeDaemonClient();
    const rendered = renderDictation(client);
    const { result } = rendered;

    await act(async () => {
      await result.current.startDictation();
    });
    expect(result.current.isRecording).toBe(true);

    const processor = FakeAudioContext.instances[0].processor;
    act(() => {
      processor.onaudioprocess?.({
        inputBuffer: { getChannelData: () => new Float32Array(4096) },
      });
    });

    client.finishImpl = () => Promise.reject(new Error("finish failed"));
    await act(async () => {
      await result.current.confirmDictation();
    });
    expect(result.current.status).toBe("failed");
    expect(client.finishes).toHaveLength(1);

    return { ...rendered, client };
  }

  it("does not deliver a transcript when the failed dictation is discarded while retry finish is pending", async () => {
    const { result, client, onTranscript } = await setupFailedDictation();
    const deferredFinish = createDeferred<{ dictationId: string; text: string }>();
    client.finishImpl = () => deferredFinish.promise;

    let retryPromise: Promise<void> = Promise.resolve();
    act(() => {
      retryPromise = result.current.retryFailedDictation();
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(client.finishes).toHaveLength(2);

    act(() => {
      result.current.discardFailedDictation();
    });
    deferredFinish.resolve({ dictationId: "dictation-1", text: "hello" });
    await act(async () => {
      await retryPromise;
    });

    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("does not deliver a transcript when unmounted while retry finish is pending", async () => {
    const { result, client, onTranscript, unmount } = await setupFailedDictation();
    const deferredFinish = createDeferred<{ dictationId: string; text: string }>();
    client.finishImpl = () => deferredFinish.promise;

    let retryPromise: Promise<void> = Promise.resolve();
    act(() => {
      retryPromise = result.current.retryFailedDictation();
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(client.finishes).toHaveLength(2);

    unmount();
    deferredFinish.resolve({ dictationId: "dictation-1", text: "hello" });
    await act(async () => {
      await retryPromise;
    });

    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("does not surface an error when retry finish rejects after discard, and resets the retry gate", async () => {
    const { result, client, onTranscript, onPermanentFailure, onError } =
      await setupFailedDictation();
    onPermanentFailure.mockClear();
    onError.mockClear();
    const deferredFinish = createDeferred<{ dictationId: string; text: string }>();
    client.finishImpl = () => deferredFinish.promise;

    let retryPromise: Promise<void> = Promise.resolve();
    act(() => {
      retryPromise = result.current.retryFailedDictation();
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(client.finishes).toHaveLength(2);

    act(() => {
      result.current.discardFailedDictation();
    });
    deferredFinish.reject(new Error("finish failed after discard"));
    await act(async () => {
      await retryPromise;
    });

    expect(onTranscript).not.toHaveBeenCalled();
    expect(onPermanentFailure).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    // The retrying gate must be clear again: a fresh start is allowed through.
    await act(async () => {
      await result.current.startDictation();
    });
    expect(result.current.isRecording).toBe(true);
  });

  it("does not surface an error when retry finish rejects after unmount", async () => {
    const { result, client, onTranscript, onPermanentFailure, onError, unmount } =
      await setupFailedDictation();
    onPermanentFailure.mockClear();
    onError.mockClear();
    const deferredFinish = createDeferred<{ dictationId: string; text: string }>();
    client.finishImpl = () => deferredFinish.promise;

    let retryPromise: Promise<void> = Promise.resolve();
    act(() => {
      retryPromise = result.current.retryFailedDictation();
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(client.finishes).toHaveLength(2);

    unmount();
    deferredFinish.reject(new Error("finish failed after unmount"));
    await act(async () => {
      await retryPromise;
    });

    expect(onTranscript).not.toHaveBeenCalled();
    expect(onPermanentFailure).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("does not surface a start error when getUserMedia rejects after cancel", async () => {
    const mic = createDeferred<MediaStream>();
    installAudioGlobals(() => mic.promise);
    const client = new FakeDaemonClient();
    const { result, onError, onTranscript } = renderDictation(client);

    let startPromise: Promise<void> = Promise.resolve();
    act(() => {
      startPromise = result.current.startDictation();
    });
    await act(async () => {
      await result.current.cancelDictation();
    });

    mic.reject(new DOMException("denied", "NotAllowedError"));
    await act(async () => {
      await startPromise;
    });

    expect(result.current.startError).toBeNull();
    expect(result.current.isRecording).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    expect(onTranscript).not.toHaveBeenCalled();
    expect(FakeAudioContext.instances).toHaveLength(0);
  });
});
