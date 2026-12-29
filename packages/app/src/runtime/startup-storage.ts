import AsyncStorage from "@react-native-async-storage/async-storage";

export interface StartupAsyncStorageBackend {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  multiGet?: (keys: readonly string[]) => Promise<readonly (readonly [string, string | null])[]>;
}

export interface StartupStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  /**
   * Reads `keys` in a single `multiGet` batch and serves each prefetched value at most once.
   * Returns a disposer that drops any unconsumed keys once startup settles.
   */
  prefetch(keys: readonly string[]): () => void;
}

export function createStartupStorage(backend: StartupAsyncStorageBackend): StartupStorage {
  const pending = new Map<string, Promise<string | null>>();

  function prefetch(keys: readonly string[]): () => void {
    const uniqueKeys = [...new Set(keys)].filter((key) => key.length > 0 && !pending.has(key));
    if (uniqueKeys.length === 0) {
      return () => {};
    }

    const batch: Promise<Map<string, string | null> | null> = backend.multiGet
      ? backend
          .multiGet(uniqueKeys)
          .then((entries) => {
            const values = new Map<string, string | null>();
            for (const [key, value] of entries) {
              values.set(key, value);
            }
            return values;
          })
          .catch(() => null)
      : Promise.resolve(null);

    const ownedEntries = new Map<string, Promise<string | null>>();
    for (const key of uniqueKeys) {
      const valuePromise = batch.then((values) =>
        values ? (values.get(key) ?? null) : backend.getItem(key),
      );
      // Avoid unhandled rejection warnings if a key is disposed before being read.
      void valuePromise.catch(() => undefined);
      pending.set(key, valuePromise);
      ownedEntries.set(key, valuePromise);
    }

    return () => {
      for (const [key, entry] of ownedEntries) {
        if (pending.get(key) === entry) {
          pending.delete(key);
        }
      }
    };
  }

  return {
    getItem(key: string): Promise<string | null> {
      const prefetched = pending.get(key);
      if (prefetched) {
        pending.delete(key);
        return prefetched;
      }
      return backend.getItem(key);
    },
    setItem(key: string, value: string): Promise<void> {
      pending.delete(key);
      return backend.setItem(key, value);
    },
    removeItem(key: string): Promise<void> {
      pending.delete(key);
      return backend.removeItem(key);
    },
    prefetch,
  };
}

export const startupAsyncStorage: StartupStorage = createStartupStorage(AsyncStorage);
