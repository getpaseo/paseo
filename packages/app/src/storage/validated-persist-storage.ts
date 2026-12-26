import { z } from "zod";
import type { PersistStorage, StateStorage, StorageValue } from "zustand/middleware";
import {
  defaultDeferredPersistScheduler,
  registerDeferredPersistFlusher,
  type DeferredPersistScheduler,
} from "./deferred-persist";

export interface ValidatedPersistStorage<State> extends PersistStorage<State> {
  flush(): Promise<void>;
}

export interface ValidatedPersistStorageOptions {
  // Opt in only when callers preserve state references until values change.
  skipUnchanged?: boolean;
  // Defer validation, serialization, and backing writes off the synchronous call stack.
  // Defaults to true so store updates never block UI interactions.
  defer?: boolean;
  scheduleWrite?: DeferredPersistScheduler;
}

interface PendingWrite<State> {
  value: StorageValue<State>;
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

export function createValidatedPersistStorage<State>(
  backingStorage: StateStorage,
  stateSchema: z.ZodType<State>,
  options: ValidatedPersistStorageOptions = {},
): ValidatedPersistStorage<State> {
  const envelopeSchema = z.strictObject({
    state: stateSchema,
    version: z.number().int().nonnegative().optional(),
  });

  const defer = options.defer ?? true;
  const scheduleWrite = options.scheduleWrite ?? defaultDeferredPersistScheduler;

  const accepted = new Map<string, StorageValue<State>>();
  const reading = new Set<string>();
  const pending = new Map<string, PendingWrite<State>>();
  const inFlight = new Map<string, Promise<void>>();
  let cancelScheduled: (() => void) | null = null;
  let unregisterFlusher: (() => void) | null = null;

  function clearScheduledIfIdle(): void {
    if (pending.size > 0) return;
    if (cancelScheduled) {
      cancelScheduled();
      cancelScheduled = null;
    }
    if (unregisterFlusher) {
      unregisterFlusher();
      unregisterFlusher = null;
    }
  }

  function trackInFlight(name: string, task: Promise<void>): Promise<void> {
    const tracked = task.finally(() => {
      if (inFlight.get(name) === tracked) inFlight.delete(name);
    });
    inFlight.set(name, tracked);
    return tracked;
  }

  function toVoidPromise(result: unknown): Promise<void> {
    return Promise.resolve(result).then(() => undefined);
  }

  function writeValidatedNow(name: string, value: StorageValue<State>): Promise<void> {
    const result = envelopeSchema.safeParse(value);
    if (!result.success) {
      accepted.delete(name);
      return toVoidPromise(backingStorage.removeItem(name));
    }
    if (options.skipUnchanged) accepted.set(name, value);
    let serialized: string;
    try {
      serialized = JSON.stringify(result.data);
    } catch (error) {
      if (accepted.get(name) === value) accepted.delete(name);
      return Promise.reject(error);
    }
    try {
      return toVoidPromise(backingStorage.setItem(name, serialized)).catch((error) => {
        if (accepted.get(name) === value) accepted.delete(name);
        throw error;
      });
    } catch (error) {
      if (accepted.get(name) === value) accepted.delete(name);
      return Promise.reject(error);
    }
  }

  function commitWrite(name: string, value: StorageValue<State>): Promise<void> {
    const previousInFlight = inFlight.get(name);
    const task = previousInFlight
      ? previousInFlight.catch(() => undefined).then(() => writeValidatedNow(name, value))
      : writeValidatedNow(name, value);
    return trackInFlight(name, task);
  }

  function flush(): Promise<void> {
    if (cancelScheduled) {
      cancelScheduled();
      cancelScheduled = null;
    }
    if (unregisterFlusher) {
      unregisterFlusher();
      unregisterFlusher = null;
    }
    const tasks: Promise<void>[] = [];
    if (pending.size > 0) {
      const entries = Array.from(pending.entries());
      pending.clear();
      for (const [name, entry] of entries) {
        const task = commitWrite(name, entry.value);
        task.then(entry.resolve, entry.reject);
        tasks.push(task.catch(() => undefined));
      }
    }
    for (const task of inFlight.values()) {
      tasks.push(task.catch(() => undefined));
    }
    return tasks.length === 0 ? Promise.resolve() : Promise.all(tasks).then(() => undefined);
  }

  function ensureFlushScheduled(): void {
    if (!unregisterFlusher) {
      unregisterFlusher = registerDeferredPersistFlusher(flush);
    }
    if (!cancelScheduled) {
      cancelScheduled = scheduleWrite(() => {
        cancelScheduled = null;
        void flush();
      });
    }
  }

  async function read(name: string): Promise<StorageValue<State> | null> {
    const raw = await backingStorage.getItem(name);
    if (raw === null) return null;

    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      await backingStorage.removeItem(name);
      return null;
    }

    const result = envelopeSchema.safeParse(decoded);
    if (!result.success) {
      await backingStorage.removeItem(name);
      return null;
    }
    return result.data;
  }

  return {
    getItem: async (name) => {
      const pendingEntry = pending.get(name);
      if (pendingEntry) {
        const result = envelopeSchema.safeParse(pendingEntry.value);
        if (result.success) {
          return result.data;
        }
        pending.delete(name);
        clearScheduledIfIdle();
        accepted.delete(name);
        const previousInFlight = inFlight.get(name);
        const removal = previousInFlight
          ? previousInFlight
              .catch(() => undefined)
              .then(() => toVoidPromise(backingStorage.removeItem(name)))
          : toVoidPromise(backingStorage.removeItem(name));
        const tracked = trackInFlight(name, removal);
        tracked.then(pendingEntry.resolve, pendingEntry.reject);
        await tracked.catch(() => undefined);
        return null;
      }
      const currentInFlight = inFlight.get(name);
      if (currentInFlight) {
        await currentInFlight.catch(() => undefined);
      }
      accepted.delete(name);
      reading.add(name);
      try {
        return await read(name);
      } finally {
        reading.delete(name);
      }
    },
    setItem: (name, value) => {
      // A store that changes before hydration settles writes the defaults it started with.
      // Hydration then merges the stored state in memory without writing it back, so that
      // write would replace the stored state until the next change.
      if (reading.has(name)) return;
      const existingPending = pending.get(name);
      if (existingPending) {
        if (
          options.skipUnchanged &&
          existingPending.value.state === value.state &&
          existingPending.value.version === value.version
        ) {
          return existingPending.promise;
        }
        existingPending.value = value;
        return existingPending.promise;
      }
      const previous = accepted.get(name);
      if (
        options.skipUnchanged &&
        previous &&
        previous.state === value.state &&
        previous.version === value.version
      ) {
        return;
      }
      if (!defer) {
        return commitWrite(name, value);
      }
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      pending.set(name, { value, promise, resolve, reject });
      ensureFlushScheduled();
      return promise;
    },
    removeItem: (name) => {
      const pendingEntry = pending.get(name);
      if (pendingEntry) {
        pending.delete(name);
        clearScheduledIfIdle();
        pendingEntry.resolve();
      }
      accepted.delete(name);
      const currentInFlight = inFlight.get(name);
      if (currentInFlight) {
        return trackInFlight(
          name,
          currentInFlight
            .catch(() => undefined)
            .then(() => toVoidPromise(backingStorage.removeItem(name))),
        );
      }
      const removed = backingStorage.removeItem(name);
      if (removed instanceof Promise) {
        return trackInFlight(name, toVoidPromise(removed));
      }
      return removed;
    },
    flush,
  };
}
