import { describe, expect, it } from "vitest";
import type { PersistStorage, StorageValue } from "zustand/middleware";
import {
  createDraftPersistStorage,
  DRAFT_PERSIST_INTERVAL_MS,
  type PersistenceScheduler,
} from "./persistence";

interface DraftState {
  text: string;
}

function createDraftPersistence() {
  let nowMs = 0;
  let saved: StorageValue<DraftState> | null = null;
  let scheduled: { callback: () => void; dueAt: number } | null = null;
  const storage: PersistStorage<DraftState> = {
    getItem: () => saved,
    setItem: (_name, value) => {
      saved = value;
    },
    removeItem: () => {
      saved = null;
    },
  };
  const scheduler: PersistenceScheduler = {
    now: () => nowMs,
    schedule: (callback, delayMs) => (scheduled = { callback, dueAt: nowMs + delayMs }),
    cancel: () => {
      scheduled = null;
    },
  };
  const drafts = createDraftPersistStorage(storage, scheduler);

  return {
    save(text: string) {
      drafts.setItem("drafts", { state: { text } });
    },
    remove() {
      drafts.removeItem("drafts");
    },
    flush() {
      return drafts.flush();
    },
    advance(ms: number) {
      nowMs += ms;
      if (scheduled && scheduled.dueAt <= nowMs) {
        const { callback } = scheduled;
        scheduled = null;
        callback();
      }
    },
    text() {
      return saved?.state.text ?? null;
    },
  };
}

