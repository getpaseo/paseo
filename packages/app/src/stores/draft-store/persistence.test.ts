import { describe, expect, it } from "vitest";
import type { PersistStorage, StateStorage, StorageValue } from "zustand/middleware";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import { PersistedDraftStoreSchema } from "./migration";
import {
  createDraftPersistSerializer,
  createDraftPersistStorage,
  createDraftPersistWriteSchema,
  DRAFT_PERSIST_INTERVAL_MS,
  type PersistenceScheduler,
} from "./persistence";
import type { DraftRecord, DraftStoreState } from "./state";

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

function createMemoryStateStorage() {
  const map = new Map<string, string>();
  let writes = 0;
  const backing: StateStorage = {
    getItem: (name) => map.get(name) ?? null,
    setItem: (name, value) => {
      writes += 1;
      map.set(name, value);
    },
    removeItem: (name) => {
      map.delete(name);
    },
  };
  return {
    backing,
    raw: (name: string) => map.get(name) ?? null,
    setRaw: (name: string, value: string) => map.set(name, value),
    writeCount: () => writes,
  };
}

function makeDraftRecord(text: string, version = 1, updatedAt = 100): DraftRecord {
  return {
    input: { text, attachments: [] },
    lifecycle: "active",
    updatedAt,
    version,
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

  it("flushes the latest pending change before the interval ends", async () => {
    const drafts = createDraftPersistence();

    drafts.save("first checkpoint");
    drafts.save("pending checkpoint");
    await drafts.flush();

    expect(drafts.text()).toBe("pending checkpoint");
  });

  it("round-trips persisted drafts with exact JSON equivalence across incremental edits", async () => {
    const mem = createMemoryStateStorage();
    const validated = createValidatedPersistStorage(mem.backing, PersistedDraftStoreSchema, {
      skipUnchanged: true,
      writeSchema: createDraftPersistWriteSchema(),
      serialize: createDraftPersistSerializer(),
    });

    const imageDraft: DraftRecord = {
      input: {
        text: "with image",
        attachments: [
          {
            kind: "image",
            metadata: {
              id: "img-1",
              mimeType: "image/png",
              storageType: "desktop-file",
              storageKey: "/tmp/img-1.png",
              fileName: "shot.png",
              byteSize: 128,
              createdAt: 42,
            },
          },
        ],
      },
      lifecycle: "active",
      updatedAt: 100,
      version: 1,
    };

    const initialState: DraftStoreState = {
      drafts: {
        "agent:1": makeDraftRecord("hello"),
        'weird "key"\\with\nnewline': imageDraft,
      },
      createModalDraft: null,
    };
    const initialEnvelope = { state: initialState, version: 5 };

    await validated.setItem("paseo-drafts", initialEnvelope);
    expect(mem.raw("paseo-drafts")).toBe(JSON.stringify(initialEnvelope));

    // Same reference is skipped when skipUnchanged is enabled.
    await validated.setItem("paseo-drafts", initialEnvelope);
    expect(mem.writeCount()).toBe(1);

    expect(await validated.getItem("paseo-drafts")).toEqual(initialEnvelope);

    // Updating a single draft reuses cached unchanged entries and matches JSON.stringify.
    const nextState: DraftStoreState = {
      drafts: {
        ...initialState.drafts,
        "agent:1": makeDraftRecord("hello world", 2, 200),
      },
      createModalDraft: null,
    };
    const nextEnvelope = { state: nextState, version: 5 };
    await validated.setItem("paseo-drafts", nextEnvelope);
    expect(mem.raw("paseo-drafts")).toBe(JSON.stringify(nextEnvelope));
    expect(await validated.getItem("paseo-drafts")).toEqual(nextEnvelope);

    // Updating only createModalDraft reuses the cached drafts JSON fragment.
    const modalState: DraftStoreState = {
      drafts: nextState.drafts,
      createModalDraft: makeDraftRecord("modal prompt", 1, 300),
    };
    const modalEnvelope = { state: modalState, version: 5 };
    await validated.setItem("paseo-drafts", modalEnvelope);
    expect(mem.raw("paseo-drafts")).toBe(JSON.stringify(modalEnvelope));
    expect(await validated.getItem("paseo-drafts")).toEqual(modalEnvelope);
  });

  it("falls back to null and clears storage when persisted data is corrupt or invalid", async () => {
    const mem = createMemoryStateStorage();
    const validated = createValidatedPersistStorage(mem.backing, PersistedDraftStoreSchema, {
      skipUnchanged: true,
      writeSchema: createDraftPersistWriteSchema(),
      serialize: createDraftPersistSerializer(),
    });

    mem.setRaw("paseo-drafts", "{not valid json");
    expect(await validated.getItem("paseo-drafts")).toBeNull();
    expect(mem.raw("paseo-drafts")).toBeNull();

    mem.setRaw(
      "paseo-drafts",
      JSON.stringify({ state: { drafts: { bad: { input: { text: 123 } } } }, version: 5 }),
    );
    expect(await validated.getItem("paseo-drafts")).toBeNull();
    expect(mem.raw("paseo-drafts")).toBeNull();
  });

  it("rejects invalid draft writes and accepts valid legacy unmigrated records", async () => {
    const writeSchema = createDraftPersistWriteSchema();

    expect(
      writeSchema.safeParse({
        drafts: { ok: makeDraftRecord("valid") },
        createModalDraft: null,
        extraKey: true,
      }).success,
    ).toBe(false);

    expect(
      writeSchema.safeParse({
        drafts: {
          bad: {
            input: { text: "ok", attachments: [], unknownField: 1 },
            lifecycle: "active",
            updatedAt: 1,
            version: 1,
          },
        },
        createModalDraft: null,
      }).success,
    ).toBe(false);

    // Valid legacy flat record format should still pass write validation before migration completes.
    expect(
      writeSchema.safeParse({
        drafts: {
          legacy: {
            text: "legacy draft",
            images: [{ uri: "file:///tmp/photo.png", mimeType: "image/png" }],
          },
        },
        createModalDraft: null,
      }).success,
    ).toBe(true);
  });
});
