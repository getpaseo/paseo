import equal from "fast-deep-equal";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { AttachmentMetadata, WorkspaceFileComposerAttachment } from "@/attachments/types";
import { appendWorkspaceFileAttachment } from "@/attachments/workspace-file";
import {
  garbageCollectAttachments,
  persistAttachmentFromDataUrl,
  persistAttachmentFromFileUri,
} from "@/attachments/service";
import { collectRetainedAttachmentIds } from "@/attachments/gc-retention";
import { buildDaemonUploadAttachmentId } from "@/attachments/utils";
import { isWorkspaceTabDraftKey } from "@/stores/draft-keys";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import { useSessionStore, type SessionState } from "@/stores/session-store";
import { useWorkspaceAttachmentsStore } from "@/attachments/workspace-attachments-store";
import {
  activeDraftText,
  applyClearDraftRecord,
  editDraftRecordText,
  collectReferencedAttachmentIdsFromState,
  DRAFT_STORE_VERSION,
  DraftStoreStateSchema,
  isAttachmentMetadata,
  isCanonicalDraftInput,
  isLegacyDraftImage,
  mergeDraftStoreStates,
  normalizeComposerAttachment,
  pruneFinalizedDraftRecords,
  toDraftInputIfReady,
  type DraftInput,
  type DraftLifecycleState,
  type DraftRecord,
  type DraftStoreState,
} from "./state";
import { isWeb } from "@/constants/platform";
import {
  migrateDraftInput,
  migratePersistedState,
  type MigrateLegacyImages,
  PersistedDraftStoreSchema,
} from "./migration";
import { createDraftPersistStorage } from "./persistence";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { AfterPaintPublication } from "@/composer/after-paint-publication";
import { applyMetadataPatch } from "@/composer/draft/metadata";
import { hasDraftContent } from "@/composer/draft/input-draft-core";
import { generateDraftId } from "@/stores/draft-keys";
import {
  withCreationAdmissionLock,
  withDraftPersistenceLock,
} from "@/composer/draft/creation-admission-lock";

export type { DraftInput, DraftLifecycleState } from "./state";

interface DraftStoreActions {
  getDraftRevision: (draftKey: string) => number;
  getDraftInput: (draftKey: string) => DraftInput | undefined;
  hydrateDraftInput: (input: { draftKey: string }) => Promise<DraftInput | undefined>;
  saveDraftInput: (input: { draftKey: string; draft: DraftInput }) => void;
  restoreDraftInputIfEmpty: (input: { draftKey: string; draft: DraftInput }) => boolean;
  /** Saves what `update` makes of the current input; an emptied input abandons the draft. */
  updateDraftInput: (input: {
    draftKey: string;
    update: (current: DraftInput) => DraftInput;
  }) => void;
  stageDraftText: (input: { draftKey: string; text: string }) => void;
  flushDraftText: (draftKey: string) => void;
  editDraftText: (input: { draftKey: string; text: string }) => void;
  /**
   * Sets the text on behalf of something other than the input, which then shows it. Use
   * `editDraftText` for the input's own edits.
   */
  replaceDraftText: (input: { draftKey: string; text: string }) => void;
  /** `replaceDraftText` with what `update` makes of the current text, empty when it was sent. */
  updateDraftText: (input: { draftKey: string; update: (current: string) => string }) => void;
  markDraftLifecycle: (input: { draftKey: string; lifecycle: DraftLifecycleState }) => void;
  clearDraftInput: (input: {
    draftKey: string;
    lifecycle?: Exclude<DraftLifecycleState, "active">;
  }) => void;
  discardOrphanedWorkspaceDrafts: (openDraftKeys: ReadonlySet<string>) => boolean;
  /** Plugin metadata the draft will create its agent with; see `composer/draft/metadata`. */
  patchDraftMetadata: (input: { draftKey: string; patch: Record<string, JsonValue> }) => void;
  clearDraftMetadata: (input: { draftKey: string }) => void;
  getDraftCreationId: (input: { serverId: string; draftKey: string }) => string | undefined;
  ensureDraftCreationId: (input: {
    serverId: string;
    draftKey: string;
    proposedId: string;
  }) => string;
  clearDraftCreationId: (input: {
    serverId: string;
    draftKey: string;
    expectedId?: string;
  }) => Promise<boolean>;
  attachWorkspaceFile: (input: {
    draftKey: string;
    attachment: WorkspaceFileComposerAttachment;
  }) => Promise<void>;
  getCreateModalDraft: () => DraftInput | null;
  saveCreateModalDraft: (draft: DraftInput | null) => void;
  collectActiveAttachmentIds: () => string[];
}

