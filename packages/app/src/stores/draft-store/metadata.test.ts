/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  useDraftStore,
  prepareDraftCreation,
  retireDraftCreation,
  claimDraftCreation,
  checkpointHandedOffDraft,
  handoffDraftRevision,
  applyPersistedDraftStorageUpdate,
} from "./index";
import { migratePersistedState, PersistedDraftStoreSchema } from "./migration";
import { draftCreationKey } from "@/composer/draft/creation-key";

import {
  withCreationAdmissionLock,
  withDraftPersistenceLock,
} from "@/composer/draft/creation-admission-lock.web";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { DRAFT_STORE_VERSION } from "./state";

beforeEach(async () => {
  await useDraftStore.persist.clearStorage();
});

const draftKey = "draft:metadata";
const serverId = "host-A";

it("persists composer edits without Web Locks while keeping creation admission closed", async () => {
  expect(navigator.locks).toBeUndefined();
  await withDraftPersistenceLock("paseo-drafts", async () =>
    localStorage.setItem(draftKey, "LAN draft"),
  );
  expect(localStorage.getItem(draftKey)).toBe("LAN draft");
  await expect(withCreationAdmissionLock("draft-owner", async () => undefined)).rejects.toThrow(
    "HTTPS",
  );
});

describe("a draft's plugin metadata", () => {
  beforeEach(() => {
    useDraftStore.setState({
      drafts: {},
      metadataByDraftKey: {},
      metadataVersionByDraftKey: {},
      creationIdByDraftKey: {},
      createModalDraft: null,
      textReplacementRequestByDraftKey: {},
    });
  });

  it("retiring host B preserves host A's identity through persistence and reload", async () => {
    const state = useDraftStore.getState();
    expect(state.ensureDraftCreationId({ serverId, draftKey, proposedId: "pending-on-A" })).toBe(
      "pending-on-A",
    );
    expect(
      state.ensureDraftCreationId({ serverId: "host-B", draftKey, proposedId: "terminal-on-B" }),
    ).toBe("terminal-on-B");
    await state.clearDraftCreationId({ serverId: "host-B", draftKey });
    const saved = PersistedDraftStoreSchema.parse(
      JSON.parse(
        JSON.stringify(useDraftStore.persist.getOptions().partialize!(useDraftStore.getState())),
      ),
    );
    const restored = await migratePersistedState(saved, {
      migrateLegacyImages: async () => [],
      nowMs: 1,
    });
    useDraftStore.setState({
      ...restored,
      creationIdByDraftKey: restored.creationIdByDraftKey ?? {},
    });
    expect(
      useDraftStore
        .getState()
        .ensureDraftCreationId({ serverId, draftKey, proposedId: "must-not-replace-A" }),
    ).toBe("pending-on-A");
    expect(
      useDraftStore
        .getState()
        .ensureDraftCreationId({ serverId: "host-B", draftKey, proposedId: "next-on-B" }),
    ).toBe("next-on-B");
  });

  it("retains a legacy shared ID for unvisited hosts while a retired host gets a fresh ID", async () => {
    useDraftStore.setState({ creationIdByDraftKey: { [draftKey]: "legacy-pending" } });
    const state = useDraftStore.getState();
    expect(
      state.ensureDraftCreationId({ serverId: "host-B", draftKey, proposedId: "ignored" }),
    ).toBe("legacy-pending");
    await state.clearDraftCreationId({ serverId: "host-B", draftKey });
    const saved = PersistedDraftStoreSchema.parse(
      JSON.parse(
        JSON.stringify(useDraftStore.persist.getOptions().partialize!(useDraftStore.getState())),
      ),
    );
    const restored = await migratePersistedState(saved, {
      migrateLegacyImages: async () => [],
      nowMs: 1,
    });
    useDraftStore.setState({
      ...restored,
      creationIdByDraftKey: restored.creationIdByDraftKey ?? {},
    });
    expect(
      useDraftStore
        .getState()
        .ensureDraftCreationId({ serverId, draftKey, proposedId: "ignored-on-A" }),
    ).toBe("legacy-pending");
    expect(
      useDraftStore
        .getState()
        .ensureDraftCreationId({ serverId: "host-B", draftKey, proposedId: "fresh-on-B" }),
    ).toBe("fresh-on-B");
  });

  it("restores the same creation identity and request metadata after a persisted reload", async () => {
    const state = useDraftStore.getState();
    state.editDraftText({ draftKey, text: "review this" });
    state.patchDraftMetadata({ draftKey, patch: { "plugin.review": true } });
    const id = state.ensureDraftCreationId({
      serverId,
      draftKey,
      proposedId: "first-generated-id",
    });
    const request = { initialPrompt: "review this", metadata: { "plugin.review": true } };
    const originalKey = draftCreationKey(id, request);
    const partialize = useDraftStore.persist.getOptions().partialize!;
    const saved = PersistedDraftStoreSchema.parse(
      JSON.parse(JSON.stringify(partialize(useDraftStore.getState()))),
    );
    const restored = await migratePersistedState(saved, {
      migrateLegacyImages: async () => [],
      nowMs: 1,
    });
    useDraftStore.setState({
      ...restored,
      metadataByDraftKey: restored.metadataByDraftKey ?? {},
      creationIdByDraftKey: restored.creationIdByDraftKey ?? {},
    });
    const remounted = useDraftStore.getState();
    const retained = remounted.ensureDraftCreationId({
      serverId,
      draftKey,
      proposedId: "regenerated-on-remount",
    });
    expect(retained).toBe("first-generated-id");
    expect(
      draftCreationKey(retained, {
        initialPrompt: remounted.getDraftInput(draftKey)?.text,
        metadata: remounted.metadataByDraftKey[draftKey],
      }),
    ).toBe(originalKey);
    await remounted.clearDraftCreationId({ serverId, draftKey });
    expect(
      useDraftStore
        .getState()
        .ensureDraftCreationId({ serverId, draftKey, proposedId: "next-draft" }),
    ).toBe("next-draft");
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

it("allocates a fresh creation identity for an explicit content draft after retirement and reload", async () => {
  useDraftStore.setState({
    drafts: {},
    metadataByDraftKey: {},
    metadataVersionByDraftKey: {},
    creationIdByDraftKey: {},
  });
  const input = { serverId, draftKey, proposedId: "explicit-fork-route" };
  const original = await prepareDraftCreation(input);
  const store = useDraftStore.getState();
  store.editDraftText({ draftKey, text: "A newer fork idea" });
  await store.clearDraftCreationId(input);
  const saved = PersistedDraftStoreSchema.parse(
    JSON.parse(
      JSON.stringify(useDraftStore.persist.getOptions().partialize!(useDraftStore.getState())),
    ),
  );
  const restored = await migratePersistedState(saved, {
    migrateLegacyImages: async () => [],
    nowMs: 1,
  });
  useDraftStore.setState({
    ...restored,
    creationIdByDraftKey: restored.creationIdByDraftKey ?? {},
  });
  const next = await prepareDraftCreation(input);
  expect(next).not.toBe(original);
  expect(next).toMatch(/^draft_/);
  expect(await prepareDraftCreation(input)).toBe(next);
  expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe("A newer fork idea");
});

it("reclaims a prepared ID retired before admission without overriding a newer owner", async () => {
  useDraftStore.setState({
    drafts: {},
    metadataByDraftKey: {},
    metadataVersionByDraftKey: {},
    creationIdByDraftKey: {},
  });
  const input = { serverId, draftKey, proposedId: "explicit-route-to-claim" };
  const prepared = await prepareDraftCreation(input);
  await useDraftStore.getState().clearDraftCreationId(input);
  await claimDraftCreation({ serverId, draftKey, expectedId: prepared });
  expect(useDraftStore.getState().getDraftCreationId(input)).toBe(prepared);
  await useDraftStore.getState().clearDraftCreationId(input);
  const newer = await prepareDraftCreation(input);
  await expect(claimDraftCreation({ serverId, draftKey, expectedId: prepared })).rejects.toThrow(
    "The draft now belongs to another start",
  );
  expect(useDraftStore.getState().getDraftCreationId(input)).toBe(newer);
});

describe("cross-window draft storage sync", () => {
  beforeEach(() => {
    useDraftStore.setState({
      drafts: {},
      createModalDraft: null,
      creationIdByDraftKey: {},
      metadataByDraftKey: {},
      metadataVersionByDraftKey: {},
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

describe("cross-window creation ownership", () => {
  beforeEach(() => {
    useDraftStore.setState({
      drafts: {},
      createModalDraft: null,
      metadataByDraftKey: {},
      metadataVersionByDraftKey: {},
      creationIdByDraftKey: {},
      textReplacementRequestByDraftKey: {},
    });
  });
  it("accepts the actual persisted projection and retains owners from both windows on the next save", () => {
    const localScope = JSON.stringify(["local-host", "local-draft"]);
    const peerScope = JSON.stringify(["peer-host", "peer-draft"]);
    const retiredScope = JSON.stringify(["retired-host", "peer-draft"]);
    useDraftStore.setState({
      metadataByDraftKey: { local: { tag: "local" } },
      creationIdByDraftKey: { [localScope]: "unresolved-local-start" },
    });
    const projection = useDraftStore.persist.getOptions().partialize!(useDraftStore.getState());
    const incoming = JSON.stringify({
      version: DRAFT_STORE_VERSION,
      state: {
        ...projection,
        drafts: {
          peer: {
            input: {
              text: "Peer task",
              attachments: [
                { kind: "workspace_file", path: "src/peer.ts", selection: { kind: "whole_file" } },
              ],
            },
            lifecycle: "active",
            updatedAt: 100,
            version: 1,
          },
        },
        metadataByDraftKey: { peer: { tag: "peer", options: { enabled: true } } },
        creationIdByDraftKey: { [peerScope]: "unresolved-peer-start", [retiredScope]: null },
      },
    });
    expect(applyPersistedDraftStorageUpdate(incoming)).toBe(true);
    expect(useDraftStore.getState().getDraftInput("peer")).toEqual({
      text: "Peer task",
      attachments: [
        { kind: "workspace_file", path: "src/peer.ts", selection: { kind: "whole_file" } },
      ],
    });
    expect(useDraftStore.getState().metadataByDraftKey).toEqual({
      local: { tag: "local" },
      peer: { tag: "peer", options: { enabled: true } },
    });
    useDraftStore
      .getState()
      .editDraftText({ draftKey: "local", text: "Local edit after peer update" });
    const saved = useDraftStore.persist.getOptions().partialize!(useDraftStore.getState());
    expect(saved.creationIdByDraftKey).toEqual({
      [localScope]: "unresolved-local-start",
      [peerScope]: "unresolved-peer-start",
      [retiredScope]: null,
    });
    const listener = vi.fn();
    const unsubscribe = useDraftStore.subscribe(listener);
    try {
      expect(applyPersistedDraftStorageUpdate(incoming)).toBe(false);
      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });
  it("merges metadata-only and ownership-only events, including explicit retirement", () => {
    const scope = JSON.stringify([serverId, draftKey]);
    useDraftStore.getState().ensureDraftCreationId({ serverId, draftKey, proposedId: "original" });
    const projection = useDraftStore.persist.getOptions().partialize!(useDraftStore.getState());
    expect(
      applyPersistedDraftStorageUpdate(
        JSON.stringify({
          version: DRAFT_STORE_VERSION,
          state: { ...projection, metadataByDraftKey: { [draftKey]: { enabled: true } } },
        }),
      ),
    ).toBe(true);
    expect(useDraftStore.getState().metadataByDraftKey[draftKey]).toEqual({ enabled: true });
    expect(
      applyPersistedDraftStorageUpdate(
        JSON.stringify({
          version: DRAFT_STORE_VERSION,
          state: {
            drafts: {},
            createModalDraft: null,
            creationIdByDraftKey: { [scope]: null },
            creationVersionByDraftKey: {
              [scope]: (useDraftStore.getState().creationVersionByDraftKey[scope] ?? 0) + 1,
            },
          },
        }),
      ),
    ).toBe(true);
    expect(useDraftStore.getState().creationIdByDraftKey[scope]).toBeNull();
    expect(useDraftStore.getState().metadataByDraftKey[draftKey]).toEqual({ enabled: true });
  });
});

it("rejects stale retirement snapshots after a newer creation is admitted", async () => {
  useDraftStore.setState({
    drafts: {},
    createModalDraft: null,
    metadataByDraftKey: {},
    metadataVersionByDraftKey: {},
    creationIdByDraftKey: {},
    creationVersionByDraftKey: {},
  });
  const input = { serverId, draftKey, proposedId: "new-start" };
  await useDraftStore.getState().clearDraftCreationId(input);
  const stale = useDraftStore.persist.getOptions().partialize!(useDraftStore.getState());
  const admitted = await prepareDraftCreation(input);
  const state = useDraftStore.getState();
  const key = JSON.stringify([serverId, draftKey]);
  const revision = state.creationVersionByDraftKey?.[key];
  expect(
    applyPersistedDraftStorageUpdate(
      JSON.stringify({
        version: DRAFT_STORE_VERSION,
        state: {
          ...stale,
          drafts: {
            unrelated: {
              input: { text: "Peer edit", attachments: [] },
              lifecycle: "active",
              updatedAt: Date.now(),
              version: 1,
            },
          },
        },
      }),
    ),
  ).toBe(true);
  expect(useDraftStore.getState().getDraftCreationId(input)).toBe(admitted);
  expect(useDraftStore.getState().creationVersionByDraftKey[key]).toBe(revision);
  expect(await prepareDraftCreation({ ...input, proposedId: "must-not-replace-pending" })).toBe(
    admitted,
  );
  // An older build's unversioned null is not proof that this admission completed.
  applyPersistedDraftStorageUpdate(
    JSON.stringify({
      version: DRAFT_STORE_VERSION,
      state: { drafts: {}, createModalDraft: null, creationIdByDraftKey: { [key]: null } },
    }),
  );
  expect(useDraftStore.getState().getDraftCreationId(input)).toBe(admitted);
});

it("propagates consumed metadata and patch deletions without resurrecting them from an older peer", () => {
  useDraftStore.setState({
    drafts: {},
    createModalDraft: null,
    metadataByDraftKey: {},
    metadataVersionByDraftKey: {},
  });
  useDraftStore.getState().editDraftText({ draftKey, text: "First task" });
  useDraftStore.getState().patchDraftMetadata({ draftKey, patch: { "plugin.review": true } });
  const olderState = useDraftStore.getState();
  const older = useDraftStore.persist.getOptions().partialize!(olderState);
  useDraftStore.getState().clearDraftInput({ draftKey, lifecycle: "sent" });
  useDraftStore.getState().clearDraftMetadata({ draftKey });
  const consumed = useDraftStore.persist.getOptions().partialize!(useDraftStore.getState());
  useDraftStore.setState(olderState);
  useDraftStore.getState().patchDraftMetadata({ draftKey: "unrelated", patch: { keep: true } });
  expect(
    applyPersistedDraftStorageUpdate(
      JSON.stringify({ version: DRAFT_STORE_VERSION, state: consumed }),
    ),
  ).toBe(true);
  expect(useDraftStore.getState().metadataByDraftKey).toEqual({ unrelated: { keep: true } });
  applyPersistedDraftStorageUpdate(JSON.stringify({ version: DRAFT_STORE_VERSION, state: older }));
  useDraftStore.getState().editDraftText({ draftKey, text: "Next task" });
  expect(
    useDraftStore.persist.getOptions().partialize!(useDraftStore.getState()).metadataByDraftKey?.[
      draftKey
    ],
  ).toBeUndefined();
  useDraftStore.getState().patchDraftMetadata({ draftKey, patch: { flag: true } });
  const selected = useDraftStore.getState();
  useDraftStore.getState().patchDraftMetadata({ draftKey, patch: { flag: null } });
  const cleared = useDraftStore.persist.getOptions().partialize!(useDraftStore.getState());
  useDraftStore.setState(selected);
  expect(
    applyPersistedDraftStorageUpdate(
      JSON.stringify({ version: DRAFT_STORE_VERSION, state: cleared }),
    ),
  ).toBe(true);
  expect(useDraftStore.getState().metadataByDraftKey[draftKey]).toBeUndefined();
});

it("delayed workspace success skips cleanup after another submission acquires the draft", async () => {
  const identity = { serverId, draftKey: "draft:delayed-success" };
  const first = await prepareDraftCreation({ ...identity, proposedId: "first" });
  await retireDraftCreation({ ...identity, expectedId: first });
  const successor = await prepareDraftCreation({ ...identity, proposedId: "next" });
  const consume = vi.fn();
  expect(await retireDraftCreation({ ...identity, expectedId: first }, consume)).toBe(false);
  expect(consume).not.toHaveBeenCalled();
  expect(useDraftStore.getState().getDraftCreationId(identity)).toBe(successor);
});

it("replaces a failed handoff checkpoint and preserves edits made during retry preparation", async () => {
  const destination = { serverId, draftKey: "draft:corrected-handoff", draftId: "handoff" };
  const original = {
    ...destination,
    draft: { text: "original", attachments: [] },
    metadata: { old: true },
  };
  await checkpointHandedOffDraft(original);
  const corrected = {
    ...destination,
    draft: {
      text: "corrected",
      attachments: [
        {
          kind: "workspace_file" as const,
          path: "README.md",
          selection: { kind: "whole_file" as const },
        },
      ],
    },
    metadata: { tag: "retry" },
  };
  expect(
    await checkpointHandedOffDraft({
      ...corrected,
      retryRevision: handoffDraftRevision(destination.draftKey),
    }),
  ).toBe(true);
  expect(useDraftStore.getState().getDraftInput(destination.draftKey)).toEqual(corrected.draft);
  expect(useDraftStore.getState().metadataByDraftKey[destination.draftKey]).toEqual(
    corrected.metadata,
  );
  const retryRevision = handoffDraftRevision(destination.draftKey);
  useDraftStore.getState().stageDraftText({ draftKey: destination.draftKey, text: "newer edit" });
  expect(await checkpointHandedOffDraft({ ...original, retryRevision })).toBe(false);
  expect(useDraftStore.getState().getDraftInput(destination.draftKey)?.text).toBe("newer edit");
  expect(useDraftStore.getState().metadataByDraftKey[destination.draftKey]).toEqual(
    corrected.metadata,
  );
});
