import { afterEach, describe, expect, it, vi } from "vitest";
import { type StopDrainNativeModule, stopRecordingOn } from "../stop-drain";

type DrainListener = (event: { requestId: number }) => void;

function createFakeNativeModule(
  options: {
    hasStopRecording?: boolean;
    stopResult?: boolean;
    holdStopPromise?: boolean;
    rejectStopWith?: Error;
  } = {},
) {
  const {
    hasStopRecording = true,
    stopResult = true,
    holdStopPromise = false,
    rejectStopWith,
  } = options;

  const listeners = new Set<DrainListener>();
  const log: string[] = [];
  let resolveStopPromise: ((didDrain: boolean) => void) | null = null;
  let rejectStopPromise: ((error: Error) => void) | null = null;
  let lastRequestId: number | null = null;

  const nativeModule: StopDrainNativeModule = {
    toggleRecording(value: boolean) {
      log.push(`toggleRecording(${String(value)})`);
      return false;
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
    ...(hasStopRecording
      ? {
          stopRecording(requestId: number) {
            lastRequestId = requestId;
            log.push(`stopRecording(${requestId})`);
            if (rejectStopWith && !holdStopPromise) {
              return Promise.reject(rejectStopWith);
            }
            if (!holdStopPromise) {
              return Promise.resolve(stopResult);
            }
            return new Promise<boolean>((resolve, reject) => {
              resolveStopPromise = resolve;
              rejectStopPromise = reject;
            });
          },
        }
      : {}),
  };

  return {
    nativeModule,
    log,
    listenerCount: () => listeners.size,
    lastRequestId: () => lastRequestId,
    emitDrainComplete(requestId: number) {
      for (const listener of Array.from(listeners)) {
        listener({ requestId });
      }
    },
    resolveNativeStop(didDrain: boolean) {
      resolveStopPromise?.(didDrain);
    },
    rejectNativeStop(error: Error) {
      rejectStopPromise?.(error);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("stopRecordingOn", () => {
  it("waits for the ordered post-drain event marker even after the native AsyncFunction promise resolves", async () => {
    const fake = createFakeNativeModule({ stopResult: true });
    let settled = false;

    const stopping = (async () => {
      await stopRecordingOn(fake.nativeModule);
      settled = true;
    })();

    // Simulate iOS .immediate promise resolution overtaking queued sendEvent delivery.
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(fake.listenerCount()).toBe(1);

    // Unrelated requestId markers are ignored.
    const requestId = fake.lastRequestId()!;
    fake.emitDrainComplete(requestId + 99);
    await Promise.resolve();
    expect(settled).toBe(false);

    // Matching post-drain marker settles stopRecording and cleans up the listener.
    fake.emitDrainComplete(requestId);
    await stopping;
    expect(settled).toBe(true);
    expect(fake.listenerCount()).toBe(0);
  });

  it("settles when the post-drain event marker arrives before the native promise resolves", async () => {
    const fake = createFakeNativeModule({ holdStopPromise: true });
    let settled = false;

    const stopping = (async () => {
      await stopRecordingOn(fake.nativeModule);
      settled = true;
    })();

    const requestId = fake.lastRequestId()!;
    fake.emitDrainComplete(requestId);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(fake.listenerCount()).toBe(0);

    fake.resolveNativeStop(true);
    await stopping;
    expect(settled).toBe(true);
    expect(fake.listenerCount()).toBe(0);
  });

  it("short-circuits immediately without waiting when native returns false (audioEngine == null or idle)", async () => {
    vi.useFakeTimers();
    const fake = createFakeNativeModule({ stopResult: false });

    await stopRecordingOn(fake.nativeModule);

    expect(fake.listenerCount()).toBe(0);
    expect(fake.log).toEqual([`stopRecording(${fake.lastRequestId()})`]);
  });

  it("aborts immediately without adding listeners when signal is already aborted", async () => {
    const fake = createFakeNativeModule({ holdStopPromise: true });
    const controller = new AbortController();
    controller.abort();

    await stopRecordingOn(fake.nativeModule, { signal: controller.signal });

    expect(fake.listenerCount()).toBe(0);
    expect(fake.log).toEqual(["toggleRecording(false)"]);
  });

  it("aborts mid-drain, cancels native drain via toggleRecording(false), and leaks zero listeners", async () => {
    const fake = createFakeNativeModule({ holdStopPromise: true });
    const controller = new AbortController();
    let settled = false;

    const stopping = (async () => {
      await stopRecordingOn(fake.nativeModule, { signal: controller.signal });
      settled = true;
    })();

    expect(fake.listenerCount()).toBe(1);
    controller.abort();

    await stopping;
    expect(settled).toBe(true);
    expect(fake.listenerCount()).toBe(0);
    expect(fake.log).toEqual([`stopRecording(${fake.lastRequestId()})`, "toggleRecording(false)"]);

    // Late rejection from the native promise after abort must not trigger an unhandled rejection.
    fake.rejectNativeStop(new Error("late native failure"));
    await Promise.resolve();
  });

  it("enforces the bounded safety timeout and cleans up listeners if the marker never arrives", async () => {
    vi.useFakeTimers();
    const fake = createFakeNativeModule({ stopResult: true });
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
    expect(fake.log).toEqual([`stopRecording(${fake.lastRequestId()})`, "toggleRecording(false)"]);
  });

  it("falls back to toggleRecording(false) on older OTA native binaries without stopRecording", async () => {
    const fake = createFakeNativeModule({ hasStopRecording: false });

    await stopRecordingOn(fake.nativeModule);

    expect(fake.listenerCount()).toBe(0);
    expect(fake.log).toEqual(["toggleRecording(false)"]);
  });
});