interface DraftStoreRuntimeState {
  attachmentFocusRequestByDraftKey: Record<string, number>;
  /** Counts `replaceDraftText`, so a mounted input knows to show text it did not type. */
  textReplacementRequestByDraftKey: Record<string, number>;
  /**
   * Kept beside the prompt so a composer that remounts finds it. Persisted, and not cleared
   * with an emptied prompt: a plugin's choice outlives the text until the draft is sent.
   */
  metadataByDraftKey: Record<string, Record<string, JsonValue>>;
  metadataVersionByDraftKey: Record<string, number>;
  creationIdByDraftKey: Record<string, string | null>;
  creationVersionByDraftKey: Record<string, number>;
}

type DraftStore = DraftStoreState & DraftStoreRuntimeState & DraftStoreActions;

export function hasUnsavedDraft(state: DraftStoreState, draftKey: string): boolean {
  const record = state.drafts[draftKey];
  return record?.lifecycle === "active" && hasDraftContent(record.input);
}

const stagedDraftText = new Map<string, AfterPaintPublication<string>>();

function cancelStagedDraftText(draftKey: string): void {
  stagedDraftText.get(draftKey)?.cancel();
  stagedDraftText.delete(draftKey);
}

const DRAFT_STORE_STORAGE_KEY = "paseo-drafts";

let gcScheduled = false;
const validatedDraftStorage = createValidatedPersistStorage(
  AsyncStorage,
  PersistedDraftStoreSchema,
);
const draftPersistStorage = createDraftPersistStorage({
  ...validatedDraftStorage,
  setItem: (name, value) =>
    withDraftPersistenceLock(DRAFT_STORE_STORAGE_KEY, async () => {
      const saved = await validatedDraftStorage.getItem(name);
      const current = DraftStoreStateSchema.safeParse(value.state);
      const previous = DraftStoreStateSchema.safeParse(saved?.state);
      // Initial migration still owns legacy shapes. Canonical writes retain peer owners
      // even when their storage events have not reached this window yet.
      await validatedDraftStorage.setItem(name, {
        ...value,
        state:
          current.success && previous.success
            ? mergeDraftStoreStates(previous.data, current.data)
            : value.state,
      });
    }),
});

let finishInitialHydration: () => void;
let hydrationError: unknown;
const initialHydration = new Promise<void>((resolve) => {
  finishInitialHydration = resolve;
});

async function withSharedDraftOwner<T>(
  input: { serverId: string; draftKey: string },
  update: (store: DraftStore) => Promise<T>,
): Promise<T> {
  await initialHydration;
  if (hydrationError !== undefined) {
    await useDraftStore.persist.rehydrate();
    if (hydrationError !== undefined) throw hydrationError;
  }
  return withCreationAdmissionLock(
    `draft-owner:${JSON.stringify([input.serverId, input.draftKey])}`,
    async () => {
      await draftPersistStorage.flush();
      applyPersistedDraftStorageUpdate(await AsyncStorage.getItem(DRAFT_STORE_STORAGE_KEY));
      return update(useDraftStore.getState());
    },
  );
}

async function checkpointDraftState() {
  const value = {
    state: persistedDraftState(useDraftStore.getState()),
    version: DRAFT_STORE_VERSION,
  };
  try {
    await draftPersistStorage.checkpoint(DRAFT_STORE_STORAGE_KEY, value);
  } catch (error) {
    // A rejected checkpoint consumed the queued write. Queue current state for the next flush.
    void draftPersistStorage.setItem(DRAFT_STORE_STORAGE_KEY, {
      ...value,
      state: persistedDraftState(useDraftStore.getState()),
    });
    throw error;
  }
}

