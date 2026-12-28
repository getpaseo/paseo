import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { applyPersistedDraftStorageUpdate, useDraftStore } from "./index";
import { DRAFT_STORE_VERSION } from "./state";

const draftKey = "draft:metadata";

describe("a draft's plugin metadata", () => {
  beforeEach(() => {
    useDraftStore.setState({
      drafts: {},
      createModalDraft: null,
      metadataByDraftKey: {},
      textReplacementRequestByDraftKey: {},
    });
  });

  it("is there when the draft's composer mounts again", () => {
    const store = useDraftStore.getState();
    store.editDraftText({ draftKey, text: "review this" });
    store.patchDraftMetadata({ draftKey, patch: { "plugin.review": true, "plugin.tag": "a" } });
    store.patchDraftMetadata({ draftKey, patch: { "plugin.tag": null } });

    // A remount reads the store again; nothing from the unmounted composer is kept.
    const remounted = useDraftStore.getState();
    expect(remounted.getDraftInput(draftKey)?.text).toBe("review this");
    expect(remounted.metadataByDraftKey[draftKey]).toEqual({ "plugin.review": true });
  });

  it("is dropped with the prompt once the draft is sent, and not before", () => {
    const store = useDraftStore.getState();
    store.patchDraftMetadata({ draftKey, patch: { "plugin.review": true } });

    store.clearDraftInput({ draftKey, lifecycle: "abandoned" });
    expect(useDraftStore.getState().metadataByDraftKey[draftKey]).toEqual({
      "plugin.review": true,
    });

    store.clearDraftMetadata({ draftKey });
    expect(useDraftStore.getState().metadataByDraftKey[draftKey]).toBeUndefined();
  });
});

describe("cross-window draft storage sync", () => {
  beforeEach(() => {
    useDraftStore.setState({
      drafts: {},
      createModalDraft: null,
      metadataByDraftKey: {},
      textReplacementRequestByDraftKey: {},
    });
  });

  it("skips setState on no-op storage updates and notifies mounted editors when peer text changes", () => {
    useDraftStore.setState({
      drafts: {
        agentA: {
          input: { text: "old text", attachments: [] },
          lifecycle: "active",
          updatedAt: 100,
          version: 1,
        },
      },
    });

    const listener = vi.fn();
    const unsubscribe = useDraftStore.subscribe(listener);
    try {
      const sameEnvelope = JSON.stringify({
        version: DRAFT_STORE_VERSION,
        state: {
          drafts: {
            agentA: {
              input: { text: "old text", attachments: [] },
              lifecycle: "active",
              updatedAt: 100,
              version: 1,
            },
          },
          createModalDraft: null,
        },
      });
      expect(applyPersistedDraftStorageUpdate(sameEnvelope)).toBe(false);
      expect(listener).not.toHaveBeenCalled();

      const updatedEnvelope = JSON.stringify({
        version: DRAFT_STORE_VERSION,
        state: {
          drafts: {
            agentA: {
              input: { text: "from peer window", attachments: [] },
              lifecycle: "active",
              updatedAt: 200,
              version: 2,
            },
          },
          createModalDraft: null,
        },
      });
      expect(applyPersistedDraftStorageUpdate(updatedEnvelope)).toBe(true);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(useDraftStore.getState().getDraftInput("agentA")?.text).toBe("from peer window");
      expect(useDraftStore.getState().textReplacementRequestByDraftKey.agentA).toBe(1);
    } finally {
      unsubscribe();
    }
  });

  it("writes abandoned tombstones when discarding orphaned workspace drafts so peers do not resurrect them", () => {
    const orphanKey = buildDraftStoreKey({
      serverId: "srv-1",
      agentId: "",
      draftId: "orphan-1",
    });
    useDraftStore.setState({
      drafts: {
        [orphanKey]: {
          input: { text: "stale tab draft", attachments: [] },
          lifecycle: "active",
          updatedAt: 100,
          version: 1,
        },
      },
    });

    expect(useDraftStore.getState().discardOrphanedWorkspaceDrafts(new Set())).toBe(true);
    expect(useDraftStore.getState().drafts[orphanKey]).toMatchObject({
      lifecycle: "abandoned",
      input: { text: "", attachments: [] },
    });
    // Subsequent sweeps treat the tombstone as already discarded.
    expect(useDraftStore.getState().discardOrphanedWorkspaceDrafts(new Set())).toBe(false);
  });

  it("flushes locally staged typing before merging a delayed peer storage update", () => {
    const store = useDraftStore.getState();
    useDraftStore.setState({
      drafts: {
        agentA: {
          input: { text: "hel", attachments: [] },
          lifecycle: "active",
          updatedAt: 100,
          version: 1,
        },
      },
    });

    // User types before the next paint commits the staged edit.
    store.stageDraftText({ draftKey: "agentA", text: "hello" });

    // A delayed peer update with an older timestamp arrives before paint.
    const delayedPeerUpdate = JSON.stringify({
      version: DRAFT_STORE_VERSION,
      state: {
        drafts: {
          agentA: {
            input: { text: "from peer earlier", attachments: [] },
            lifecycle: "active",
            updatedAt: Date.now() - 10_000,
            version: 2,
          },
        },
        createModalDraft: null,
      },
    });

    expect(applyPersistedDraftStorageUpdate(delayedPeerUpdate)).toBe(false);
    expect(useDraftStore.getState().getDraftInput("agentA")?.text).toBe("hello");
    expect(useDraftStore.getState().textReplacementRequestByDraftKey.agentA).toBeUndefined();
  });
});