describe("draft persistence", () => {
  it("checkpoints the first change and the latest change in each interval", () => {
    const drafts = createDraftPersistence();

    drafts.save("a");
    drafts.save("ab");
    drafts.save("abc");
    expect(drafts.text()).toBe("a");

    drafts.advance(DRAFT_PERSIST_INTERVAL_MS - 1);
    expect(drafts.text()).toBe("a");

    drafts.advance(1);
    expect(drafts.text()).toBe("abc");
  });

  it("does not restore a pending draft after storage is cleared", () => {
    const drafts = createDraftPersistence();

    drafts.save("first checkpoint");
    drafts.save("pending checkpoint");
    drafts.remove();
    drafts.advance(DRAFT_PERSIST_INTERVAL_MS);

    expect(drafts.text()).toBeNull();
  });

  it("continues checkpointing the latest change across consecutive intervals", () => {
    const drafts = createDraftPersistence();

    drafts.save("first");
    drafts.save("first interval");
    drafts.advance(DRAFT_PERSIST_INTERVAL_MS);
    expect(drafts.text()).toBe("first interval");

    drafts.save("second");
    drafts.save("second interval");
    drafts.advance(DRAFT_PERSIST_INTERVAL_MS);
    expect(drafts.text()).toBe("second interval");
  });

  it("serializes concurrent flushes single-flight so an older write cannot overwrite a newer draft", async () => {
    let nowMs = 0;
    let savedText: string | null = null;
    let scheduled: { callback: () => void; dueAt: number } | null = null;
    const calls: string[] = [];
    const writes: Array<{ text: string; complete: () => void }> = [];
    const storage: PersistStorage<DraftState> = {
      getItem: () => null,
      setItem: (_name, value) => {
        const text = value.state.text;
        calls.push(text);
        return new Promise<void>((resolve) => {
          writes.push({
            text,
            complete: () => {
              savedText = text;
              resolve();
            },
          });
        });
      },
      removeItem: () => {
        savedText = null;
      },
    };
    const scheduler: PersistenceScheduler = {
      now: () => nowMs,
      schedule: (callback, delayMs) => (scheduled = { callback, dueAt: nowMs + delayMs }),
      cancel: () => {
        scheduled = null;
      },
    };
    const drafts = createDraftPersistStorage(storage, scheduler);

    // First checkpoint starts writing immediately and stays in flight.
    drafts.setItem("drafts", { state: { text: "A" } });
    expect(calls).toEqual(["A"]);
    expect(scheduled).toBeNull();

    // A newer draft arrives while A's write is in flight; an explicit flush joins A's write.
    nowMs += DRAFT_PERSIST_INTERVAL_MS;
    drafts.setItem("drafts", { state: { text: "B" } });
    const flushed = drafts.flush();
    let flushSettled = false;
    void flushed.then(() => {
      flushSettled = true;
      return flushSettled;
    });
    expect(calls).toEqual(["A"]);

    // Let A finish: only then may B be written, and the flush resolves after B.
    writes[0]?.complete();
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(["A", "B"]);
    expect(savedText).toBe("A");
    expect(flushSettled).toBe(false);

    writes[1]?.complete();
    await flushed;
    expect(flushSettled).toBe(true);
    expect(savedText).toBe("B");
  });

  it("serializes removeItem after an in-flight write so pending writes never land after removal", async () => {
    let nowMs = 0;
    let savedText: string | null = null;
    let scheduled: { callback: () => void; dueAt: number } | null = null;
    const calls: string[] = [];
    const removes: string[] = [];
    const writes: Array<{ text: string; complete: () => void }> = [];
    let completeRemove!: () => void;
    const storage: PersistStorage<DraftState> = {
      getItem: () => null,
      setItem: (_name, value) => {
        const text = value.state.text;
        calls.push(text);
        return new Promise<void>((resolve) => {
          writes.push({
            text,
            complete: () => {
              savedText = text;
              resolve();
            },
          });
        });
      },
      removeItem: (name) => {
        removes.push(name);
        return new Promise<void>((resolve) => {
          completeRemove = () => {
            savedText = null;
            resolve();
          };
        });
      },
    };
    const scheduler: PersistenceScheduler = {
      now: () => nowMs,
      schedule: (callback, delayMs) => (scheduled = { callback, dueAt: nowMs + delayMs }),
      cancel: () => {
        scheduled = null;
      },
    };
    const advance = (ms: number) => {
      nowMs += ms;
      if (scheduled && scheduled.dueAt <= nowMs) {
        const { callback } = scheduled;
        scheduled = null;
        callback();
      }
    };
    const settleMicrotasks = async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    };
    const drafts = createDraftPersistStorage(storage, scheduler);

    // A's write starts immediately and stays in flight; B becomes the pending snapshot.
    drafts.setItem("drafts", { state: { text: "A" } });
    nowMs += DRAFT_PERSIST_INTERVAL_MS;
    drafts.setItem("drafts", { state: { text: "B" } });
    expect(calls).toEqual(["A"]);

    // Removal queues behind A's write: it has not run yet, and B must never be written.
    const removed = drafts.removeItem("drafts");
    expect(removes).toEqual([]);

    writes[0]?.complete();
    await settleMicrotasks();
    expect(calls).toEqual(["A"]);
    expect(removes).toEqual(["drafts"]);
    expect(savedText).toBe("A");

    completeRemove();
    await removed;
    expect(savedText).toBeNull();

    // A setItem issued after the removal persists normally, after the remove.
    advance(DRAFT_PERSIST_INTERVAL_MS);
    drafts.setItem("drafts", { state: { text: "C" } });
    expect(calls).toEqual(["A", "C"]);
    writes[1]?.complete();
    await settleMicrotasks();
    expect(savedText).toBe("C");
  });

  it("does not let a flush queued before removal consume a save made after the removal", async () => {
    let nowMs = 0;
    let savedText: string | null = null;
    let scheduled: { callback: () => void; dueAt: number } | null = null;
    const calls: string[] = [];
    const removes: string[] = [];
    const writes: Array<{ text: string; complete: () => void }> = [];
    const storage: PersistStorage<DraftState> = {
      getItem: () => null,
      setItem: (_name, value) => {
        const text = value.state.text;
        calls.push(text);
        return new Promise<void>((resolve) => {
          writes.push({
            text,
            complete: () => {
              savedText = text;
              resolve();
            },
          });
        });
      },
      removeItem: (name) => {
        removes.push(name);
        savedText = null;
      },
    };
    const scheduler: PersistenceScheduler = {
      now: () => nowMs,
      schedule: (callback, delayMs) => (scheduled = { callback, dueAt: nowMs + delayMs }),
      cancel: () => {
        scheduled = null;
      },
    };
    const settleMicrotasks = async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    };
    const drafts = createDraftPersistStorage(storage, scheduler);

    // A's write starts immediately and stays in flight.
    drafts.setItem("drafts", { state: { text: "A" } });
    expect(calls).toEqual(["A"]);

    // Flush queues behind A's in-flight write; removal queues behind that flush;
    // C is saved after the removal and flushed explicitly. The earlier flush
    // captured nothing, so it must leave C alone instead of writing it before
    // the queued removal deletes it.
    const firstFlush = drafts.flush();
    const removed = drafts.removeItem("drafts");
    drafts.setItem("drafts", { state: { text: "C" } });
    const secondFlush = drafts.flush();
    expect(calls).toEqual(["A"]);
    expect(removes).toEqual([]);
    expect(scheduled).toBeNull();

    writes[0]?.complete();
    await settleMicrotasks();
    expect(removes).toEqual(["drafts"]);
    expect(calls).toEqual(["A", "C"]);
    expect(savedText).toBeNull();

    writes[1]?.complete();
    await Promise.all([firstFlush, removed, secondFlush]);
    expect(savedText).toBe("C");
  });

  it("flushes the latest pending change before the interval ends", async () => {
    const drafts = createDraftPersistence();

    drafts.save("first checkpoint");
    drafts.save("pending checkpoint");
    await drafts.flush();

    expect(drafts.text()).toBe("pending checkpoint");
  });
});