export function handoffDraftRevision(draftKey: string) {
  useDraftStore.getState().flushDraftText(draftKey);
  const state = useDraftStore.getState();
  return {
    version: state.drafts[draftKey]?.version,
    updatedAt: state.drafts[draftKey]?.updatedAt,
    metadataVersion: state.metadataVersionByDraftKey[draftKey],
  };
}

export function checkpointHandedOffDraft(input: {
  serverId: string;
  draftKey: string;
  draftId: string;
  draft: DraftInput;
  metadata: Record<string, JsonValue>;
  retryRevision?: ReturnType<typeof handoffDraftRevision>;
}): Promise<boolean> {
  return withSharedDraftOwner(input, async (store) => {
    const owner = store.getDraftCreationId(input);
    if (
      store.creationIdByDraftKey[JSON.stringify([input.serverId, input.draftKey])] === null ||
      (owner && owner !== input.draftId)
    )
      return false;
    // A corrected submission replaces the previous checkpoint only while the destination
    // still contains the revision seen by the submitter. A replay keeps its saved input.
    const expected = input.retryRevision;
    if (expected && !equal(expected, handoffDraftRevision(input.draftKey))) return false;
    if (!owner || expected) {
      if (!owner) store.ensureDraftCreationId({ ...input, proposedId: input.draftId });
      store.saveDraftInput({ draftKey: input.draftKey, draft: input.draft });
      if (expected) store.clearDraftMetadata({ draftKey: input.draftKey });
      store.patchDraftMetadata({ draftKey: input.draftKey, patch: input.metadata });
    }
    await checkpointDraftState();
    return true;
  });
}

export async function prepareDraftCreation(input: {
  serverId: string;
  draftKey: string;
  proposedId: string;
  reclaimRetired?: boolean;
}): Promise<string> {
  return withSharedDraftOwner(input, async (store) => {
    const retired =
      store.creationIdByDraftKey[JSON.stringify([input.serverId, input.draftKey])] === null;
    const proposedId = retired && !input.reclaimRetired ? generateDraftId() : input.proposedId;
    const id = store.ensureDraftCreationId({ ...input, proposedId });
    await checkpointDraftState();
    return id;
  });
}

/** Called under the creation admission lock, so a late terminal cannot detach this start. */
export async function claimDraftCreation(input: {
  serverId: string;
  draftKey: string;
  expectedId: string;
}): Promise<void> {
  const actual = await prepareDraftCreation({
    serverId: input.serverId,
    draftKey: input.draftKey,
    proposedId: input.expectedId,
    reclaimRetired: true,
  });
  if (actual !== input.expectedId)
    throw new Error(
      "The draft now belongs to another start. Submit it again from the current draft.",
    );
}

/** Check shared ownership and persist cleanup before releasing the owner lock. */
export async function withOwnedDraft(
  input: {
    serverId: string;
    draftKey: string;
    expectedId?: string;
  },
  update: (state: DraftStore) => void | Promise<void>,
): Promise<boolean> {
  if (!input.expectedId) return false;
  return withSharedDraftOwner(input, async (state) => {
    if (state.getDraftCreationId(input) !== input.expectedId) return false;
    await update(state);
    await checkpointDraftState();
    return true;
  });
}

export function retireDraftCreation(
  input: {
    serverId: string;
    draftKey: string;
    expectedId?: string;
  },
  consume?: (state: DraftStore) => void | Promise<void>,
): Promise<boolean> {
  return withOwnedDraft(input, (state) => {
    const consumed = consume?.(state);
    const key = JSON.stringify([input.serverId, input.draftKey]);
    useDraftStore.setState({
      creationIdByDraftKey: { ...state.creationIdByDraftKey, [key]: null },
      creationVersionByDraftKey: {
        ...state.creationVersionByDraftKey,
        [key]: Math.max(Date.now(), (state.creationVersionByDraftKey[key] ?? 0) + 1),
      },
    });
    return consumed;
  });
}

