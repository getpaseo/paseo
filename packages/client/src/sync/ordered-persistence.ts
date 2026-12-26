import type { SyncPersistence } from "./registry.js";

/**
 * Applies the calls for one key in the order they were made, so a load never reads past a pending
 * delete and a slow save never lands after one. Stays synchronous while the storage does.
 */
export function orderPersistence(storage: SyncPersistence): SyncPersistence {
  const pending = new Map<string, Promise<unknown>>();

  function inOrder<T>(key: string, call: () => T | Promise<T>): T | Promise<T> {
    const previous = pending.get(key);
    const result = previous ? previous.then(call) : call();
    if (!(result instanceof Promise)) return result;
    // A failed call must not hold back the ones after it.
    const settled = result.catch(() => undefined);
    pending.set(key, settled);
    void settled.then(() => {
      if (pending.get(key) === settled) pending.delete(key);
      return undefined;
    });
    return result;
  }

  return {
    load: (key) => inOrder(key, () => storage.load(key)),
    save: (key, value) => inOrder(key, () => storage.save(key, value)),
    delete: (key) => inOrder(key, () => storage.delete(key)),
  };
}
