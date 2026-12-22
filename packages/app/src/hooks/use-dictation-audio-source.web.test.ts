/**
 * @vitest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useDictationAudioSource } from "./use-dictation-audio-source.web";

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

function ThrowingAudioContext(): never {
  throw new Error("audio device unavailable");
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

function installAudioGlobals(
  getUserMedia: () => Promise<unknown>,
  ctor: unknown = FakeAudioContext,
) {
  FakeAudioContext.instances = [];
  Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  Object.defineProperty(window.navigator, "mediaDevices", {
    value: { getUserMedia: vi.fn(getUserMedia) },
    configurable: true,
  });
  Object.defineProperty(window, "AudioContext", {
    value: ctor,
    configurable: true,
  });
}

function makeFakeStream() {
  const track = { stop: vi.fn() };
  const stream = { getTracks: () => [track] };
  return { track, stream: stream as unknown as MediaStream };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useDictationAudioSource (web)", () => {
  it("stops the microphone stream and creates no AudioContext when stop() lands while getUserMedia is pending", async () => {
    const mic = createDeferred<MediaStream>();
    installAudioGlobals(() => mic.promise);
    const { track, stream } = makeFakeStream();
    const onPcmSegment = vi.fn();
    const { result } = renderHook(() => useDictationAudioSource({ onPcmSegment }));

    let startPromise: Promise<void> = Promise.resolve();
    act(() => {
      startPromise = result.current.start();
    });
    await act(async () => {
      await result.current.stop();
    });

    mic.resolve(stream);
    await expect(startPromise).rejects.toThrow();

    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(FakeAudioContext.instances).toHaveLength(0);
    expect(onPcmSegment).not.toHaveBeenCalled();
  });

  it("stops the microphone stream and creates no AudioContext when unmounted while getUserMedia is pending", async () => {
    const mic = createDeferred<MediaStream>();
    installAudioGlobals(() => mic.promise);
    const { track, stream } = makeFakeStream();
    const onPcmSegment = vi.fn();
    const { result, unmount } = renderHook(() => useDictationAudioSource({ onPcmSegment }));

    let startPromise: Promise<void> = Promise.resolve();
    act(() => {
      startPromise = result.current.start();
    });
    unmount();

    mic.resolve(stream);
    await expect(startPromise).rejects.toThrow();

    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(FakeAudioContext.instances).toHaveLength(0);
    expect(onPcmSegment).not.toHaveBeenCalled();
  });

  it("throws AttemptCancelledError instead of the microphone error when getUserMedia rejects after stop()", async () => {
    const mic = createDeferred<MediaStream>();
    installAudioGlobals(() => mic.promise);
    const onPcmSegment = vi.fn();
    const onError = vi.fn();
    const { result } = renderHook(() => useDictationAudioSource({ onPcmSegment, onError }));

    let startPromise: Promise<void> = Promise.resolve();
    act(() => {
      startPromise = result.current.start();
    });
    await act(async () => {
      await result.current.stop();
    });

    mic.reject(new DOMException("denied", "NotAllowedError"));
    await expect(startPromise).rejects.toThrow("cancelled");

    expect(FakeAudioContext.instances).toHaveLength(0);
    expect(onPcmSegment).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("stops the acquired tracks when AudioContext construction throws", async () => {
    const { track, stream } = makeFakeStream();
    installAudioGlobals(async () => stream, ThrowingAudioContext);
    const onPcmSegment = vi.fn();
    const { result } = renderHook(() => useDictationAudioSource({ onPcmSegment }));

    await act(async () => {
      await expect(result.current.start()).rejects.toThrow("audio device unavailable");
    });

    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(onPcmSegment).not.toHaveBeenCalled();
  });

  it("captures audio normally and stops the tracks on stop()", async () => {
    const { track, stream } = makeFakeStream();
    installAudioGlobals(async () => stream);
    const onPcmSegment = vi.fn();
    const { result } = renderHook(() => useDictationAudioSource({ onPcmSegment }));

    await act(async () => {
      await result.current.start();
    });
    expect(FakeAudioContext.instances).toHaveLength(1);

    const processor = FakeAudioContext.instances[0].processor;
    act(() => {
      processor.onaudioprocess?.({
        inputBuffer: { getChannelData: () => new Float32Array(16000) },
      });
    });
    expect(onPcmSegment).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.stop();
    });
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(FakeAudioContext.instances[0].close).toHaveBeenCalledTimes(1);
  });
});
