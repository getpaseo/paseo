import type { EventSubscription } from "expo-modules-core";

export interface StopRecordingOptions {
  signal?: AbortSignal;
}

interface RecordingDrainCompleteEvent {
  requestId: number;
}

export interface StopDrainNativeModule {
  toggleRecording(val: boolean): boolean;
  /** Synchronously transitions the current recording into async drain; returns false when idle or torn down. */
  beginStopRecording?(requestId: number): boolean;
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
 * `beginStopRecording(requestId)` runs synchronously on the native module, binding the stop
 * to the currently active recording before JS yields so an aborted stop can never execute
 * later against a subsequent recording. Native drains asynchronously and emits
 * `onRecordingDrainComplete` on the same event queue after all final `onMicrophoneData`
 * events, so JS receives every buffered frame before this promise resolves.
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
  // the native binary floor includes beginStopRecording. Older OTA binaries fall back
  // to synchronous toggleRecording(false).
  if (typeof nativeModule.beginStopRecording !== "function") {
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
    settle();
  });

  let startedDrain: boolean;
  try {
    startedDrain = nativeModule.beginStopRecording(requestId);
  } catch {
    stopImmediately(nativeModule);
    settle();
    return done;
  }

  if (!startedDrain || settled) {
    settle();
    return done;
  }

  if (signal) {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  timeoutId = setTimeout(() => {
    stopImmediately(nativeModule);
    settle();
  }, timeoutMs);

  return done;
}