function persistedDraftState({
  drafts,
  createModalDraft,
  metadataByDraftKey,
  metadataVersionByDraftKey,
  creationIdByDraftKey,
  creationVersionByDraftKey,
}: DraftStore) {
  return {
    drafts,
    createModalDraft,
    metadataByDraftKey,
    metadataVersionByDraftKey,
    creationIdByDraftKey,
    creationVersionByDraftKey,
  };
}

export function flushDraftPersistStorage(): Promise<void> {
  return draftPersistStorage?.flush() ?? Promise.resolve();
}

function createDraftRecord(input: {
  draft: DraftInput;
  lifecycle: DraftLifecycleState;
  previousVersion?: number;
}): DraftRecord {
  return {
    input: {
      text: input.draft.text,
      attachments: input.draft.attachments.map(normalizeComposerAttachment),
    },
    lifecycle: input.lifecycle,
    updatedAt: Date.now(),
    version: (input.previousVersion ?? 0) + 1,
  };
}

const migrateLegacyImages: MigrateLegacyImages = async (images) => {
  if (images.length === 0) {
    return [];
  }

  const migrated = await Promise.all(
    images.map(async (entry) => {
      if (isAttachmentMetadata(entry)) {
        return entry;
      }
      if (!isLegacyDraftImage(entry)) {
        return null;
      }

      try {
        if (entry.uri.startsWith("data:")) {
          return await persistAttachmentFromDataUrl({
            dataUrl: entry.uri,
            mimeType: entry.mimeType,
          });
        }

        return await persistAttachmentFromFileUri({
          uri: entry.uri,
          mimeType: entry.mimeType,
        });
      } catch (error) {
        console.warn("[DraftStore] Failed to migrate legacy draft attachment", {
          uri: entry.uri,
          error,
        });
        return null;
      }
    }),
  );

  return migrated.filter((entry): entry is AttachmentMetadata => entry !== null);
};

async function runAttachmentGc(): Promise<void> {
  gcScheduled = false;
  // Persisted context may retain browser-element screenshots after a reload.
  try {
    await useWorkspaceAttachmentsStore.hydrate();
  } catch {
    return;
  }
  const nowMs = Date.now();

  useDraftStore.setState((state) => {
    const prunedDrafts = pruneFinalizedDraftRecords({ drafts: state.drafts, nowMs });
    if (prunedDrafts === state.drafts) {
      return state;
    }
    return {
      ...state,
      drafts: prunedDrafts,
    };
  });

  const referencedIds = new Set<string>();
  for (const id of useDraftStore.getState().collectActiveAttachmentIds()) {
    referencedIds.add(id);
  }
  for (const id of collectRetainedAttachmentIds()) {
    referencedIds.add(id);
  }

  const pendingByDraftId = useCreateFlowStore.getState().pendingByDraftId;
  for (const pendingCreate of Object.values(pendingByDraftId)) {
    if (pendingCreate.lifecycle !== "active" || !pendingCreate.images) {
      continue;
    }
    for (const image of pendingCreate.images) {
      referencedIds.add(image.id);
    }
  }

  const sessions = useSessionStore.getState().sessions;
  for (const [serverId, session] of Object.entries(sessions)) {
    collectStreamUserImageIds(serverId, session.agentStreamTail, referencedIds);
    collectStreamUserImageIds(serverId, session.agentStreamHead, referencedIds);
  }

  // Browser-element screenshots live in the workspace attachment store, not in
  // drafts, so collect their ids here to keep them from being garbage collected
  // before the user sends the message.
  const attachmentsByScope = useWorkspaceAttachmentsStore.getState().attachmentsByScope;
  for (const attachments of Object.values(attachmentsByScope)) {
    for (const attachment of attachments) {
      if (attachment.kind === "browser_element" && attachment.attachment.screenshot) {
        referencedIds.add(attachment.attachment.screenshot.id);
      }
    }
  }

  try {
    await garbageCollectAttachments({ referencedIds });
  } catch (error) {
    console.warn("[DraftStore] Attachment garbage collection failed", error);
  }
}

