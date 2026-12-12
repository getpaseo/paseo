import type { LocalProjectLinksStorage } from "./local-project-links-storage";

const SNAPSHOTS_STORE = "snapshots";

function openLinksDatabase(key: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = window.indexedDB.open(`paseo:${key}`, 1);
    request.addEventListener("upgradeneeded", () =>
      request.result.createObjectStore(SNAPSHOTS_STORE),
    );
    request.addEventListener("error", () => reject(request.error), { once: true });
    request.addEventListener("success", () => resolve(request.result), { once: true });
  });
}

export function createLocalProjectLinksStorage(key: string): LocalProjectLinksStorage {
  const changes = typeof window === "undefined" ? null : new BroadcastChannel(`paseo:${key}`);
  const savedSnapshot = (value: unknown) =>
    typeof value === "string" ? value : window.localStorage.getItem(key);

  return {
    async read() {
      if (typeof window === "undefined") return null;
      const database = await openLinksDatabase(key);
      try {
        return await new Promise<string | null>((resolve, reject) => {
          const request = database
            .transaction(SNAPSHOTS_STORE)
            .objectStore(SNAPSHOTS_STORE)
            .get(key);
          request.addEventListener("error", () => reject(request.error), { once: true });
          request.addEventListener(
            "success",
            () => {
              try {
                resolve(savedSnapshot(request.result));
              } catch (error) {
                reject(error);
              }
            },
            { once: true },
          );
        });
      } finally {
        database.close();
      }
    },
    async update(change) {
      const database = await openLinksDatabase(key);
      try {
        const saved = await new Promise<string>((resolve, reject) => {
          // IndexedDB serializes the read and write across renderer processes and works on LAN HTTP.
          const transaction = database.transaction(SNAPSHOTS_STORE, "readwrite");
          transaction.addEventListener("abort", () => reject(transaction.error), { once: true });
          const snapshots = transaction.objectStore(SNAPSHOTS_STORE);
          const request = snapshots.get(key);
          request.addEventListener(
            "success",
            () => {
              try {
                // The first successful save imports the previous localStorage snapshot.
                const next = change(savedSnapshot(request.result));
                snapshots.put(next, key);
                transaction.addEventListener("complete", () => resolve(next), { once: true });
              } catch (error) {
                transaction.abort();
                reject(error);
              }
            },
            { once: true },
          );
        });
        // BroadcastChannel is scoped to this origin.
        // eslint-disable-next-line unicorn/require-post-message-target-origin
        changes?.postMessage(null);
        return saved;
      } finally {
        database.close();
      }
    },
    subscribe(onChange) {
      changes?.addEventListener("message", onChange);
    },
  };
}
