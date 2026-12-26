import { isWeb } from "@/constants/platform";

export type DeferredPersistScheduler = (run: () => void) => () => void;

export const defaultDeferredPersistScheduler: DeferredPersistScheduler = (run) => {
  const timer = setTimeout(run, 0);
  return () => clearTimeout(timer);
};

const activeFlushers = new Set<() => Promise<void>>();

export function registerDeferredPersistFlusher(flusher: () => Promise<void>): () => void {
  activeFlushers.add(flusher);
  return () => {
    activeFlushers.delete(flusher);
  };
}

/**
 * Flushes every store with a pending deferred disk write.
 * Each flusher invokes its backing write synchronously before any `await`, so calling this
 * from `pagehide`, `beforeunload`, or `AppState` background persists before teardown.
 */
export function flushDeferredPersistence(): Promise<void> {
  if (activeFlushers.size === 0) return Promise.resolve();
  const flushers = Array.from(activeFlushers);
  const promises = flushers.map((flush) => {
    try {
      return flush();
    } catch {
      return Promise.resolve();
    }
  });
  return Promise.allSettled(promises).then(() => undefined);
}

export interface CoalescedPersistWriter<Value> {
  schedule(value: Value): void;
  cancel(): void;
  flush(): Promise<void>;
}

export function createCoalescedPersistWriter<Value>(
  write: (value: Value) => Promise<void> | void,
  options?: { schedule?: DeferredPersistScheduler },
): CoalescedPersistWriter<Value> {
  const scheduleFn = options?.schedule ?? defaultDeferredPersistScheduler;
  let pending: { value: Value } | null = null;
  let cancelScheduled: (() => void) | null = null;
  let unregisterFlusher: (() => void) | null = null;
  let inFlight: Promise<void> | null = null;

  function clearScheduled(): void {
    if (cancelScheduled) {
      cancelScheduled();
      cancelScheduled = null;
    }
    if (unregisterFlusher) {
      unregisterFlusher();
      unregisterFlusher = null;
    }
  }

  function startWrite(value: Value): Promise<void> {
    try {
      return Promise.resolve(write(value)).catch(() => undefined);
    } catch {
      return Promise.resolve();
    }
  }

  function trackInFlight(task: Promise<void>): Promise<void> {
    const tracked = task.finally(() => {
      if (inFlight === tracked) {
        inFlight = null;
      }
    });
    inFlight = tracked;
    return tracked;
  }

  function flush(): Promise<void> {
    clearScheduled();
    const next = pending;
    pending = null;
    if (!next) {
      return inFlight ?? Promise.resolve();
    }
    if (inFlight) {
      return trackInFlight(inFlight.then(() => startWrite(next.value)));
    }
    return trackInFlight(startWrite(next.value));
  }

  function schedule(value: Value): void {
    pending = { value };
    if (!unregisterFlusher) {
      unregisterFlusher = registerDeferredPersistFlusher(flush);
    }
    if (!cancelScheduled) {
      cancelScheduled = scheduleFn(() => {
        cancelScheduled = null;
        void flush();
      });
    }
  }

  function cancel(): void {
    clearScheduled();
    pending = null;
  }

  return { schedule, cancel, flush };
}

if (isWeb && typeof window !== "undefined" && typeof window.addEventListener === "function") {
  const handlePageUnload = () => {
    void flushDeferredPersistence();
  };
  window.addEventListener("pagehide", handlePageUnload);
  window.addEventListener("beforeunload", handlePageUnload);
}