function collectStreamUserImageIds(
  serverId: string,
  streams: SessionState["agentStreamTail"],
  referencedIds: Set<string>,
): void {
  for (const stream of streams.values()) {
    for (const item of stream) {
      if (item.kind !== "user_message") continue;
      for (const image of item.images ?? []) {
        referencedIds.add(image.id);
        if ("storageType" in image && image.storageType === "daemon-upload") {
          referencedIds.add(buildDaemonUploadAttachmentId(serverId, image.id));
        }
      }
    }
  }
}

function scheduleAttachmentGc(): void {
  if (gcScheduled) {
    return;
  }
  gcScheduled = true;
  if (typeof queueMicrotask === "function") {
    queueMicrotask(() => {
      void runAttachmentGc();
    });
    return;
  }
  setTimeout(() => {
    void runAttachmentGc();
  }, 0);
}

async function migrateAllLegacyDrafts(): Promise<void> {
  const state = useDraftStore.getState();
  const keys = Object.entries(state.drafts)
    .filter(([, record]) => record.lifecycle === "active" && !isCanonicalDraftInput(record.input))
    .map(([draftKey]) => draftKey);

  for (const draftKey of keys) {
    try {
      await state.hydrateDraftInput({ draftKey });
    } catch (error) {
      console.warn("[DraftStore] Failed to migrate draft during startup", {
        draftKey,
        error,
      });
    }
  }
}

