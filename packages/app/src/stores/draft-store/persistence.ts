import type { PersistStorage } from "zustand/middleware";

export const DRAFT_PERSIST_INTERVAL_MS = 200;
export interface PersistenceScheduler {
  now: () => number;
  schedule: (callback: () => void, delayMs: number) => unknown;
  cancel: (handle: unknown) => void;
}

export interface DraftPersistStorage<T> extends PersistStorage<T> {
  flush: () => Promise<void>;
}

let nextSystemTimerId = 0;
const systemTimers = new Map<number, ReturnType<typeof setTimeout>>();
const systemScheduler: PersistenceScheduler = {
  now: Date.now,
  schedule: (callback, delayMs) => {
    const id = nextSystemTimerId++;
    systemTimers.set(
      id,
      setTimeout(() => {
        systemTimers.delete(id);
        callback();
      }, delayMs),
    );
    return id;
  },
  cancel: (handle) => {
    if (typeof handle !== "number") return;
    const timer = systemTimers.get(handle);
    if (timer === undefined) return;
    clearTimeout(timer);
    systemTimers.delete(handle);
  },
};

export function createDraftPersistStorage<T>(
  storage: PersistStorage<T>,
  scheduler?: PersistenceScheduler,
): DraftPersistStorage<T>;
export function createDraftPersistStorage<T>(
  storage: PersistStorage<T> | undefined,
  scheduler?: PersistenceScheduler,
): DraftPersistStorage<T> | undefined;
export function createDraftPersistStorage<T>(
  storage: PersistStorage<T> | undefined,
  scheduler: PersistenceScheduler = systemScheduler,
): DraftPersistStorage<T> | undefined {
  if (!storage) {
    return undefined;
  }

  let pending: { name: string; value: Parameters<typeof storage.setItem>[1] } | null = null;
  let timer: unknown = null;
  let lastWriteAt = -Infinity;

  const cancelTimer = () => {
    if (timer !== null) {
      scheduler.cancel(timer);
      timer = null;
    }
  };
  // Single-flight serial queue: at most one storage mutation (setItem or removeItem)
  // is ever in progress, executed in call order. A snapshot that arrives during a
  // write stays pending and is written only after the mutations ahead of it settle,
  // so an older write can never land after (and overwrite) a newer one, a pending
  // write queued before a removal never lands after it, and a setItem issued after
  // removeItem cannot overtake the remove. A synchronous storage completes each
  // operation synchronously, exactly as bare calls did before this serialization.
  interface QueuedOperation {
    run: () => void | Promise<void>;
    resolve: () => void;
    reject: (error: unknown) => void;
  }
  const operationQueue: QueuedOperation[] = [];
  let queueDraining = false;
  const processQueue = (): void => {
    for (;;) {
      const operation = operationQueue.shift();
      if (!operation) {
        queueDraining = false;
        return;
      }
      let result: void | Promise<void>;
      try {
        result = operation.run();
      } catch (error) {
        operation.reject(error);
        continue;
      }
      if (!result || typeof (result as Promise<void>).then !== "function") {
        operation.resolve();
        continue;
      }
      queueDraining = true;
      void Promise.resolve(result as Promise<void>).then(
        () => {
          operation.resolve();
          processQueue();
          return operation;
        },
        (error) => {
          operation.reject(error);
          processQueue();
          return operation;
        },
      );
      return;
    }
  };
  const enqueueOperation = (run: QueuedOperation["run"]): Promise<void> => {
    let resolveOperation!: () => void;
    let rejectOperation!: (error: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveOperation = resolve;
      rejectOperation = reject;
    });
    operationQueue.push({ run, resolve: resolveOperation, reject: rejectOperation });
    if (!queueDraining) {
      processQueue();
    }
    return promise;
  };
  const flush = (): Promise<void> => {
    cancelTimer();
    return enqueueOperation(() => {
      const write = pending;
      if (!write) {
        return undefined;
      }
      pending = null;
      lastWriteAt = scheduler.now();
      try {
        const result = storage.setItem(write.name, write.value);
        if (!result || typeof (result as Promise<void>).then !== "function") {
          return undefined;
        }
        return Promise.resolve(result as Promise<void>).catch((error) => {
          console.warn("[DraftStore] Failed to persist draft checkpoint", error);
        });
      } catch (error) {
        console.warn("[DraftStore] Failed to persist draft checkpoint", error);
        return undefined;
      }
    });
  };

  return {
    getItem: (name) => storage.getItem(name),
    setItem: (name, value) => {
      pending = { name, value };
      const delay = DRAFT_PERSIST_INTERVAL_MS - (scheduler.now() - lastWriteAt);
      if (delay <= 0) {
        return flush();
      }
      timer ??= scheduler.schedule(() => {
        void flush();
      }, delay);
    },
    removeItem: (name) => {
      cancelTimer();
      // Discard snapshots queued before this removal synchronously; the removal
      // itself runs in the serial queue after any write already in flight, and
      // setItem calls issued afterwards queue behind it.
      pending = null;
      lastWriteAt = scheduler.now();
      return enqueueOperation(() => {
        const result = storage.removeItem(name);
        if (!result || typeof (result as Promise<void>).then !== "function") {
          return undefined;
        }
        return result as Promise<void>;
      });
    },
    flush,
  };
}
