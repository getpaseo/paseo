import { afterEach, describe, expect, it, vi } from "vitest";
import { type StopDrainNativeModule, stopRecordingOn } from "../stop-drain";

type DrainListener = (event: { requestId: number }) => void;

function createFakeNativeModule(
  options: {
    hasBeginStopRecording?: boolean;
    recordingInitially?: boolean;
    emitSynchronouslyOnBeginStop?: boolean;
    throwOnBeginStop?: Error;
  } = {},
) {
  const {
    hasBeginStopRecording = true,
    recordingInitially = true,
    emitSynchronouslyOnBeginStop = false,
    throwOnBeginStop,
  } = options;

  let recording = recordingInitially;
  const listeners = new Set<DrainListener>();
  const log: string[] = [];
  let lastRequestId: number | null = null;

  const emitDrainComplete = (requestId: number) => {
    for (const listener of Array.from(listeners)) {
      listener({ requestId });
    }
  };

  const nativeModule: StopDrainNativeModule = {
    toggleRecording(value: boolean) {
      recording = value;
      log.push(`toggleRecording(${String(value)})`);
      return recording;
    },
    addListener(eventName: string, listener: DrainListener) {
      expect(eventName).toBe("onRecordingDrainComplete");
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
        },
      };
    },
    ...(hasBeginStopRecording
      ? {
          beginStopRecording(requestId: number) {
            lastRequestId = requestId;
            log.push(`beginStopRecording(${requestId})`);
            if (throwOnBeginStop) {
              throw throwOnBeginStop;
            }
            if (!recording) {
              return false;
            }
            if (emitSynchronouslyOnBeginStop) {
              recording = false;
              emitDrainComplete(requestId);
            }
            return true;
          },
        }
      : {}),
  };

  return {
    nativeModule,
    log,
    isRecording: () => recording,
    listenerCount: () => listeners.size,
    lastRequestId: () => lastRequestId,
    emitDrainComplete,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("stopRecordingOn", () => {
  it("waits for the matching ordered post-drain event marker across a task boundary", async () => {
    vi.useFakeTimers();
    const fake = createFakeNativeModule();
    let settled = false;

    const stopping = (async () => {
      await stopRecordingOn(fake.nativeModule, { timeoutMs: 500 });
      settled = true;
    })();

    // Drain microtasks and a macrotask turn while the safety timer is still held.
    await vi.advanceTimersByTimeAsync(10);
    expect(settled).toBe(false);
    expect(fake.listenerCount()).toBe(1);

    // Unrelated requestId markers are ignored.
    const requestId = fake.lastRequestId()!;
    fake.emitDrainComplete(requestId + 99);
    await vi.advanceTimersByTimeAsync(10);
    expect(settled).toBe(false);

    // Matching post-drain marker settles stopRecording and cleans up the listener.
    fake.emitDrainComplete(requestId);
    await stopping;
    expect(settled).toBe(true);
    expect(fake.listenerCount()).toBe(0);
  });

  it("settles immediately if native emits onRecordingDrainComplete synchronously inside beginStopRecording", async () => {
    vi.useFakeTimers();
    const fake = createFakeNativeModule({ emitSynchronouslyOnBeginStop: true });

    await stopRecordingOn(fake.nativeModule, { timeoutMs: 500 });

    expect(fake.listenerCount()).toBe(0);
    expect(fake.isRecording()).toBe(false);
  });

  it("short-circuits immediately without waiting when native returns false (audioEngine == null or idle)", async () => {
    vi.useFakeTimers();
    const fake = createFakeNativeModule({ recordingInitially: false });

    await stopRecordingOn(fake.nativeModule, { timeoutMs: 500 });

    expect(fake.listenerCount()).toBe(0);
    expect(fake.log).toEqual([`beginStopRecording(${fake.lastRequestId()})`]);
  });

  it("aborts immediately without adding listeners when signal is already aborted", async () => {
    const fake = createFakeNativeModule();
    const controller = new AbortController();
    controller.abort();

    await stopRecordingOn(fake.nativeModule, { signal: controller.signal });

    expect(fake.listenerCount()).toBe(0);
    expect(fake.log).toEqual(["toggleRecording(false)"]);
  });

  it("aborts mid-drain, cancels native drain synchronously, and cannot shut down a subsequent recording", async () => {
    vi.useFakeTimers();
    const fake = createFakeNativeModule();
    const controllerA = new AbortController();
    let settledA = false;

    const stoppingA = (async () => {
      await stopRecordingOn(fake.nativeModule, { signal: controllerA.signal, timeoutMs: 500 });
      settledA = true;
    })();

    const requestIdA = fake.lastRequestId()!;
    expect(fake.listenerCount()).toBe(1);

    // Abort A and immediately start Recording B synchronously.
    controllerA.abort();
    await stoppingA;
    expect(settledA).toBe(true);
    expect(fake.listenerCount()).toBe(0);

    fake.nativeModule.toggleRecording(true);
    expect(fake.isRecording()).toBe(true);

    // A's stop already ran synchronously before B started, so B remains recording and a late
    // drain marker for A's requestId does not settle B's stop.
    let settledB = false;
    const stoppingB = (async () => {
      await stopRecordingOn(fake.nativeModule, { timeoutMs: 500 });
      settledB = true;
    })();
    const requestIdB = fake.lastRequestId()!;
    expect(requestIdB).not.toBe(requestIdA);

    fake.emitDrainComplete(requestIdA);
    await vi.advanceTimersByTimeAsync(10);
    expect(settledB).toBe(false);

    fake.emitDrainComplete(requestIdB);
    await stoppingB;
    expect(settledB).toBe(true);
    expect(fake.listenerCount()).toBe(0);
    expect(fake.log).toEqual([
      `beginStopRecording(${requestIdA})`,
      "toggleRecording(false)",
      "toggleRecording(true)",
      `beginStopRecording(${requestIdB})`,
    ]);
  });

  it("enforces the bounded safety timeout and cleans up listeners if the marker never arrives", async () => {
    vi.useFakeTimers();
    const fake = createFakeNativeModule();
    let settled = false;

    const stopping = (async () => {
      await stopRecordingOn(fake.nativeModule, { timeoutMs: 500 });
      settled = true;
    })();

    await vi.advanceTimersByTimeAsync(499);
    expect(settled).toBe(false);
    expect(fake.listenerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(settled).toBe(true);
    expect(fake.listenerCount()).toBe(0);
    expect(fake.log).toEqual([
      `beginStopRecording(${fake.lastRequestId()})`,
      "toggleRecording(false)",
    ]);
  });

  it("falls back to toggleRecording(false) if beginStopRecording throws or is absent on older OTA binaries", async () => {
    const otaFake = createFakeNativeModule({ hasBeginStopRecording: false });
    await stopRecordingOn(otaFake.nativeModule);
    expect(otaFake.listenerCount()).toBe(0);
    expect(otaFake.log).toEqual(["toggleRecording(false)"]);

    const throwingFake = createFakeNativeModule({ throwOnBeginStop: new Error("native boom") });
    await stopRecordingOn(throwingFake.nativeModule);
    expect(throwingFake.listenerCount()).toBe(0);
    expect(throwingFake.log).toEqual([
      `beginStopRecording(${throwingFake.lastRequestId()})`,
      "toggleRecording(false)",
    ]);
  });
});
