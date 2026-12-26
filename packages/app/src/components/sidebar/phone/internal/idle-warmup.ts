export interface CompactDrawerWarmupInput {
  requestIdle: (callback: () => void) => number;
  cancelIdle: (handle: number) => void;
  onReady: () => void;
}

export interface CompactDrawerWarmupScheduler {
  requestIdle: (callback: () => void) => number;
  cancelIdle: (handle: number) => void;
}

export const defaultCompactDrawerWarmupScheduler: CompactDrawerWarmupScheduler = {
  requestIdle(callback) {
    if (typeof requestIdleCallback === "function") {
      return requestIdleCallback(() => callback());
    }
    return Number(setTimeout(callback, 0));
  },
  cancelIdle(handle) {
    if (typeof cancelIdleCallback === "function") {
      cancelIdleCallback(handle);
      return;
    }
    clearTimeout(handle);
  },
};

/**
 * Schedules off-commit warmup for hidden phone sidebar chrome and guarantees cancellation if the
 * layout unfolds or unmounts before the idle callback fires.
 */
export function scheduleCompactDrawerWarmup(input: CompactDrawerWarmupInput): () => void {
  let cancelled = false;
  let handle: number | null = input.requestIdle(() => {
    handle = null;
    if (cancelled) return;
    input.onReady();
  });

  return () => {
    cancelled = true;
    if (handle !== null) {
      input.cancelIdle(handle);
      handle = null;
    }
  };
}
