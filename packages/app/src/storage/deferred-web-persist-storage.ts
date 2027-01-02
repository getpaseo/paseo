import type { PersistStorage, StorageValue } from "zustand/middleware";

const WRITE_DELAY_MS = 48;

/** Coalesces writes to one browser store and initiates the latest write on page exit. */
export function deferWebPersistWrites<State>(
  storage: PersistStorage<State>,
  page: Pick<EventTarget, "addEventListener" | "removeEventListener">,
): PersistStorage<State> {
  let pending: { name: string; value: StorageValue<State> } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<unknown> | undefined;
  let reading = 0;

  function cancelScheduledWrite() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    page.removeEventListener("pagehide", flushOnPageExit);
  }

  function track(task: Promise<unknown>) {
    active = task;
    const finished = () => {
      if (active !== task) return;
      active = undefined;
      if (pending && timer === undefined && reading === 0) flushDeferred();
    };
    void task.then(finished, finished);
  }

  async function flush() {
    cancelScheduledWrite();
    const write = pending;
    pending = undefined;
    if (!write) return;
    const previous = active;
    const task = Promise.resolve(storage.setItem(write.name, write.value));
    track(previous ? Promise.allSettled([previous, task]) : task);
    await task;
  }

  function flushOnPageExit() {
    void flush().catch((error: unknown) => console.warn("Failed to save deferred state", error));
  }

  function flushDeferred() {
    timer = undefined;
    if (!active) flushOnPageExit();
  }

  return {
    async getItem(name) {
      reading++;
      try {
        await active?.catch(() => undefined);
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
      page.addEventListener("pagehide", flushOnPageExit);
      timer = setTimeout(flushDeferred, WRITE_DELAY_MS);
    },
    removeItem(name) {
      if (pending?.name === name) {
        pending = undefined;
        cancelScheduledWrite();
      }
      if (!active) return storage.removeItem(name);
      const task = active.catch(() => undefined).then(() => storage.removeItem(name));
      track(task);
      return task;
    },
  };
}
