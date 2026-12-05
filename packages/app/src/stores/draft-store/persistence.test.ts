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
  it("blocks creation on a failed explicit checkpoint and can checkpoint a corrected retry", async () => {
    let fail = true;
    let saved: StorageValue<DraftState> | null = null;
    const drafts = createDraftPersistStorage<DraftState>({
      getItem: () => saved,
      setItem: (_name, value) => {
        if (fail) throw new Error("Storage unavailable");
        saved = value;
      },
      removeItem: () => {
        saved = null;
      },
    });
    await expect(drafts.checkpoint("drafts", { state: { text: "original" } })).rejects.toThrow(
      "Storage unavailable",
    );
    fail = false;
    await drafts.checkpoint("drafts", { state: { text: "corrected" } });
    expect(await drafts.getItem("drafts")).toEqual({ state: { text: "corrected" } });
  });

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

  it("flushes the latest pending change before the interval ends", async () => {
    const drafts = createDraftPersistence();

    drafts.save("first checkpoint");
    drafts.save("pending checkpoint");
    await drafts.flush();

    expect(drafts.text()).toBe("pending checkpoint");
  });
});

it("flush waits for retirement already started by an automatic asynchronous write", async () => {
  interface CreationState {
    creationId: string | null;
  }
  let saved: StorageValue<CreationState> = { state: { creationId: "old-creation" } };
  let commit!: () => void;
  const gate = new Promise<void>((resolve) => {
    commit = resolve;
  });
  const drafts = createDraftPersistStorage<CreationState>({
    getItem: () => saved,
    setItem: async (_name, value) => {
      await gate;
      saved = value;
    },
    removeItem: () => {},
  });
  const automatic = drafts.setItem("drafts", { state: { creationId: null } });
  const flushed = drafts.flush().then(() => {
    expect(saved.state.creationId).toBeNull();
    return null;
  });
  commit();
  await flushed;
  await automatic;
});

it("preserves saved drafts through failed reads and background writes until hydration recovers", async () => {
  let failed = true;
  let saved: StorageValue<DraftState> = { state: { text: "saved creation owner" } };
  const drafts = createDraftPersistStorage<DraftState>({
    getItem: () => {
      if (failed) throw new Error("Read unavailable");
      return saved;
    },
    setItem: (_name, value) => {
      saved = value;
    },
    removeItem: () => {},
  });
  await expect(Promise.resolve().then(() => drafts.getItem("drafts"))).rejects.toThrow(
    "Read unavailable",
  );
  drafts.setItem("drafts", { state: { text: "empty startup defaults" } });
  await drafts.flush();
  expect(saved).toEqual({ state: { text: "saved creation owner" } });
  await expect(
    drafts.checkpoint("drafts", { state: { text: "unhydrated checkpoint" } }),
  ).rejects.toThrow();
  failed = false;
  expect(await drafts.getItem("drafts")).toEqual({ state: { text: "saved creation owner" } });
  drafts.setItem("drafts", { state: { text: "recovered edit" } });
  await drafts.flush();
  expect(saved).toEqual({ state: { text: "recovered edit" } });
});
