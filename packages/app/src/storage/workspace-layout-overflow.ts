import type { StateStorage } from "zustand/middleware";

export const WORKSPACE_LAYOUT_OVERFLOW_DATABASE = "paseo-workspace-layout-overflow";
export const WORKSPACE_LAYOUT_OVERFLOW_STORE = "snapshots";
export const WORKSPACE_LAYOUT_OVERFLOW_MARKER = "@paseo:workspace-layout:indexeddb";

export function createWorkspaceLayoutOverflowStorage(
  getLocal: () => Pick<Storage, "getItem" | "setItem" | "removeItem">,
  indexed: IDBFactory,
): StateStorage {
  let opening: Promise<IDBDatabase> | undefined;
  let removal = 0;

  function open() {
    opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexed.open(WORKSPACE_LAYOUT_OVERFLOW_DATABASE, 1);
      request.addEventListener("upgradeneeded", () => {
        request.result.createObjectStore(WORKSPACE_LAYOUT_OVERFLOW_STORE);
      });
      request.addEventListener("success", () => resolve(request.result));
      request.addEventListener("error", () => reject(request.error));
    }).catch((error: unknown) => {
      opening = undefined;
      throw error;
    });
    return opening;
  }

  async function writeIndexed(key: string, value: string | null) {
    const database = await open();
    return new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(WORKSPACE_LAYOUT_OVERFLOW_STORE, "readwrite");
      transaction.addEventListener("complete", () => resolve());
      transaction.addEventListener("abort", () => reject(transaction.error));
      const snapshots = transaction.objectStore(WORKSPACE_LAYOUT_OVERFLOW_STORE);
      if (value === null) snapshots.delete(key);
      else snapshots.put(value, key);
    });
  }

  return {
    async getItem(key) {
      const value = getLocal().getItem(key);
      if (value !== WORKSPACE_LAYOUT_OVERFLOW_MARKER) return value;
      const database = await open();
      return new Promise<string | null>((resolve, reject) => {
        const request = database
          .transaction(WORKSPACE_LAYOUT_OVERFLOW_STORE)
          .objectStore(WORKSPACE_LAYOUT_OVERFLOW_STORE)
          .get(key);
        request.addEventListener("success", () =>
          resolve(typeof request.result === "string" ? request.result : null),
        );
        request.addEventListener("error", () => reject(request.error));
      });
    },
    async setItem(key, value) {
      const local = getLocal();
      const previous = local.getItem(key);
      if (previous === WORKSPACE_LAYOUT_OVERFLOW_MARKER) return writeIndexed(key, value);
      try {
        local.setItem(key, value);
        return;
      } catch (error) {
        if (!(error instanceof DOMException) || error.name !== "QuotaExceededError") throw error;
      }
      const beforeRemoval = removal;
      await writeIndexed(key, value);
      // Keep the previous local snapshot readable until the IndexedDB transaction commits.
      if (removal === beforeRemoval && local.getItem(key) === previous) {
        local.setItem(key, WORKSPACE_LAYOUT_OVERFLOW_MARKER);
      }
    },
    async removeItem(key) {
      const local = getLocal();
      removal++;
      const value = local.getItem(key);
      local.removeItem(key);
      if (value === WORKSPACE_LAYOUT_OVERFLOW_MARKER || opening) return writeIndexed(key, null);
    },
  };
}
