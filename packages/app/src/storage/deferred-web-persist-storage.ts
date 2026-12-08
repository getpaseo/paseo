import type { PersistStorage, StorageValue } from "zustand/middleware";

const WRITE_DELAY_MS = 48;

/** Coalesces writes to one browser store and flushes synchronously initiated writes on page exit. */
export function deferWebPersistWrites<State>(
  storage: PersistStorage<State>,
  page: Pick<EventTarget, "addEventListener" | "removeEventListener">,
): PersistStorage<State> {
  let pending: { name: string; value: StorageValue<State> } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading = 0;

  function cancelScheduledWrite() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    page.removeEventListener("pagehide", flushDeferred);
  }

  async function flush() {
    cancelScheduledWrite();
    const write = pending;
    pending = undefined;
    if (write) await storage.setItem(write.name, write.value);
  }

  function flushDeferred() {
    void flush().catch((error: unknown) => console.warn("Failed to save deferred state", error));
  }

  return {
    async getItem(name) {
      reading++;
      try {
        await flush();
        return await storage.getItem(name);
      } finally {
        reading--;
      }
    },
    setItem(name, value) {
      if (reading > 0) return;
      pending = { name, value };
      if (timer !== undefined) return;
      page.addEventListener("pagehide", flushDeferred);
      timer = setTimeout(flushDeferred, WRITE_DELAY_MS);
    },
    removeItem(name) {
      if (pending?.name === name) {
        pending = undefined;
        cancelScheduledWrite();
      }
      return storage.removeItem(name);
    },
  };
}