export const useDraftStore = create<DraftStore>()(
  persist(
    (set, get) => ({
      drafts: {},
      createModalDraft: null,
      attachmentFocusRequestByDraftKey: {},
      textReplacementRequestByDraftKey: {},
      metadataByDraftKey: {},
      metadataVersionByDraftKey: {},
      creationIdByDraftKey: {},
      creationVersionByDraftKey: {},

      getDraftCreationId: (input) => {
        const ids = get().creationIdByDraftKey;
        const scoped = ids[JSON.stringify([input.serverId, input.draftKey])];
        // COMPAT(hostScopedDraftCreationIds): added in v0.17.3, remove after 2027-05-27.
        // Missing host entries inherit older shared IDs; null retires one host's claim only.
        return scoped === null ? undefined : (scoped ?? ids[input.draftKey] ?? undefined);
      },
      ensureDraftCreationId: (input) => {
        const scopeKey = JSON.stringify([input.serverId, input.draftKey]);
        const id = get().getDraftCreationId(input) ?? input.proposedId;
        if (
          get().creationIdByDraftKey[scopeKey] !== id ||
          get().creationVersionByDraftKey[scopeKey] === undefined
        ) {
          set((state) => ({
            creationIdByDraftKey: { ...state.creationIdByDraftKey, [scopeKey]: id },
            creationVersionByDraftKey: {
              ...state.creationVersionByDraftKey,
              [scopeKey]: Math.max(
                Date.now(),
                (state.creationVersionByDraftKey[scopeKey] ?? 0) + 1,
              ),
            },
          }));
        }
        return id;
      },
      clearDraftCreationId: (input) => {
        const expectedId = input.expectedId ?? get().getDraftCreationId(input);
        return retireDraftCreation({ ...input, expectedId });
      },

      getDraftRevision: (draftKey) => {
        get().flushDraftText(draftKey);
        return get().drafts[draftKey]?.version ?? 0;
      },

      getDraftInput: (draftKey) => {
        const record = get().drafts[draftKey];
        return toDraftInputIfReady(record);
      },

      hydrateDraftInput: async ({ draftKey }) => {
        const current = get().drafts[draftKey];
        if (!current) {
          return undefined;
        }
        if (current.lifecycle !== "active") {
          return undefined;
        }
        const ready = toDraftInputIfReady(current);
        if (ready) {
          return ready;
        }

        const migratedDraft = await migrateDraftInput(
          { rawInput: current.input },
          { migrateLegacyImages },
        );

        set((state) => {
          const existing = state.drafts[draftKey];
          if (!existing || existing.version !== current.version) {
            return state;
          }
          return {
            drafts: {
              ...state.drafts,
              [draftKey]: createDraftRecord({
                draft: migratedDraft,
                lifecycle: existing.lifecycle,
                previousVersion: existing.version,
              }),
            },
          };
        });

        scheduleAttachmentGc();
        return migratedDraft;
      },

      saveDraftInput: ({ draftKey, draft }) => {
        set((state) => {
          const existing = state.drafts[draftKey];
          return {
            drafts: {
              ...state.drafts,
              [draftKey]: createDraftRecord({
                draft,
                lifecycle: "active",
                previousVersion: existing?.version,
              }),
            },
          };
        });
        scheduleAttachmentGc();
      },

      restoreDraftInputIfEmpty: ({ draftKey, draft }) => {
        get().flushDraftText(draftKey);
        const store = get();
        const record = store.drafts[draftKey];
        if (record?.lifecycle === "active") {
          const current = toDraftInputIfReady(record);
          if (!current || hasDraftContent(current)) return false;
        }
        if (!hasDraftContent(draft)) return false;
        store.saveDraftInput({ draftKey, draft });
        return true;
      },

      updateDraftInput: ({ draftKey, update }) => {
        get().flushDraftText(draftKey);
        const next = update(get().getDraftInput(draftKey) ?? { text: "", attachments: [] });
        if (hasDraftContent(next)) get().saveDraftInput({ draftKey, draft: next });
        else get().clearDraftInput({ draftKey, lifecycle: "abandoned" });
      },

      stageDraftText: ({ draftKey, text }) => {
        let publication = stagedDraftText.get(draftKey);
        if (!publication) {
          publication = new AfterPaintPublication((stagedText) => {
            stagedDraftText.delete(draftKey);
            get().editDraftText({ draftKey, text: stagedText });
          });
          stagedDraftText.set(draftKey, publication);
        }
        publication.stage(text);
      },

      flushDraftText: (draftKey) => stagedDraftText.get(draftKey)?.flush(),

      editDraftText: ({ draftKey, text }) => {
        cancelStagedDraftText(draftKey);
        set((state) => {
          const previous = state.drafts[draftKey];
          const next = editDraftRecordText(previous, text, Date.now());
          return next === previous ? state : { drafts: { ...state.drafts, [draftKey]: next } };
        });
      },

      replaceDraftText: ({ draftKey, text }) => {
        get().editDraftText({ draftKey, text });
        set((state) => ({
          textReplacementRequestByDraftKey: {
            ...state.textReplacementRequestByDraftKey,
            [draftKey]: (state.textReplacementRequestByDraftKey[draftKey] ?? 0) + 1,
          },
        }));
      },

      updateDraftText: ({ draftKey, update }) => {
        get().flushDraftText(draftKey);
        get().replaceDraftText({
          draftKey,
          text: update(activeDraftText(get().drafts[draftKey])),
        });
      },

      markDraftLifecycle: ({ draftKey, lifecycle }) => {
        set((state) => {
          const existing = state.drafts[draftKey];
          if (!existing || existing.lifecycle === lifecycle) {
            return state;
          }
          return {
            drafts: {
              ...state.drafts,
              [draftKey]: {
                ...existing,
                lifecycle,
                updatedAt: Date.now(),
                version: existing.version + 1,
              },
            },
          };
        });
        scheduleAttachmentGc();
      },

      clearDraftInput: ({ draftKey, lifecycle }) => {
        cancelStagedDraftText(draftKey);
        set((state) => {
          const existing = state.drafts[draftKey];
          if (!existing) {
            return state;
          }
          const cleared = applyClearDraftRecord({
            record: existing,
            lifecycle,
            nowMs: Date.now(),
          });
          if (cleared) {
            return {
              drafts: {
                ...state.drafts,
                [draftKey]: cleared,
              },
            };
          }
          const nextDrafts = { ...state.drafts };
          delete nextDrafts[draftKey];
          return { drafts: nextDrafts };
        });

        scheduleAttachmentGc();
      },

      discardOrphanedWorkspaceDrafts: (openDraftKeys) => {
        const { drafts } = get();
        const nowMs = Date.now();
        let changed = false;
        const nextDrafts: Record<string, DraftRecord> = { ...drafts };
        for (const [key, record] of Object.entries(drafts)) {
          if (
            record.lifecycle !== "active" ||
            !isWorkspaceTabDraftKey(key) ||
            openDraftKeys.has(key)
          ) {
            continue;
          }
          const tombstone = applyClearDraftRecord({
            record,
            lifecycle: "abandoned",
            nowMs,
          });
          if (tombstone) {
            nextDrafts[key] = tombstone;
            changed = true;
          }
        }
        if (!changed) return false;
        set({ drafts: nextDrafts });
        scheduleAttachmentGc();
        return true;
      },

      patchDraftMetadata: ({ draftKey, patch }) => {
        set((state) => {
          const next = applyMetadataPatch(state.metadataByDraftKey[draftKey] ?? {}, patch);
          if (equal(state.metadataByDraftKey[draftKey] ?? {}, next)) return state;
          const { [draftKey]: _previous, ...others } = state.metadataByDraftKey;
          return {
            metadataVersionByDraftKey: {
              ...state.metadataVersionByDraftKey,
              [draftKey]: Math.max(
                Date.now(),
                (state.metadataVersionByDraftKey[draftKey] ?? 0) + 1,
              ),
            },
            metadataByDraftKey:
              Object.keys(next).length > 0 ? { ...others, [draftKey]: next } : others,
          };
        });
      },

      clearDraftMetadata: ({ draftKey }) => {
        set((state) => {
          if (!(draftKey in state.metadataByDraftKey)) return state;
          const { [draftKey]: _removed, ...others } = state.metadataByDraftKey;
          return {
            metadataByDraftKey: others,
            metadataVersionByDraftKey: {
              ...state.metadataVersionByDraftKey,
              [draftKey]: Math.max(
                Date.now(),
                (state.metadataVersionByDraftKey[draftKey] ?? 0) + 1,
              ),
            },
          };
        });
      },

      attachWorkspaceFile: async ({ draftKey, attachment }) => {
        await get().hydrateDraftInput({ draftKey });
        set((state) => {
          const existing = state.drafts[draftKey];
          const draft = toDraftInputIfReady(existing) ?? { text: "", attachments: [] };
          return {
            drafts: {
              ...state.drafts,
              [draftKey]: createDraftRecord({
                draft: {
                  ...draft,
                  attachments: appendWorkspaceFileAttachment(draft.attachments, attachment),
                },
                lifecycle: "active",
                previousVersion: existing?.version,
              }),
            },
            attachmentFocusRequestByDraftKey: {
              ...state.attachmentFocusRequestByDraftKey,
              [draftKey]: (state.attachmentFocusRequestByDraftKey[draftKey] ?? 0) + 1,
            },
          };
        });
        scheduleAttachmentGc();
      },

      getCreateModalDraft: () => {
        const record = get().createModalDraft;
        return toDraftInputIfReady(record) ?? null;
      },

      saveCreateModalDraft: (draft) => {
        set((state) => {
          if (!draft) {
            return { createModalDraft: null };
          }
          return {
            createModalDraft: createDraftRecord({
              draft,
              lifecycle: "active",
              previousVersion: state.createModalDraft?.version,
            }),
          };
        });
        scheduleAttachmentGc();
      },

      collectActiveAttachmentIds: () => {
        return Array.from(collectReferencedAttachmentIdsFromState(get()).values());
      },
    }),
    {
      name: DRAFT_STORE_STORAGE_KEY,
      version: DRAFT_STORE_VERSION,
      storage: draftPersistStorage,
      partialize: persistedDraftState,
      migrate: (state) =>
        migratePersistedState(state, {
          migrateLegacyImages,
          nowMs: Date.now(),
        }),
      onRehydrateStorage: () => {
        return (_state, error) => {
          hydrationError = error;
          finishInitialHydration();
          void migrateAllLegacyDrafts().finally(() => {
            scheduleAttachmentGc();
          });
        };
      },
    },
  ),
);

