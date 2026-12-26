import type { EventSubscription } from "expo-modules-core";
import type { RecordingDrainCompleteEvent } from "./events";

export interface StopRecordingOptions {
  signal?: AbortSignal;
}

export interface StopDrainNativeModule {
  toggleRecording(val: boolean): boolean;
  stopRecording?(requestId: number): Promise<boolean>;
  addListener(
    eventName: "onRecordingDrainComplete",
    listener: (ev: RecordingDrainCompleteEvent) => void,
  ): EventSubscription;
}

const DEFAULT_STOP_DRAIN_TIMEOUT_MS = 1000;
const MAX_REQUEST_ID = 0x7fffffff;

let nextStopRequestId = 1;

function allocateRequestId(): number {
  const id = nextStopRequestId;
  nextStopRequestId = nextStopRequestId >= MAX_REQUEST_ID ? 1 : nextStopRequestId + 1;
  return id;
}

function stopImmediately(nativeModule: StopDrainNativeModule): void {
  try {
    nativeModule.toggleRecording(false);
  } catch {
    // Best-effort native stop when aborting or falling back.
  }
}

/**
 * Stops native recording and waits for an ordered post-drain event marker emitted on the
 * same native event queue as `onMicrophoneData`.
 *
 * On iOS `expo-modules-core`, `AsyncFunction` promise resolution runs with `.immediate`
 * priority while `sendEvent` uses default priority, so the promise alone can overtake
 * already-queued `onMicrophoneData` events. Waiting for `onRecordingDrainComplete` (bounded
 * by `timeoutMs` and cancellable via `signal`) guarantees in-flight frames arrive first
 * without ever hanging or leaking listeners.
 */
export function stopRecordingOn(
  nativeModule: StopDrainNativeModule,
  options?: StopRecordingOptions & { timeoutMs?: number },
): Promise<void> {
  const signal = options?.signal;
  if (signal?.aborted) {
    stopImmediately(nativeModule);
    return Promise.resolve();
  }

  // COMPAT(stopRecordingDrain): added after v0.22.4, remove after 2027-04-26 once
  // the native binary floor includes async stopRecording. Older OTA binaries fall back
  // to synchronous toggleRecording(false).
  if (typeof nativeModule.stopRecording !== "function") {
    nativeModule.toggleRecording(false);
    return Promise.resolve();
  }

  const requestId = allocateRequestId();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_STOP_DRAIN_TIMEOUT_MS;

  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  let settled = false;
  let markerReceived = false;
  let nativeDone = false;
  let subscription: EventSubscription | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  const removeListener = () => {
    if (subscription) {
      const sub = subscription;
      subscription = null;
      try {
        sub.remove();
      } catch {
        // Listener already removed or module torn down.
      }
    }
  };

  const settle = () => {
    if (settled) {
      return;
    }
    settled = true;
    removeListener();
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
    resolveDone();
  };

  const onAbort = () => {
    stopImmediately(nativeModule);
    settle();
  };

  subscription = nativeModule.addListener("onRecordingDrainComplete", (event) => {
    if (event.requestId !== requestId) {
      return;
    }
    markerReceived = true;
    removeListener();
    if (nativeDone) {
      settle();
    }
  });

  if (signal) {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  timeoutId = setTimeout(() => {
    stopImmediately(nativeModule);
    settle();
  }, timeoutMs);

  void (async () => {
    try {
      const didDrain = await nativeModule.stopRecording!(requestId);
      if (settled) {
        return;
      }
      if (!didDrain) {
        settle();
        return;
      }
      nativeDone = true;
      if (markerReceived) {
        settle();
      }
    } catch {
      if (settled) {
        return;
      }
      stopImmediately(nativeModule);
      settle();
    }
  })();

  return done;
}