function parsePersistedDraftEnvelope(rawValue: string | null): DraftStoreState | null {
  if (!rawValue) {
    return null;
  }
  let parsedEnvelope: unknown;
  try {
    parsedEnvelope = JSON.parse(rawValue);
  } catch {
    return null;
  }
  if (
    typeof parsedEnvelope !== "object" ||
    parsedEnvelope === null ||
    !("version" in parsedEnvelope) ||
    parsedEnvelope.version !== DRAFT_STORE_VERSION ||
    !("state" in parsedEnvelope)
  ) {
    return null;
  }
  const parsedState = DraftStoreStateSchema.safeParse(parsedEnvelope.state);
  return parsedState.success ? parsedState.data : null;
}

/**
 * Merges a serialized `paseo-drafts` payload written by another window/tab into
 * this window's draft store so drafts and their active attachment references stay
 * intact even if the originating window closes.
 */
export function applyPersistedDraftStorageUpdate(rawValue: string | null): boolean {
  const incoming = parsePersistedDraftEnvelope(rawValue);
  if (!incoming) {
    return false;
  }

  // Flush any locally staged keystrokes for keys present in the incoming update so
  // recent typing is compared at its current timestamp instead of being overwritten.
  for (const draftKey of Object.keys(incoming.drafts)) {
    if (stagedDraftText.has(draftKey)) {
      useDraftStore.getState().flushDraftText(draftKey);
    }
  }

  const state = useDraftStore.getState();
  const current: DraftStoreState = {
    drafts: state.drafts,
    createModalDraft: state.createModalDraft,
    metadataByDraftKey: state.metadataByDraftKey,
    metadataVersionByDraftKey: state.metadataVersionByDraftKey,
    creationIdByDraftKey: state.creationIdByDraftKey,
    creationVersionByDraftKey: state.creationVersionByDraftKey,
  };
  const merged = mergeDraftStoreStates(current, incoming);
  if (merged === current) {
    return false;
  }

  let nextTextReplacementRequests = state.textReplacementRequestByDraftKey;
  let textReplacementChanged = false;
  for (const [draftKey, nextRecord] of Object.entries(merged.drafts)) {
    const previousRecord = current.drafts[draftKey];
    if (previousRecord === nextRecord) {
      continue;
    }
    const previousText = activeDraftText(previousRecord);
    const nextText = activeDraftText(nextRecord);
    if (previousText !== nextText) {
      cancelStagedDraftText(draftKey);
      if (!textReplacementChanged) {
        nextTextReplacementRequests = { ...state.textReplacementRequestByDraftKey };
        textReplacementChanged = true;
      }
      nextTextReplacementRequests[draftKey] = (nextTextReplacementRequests[draftKey] ?? 0) + 1;
    }
  }

  useDraftStore.setState({
    drafts: merged.drafts,
    createModalDraft: merged.createModalDraft,
    metadataByDraftKey: merged.metadataByDraftKey ?? state.metadataByDraftKey,
    metadataVersionByDraftKey: merged.metadataVersionByDraftKey ?? state.metadataVersionByDraftKey,
    creationIdByDraftKey: merged.creationIdByDraftKey ?? state.creationIdByDraftKey,
    creationVersionByDraftKey: merged.creationVersionByDraftKey ?? state.creationVersionByDraftKey,
    ...(textReplacementChanged
      ? { textReplacementRequestByDraftKey: nextTextReplacementRequests }
      : {}),
  });
  scheduleAttachmentGc();
  return true;
}

if (isWeb && typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event) => {
    if (event.key !== DRAFT_STORE_STORAGE_KEY) {
      return;
    }
    applyPersistedDraftStorageUpdate(event.newValue);
  });
  window.addEventListener("pagehide", () => {
    void flushDraftPersistStorage();
  });
}
