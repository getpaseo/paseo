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
  appendToDraftInput,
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

export interface DraftSendHold {
  isCurrent: () => boolean;
  restore: (restoreComposer: () => void) => void;
  release: () => void;
}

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
  /**
   * Runs a synchronous composer clear while keeping the pre-send active draft persisted on disk
   * until a later edit, cross-tab update, `clearDraftInput("sent")`, restore, or release.
   */
  holdDraftForSend: (input: { draftKey: string; clear: () => void }) => DraftSendHold;
  discardOrphanedWorkspaceDrafts: (openDraftKeys: ReadonlySet<string>) => boolean;
  /** Plugin metadata the draft will create its agent with; see `composer/draft/metadata`. */
  patchDraftMetadata: (input: { draftKey: string; patch: Record<string, JsonValue> }) => void;
  clearDraftMetadata: (input: { draftKey: string }) => void;
  attachWorkspaceFile: (input: {
    draftKey: string;
    attachment: WorkspaceFileComposerAttachment;
  }) => Promise<void>;
  /** Adds text and attachments from outside the composer, after what the draft already holds. */
  appendDraftInput: (input: { draftKey: string; addition: DraftInput }) => Promise<void>;
  getCreateModalDraft: () => DraftInput | null;
  saveCreateModalDraft: (draft: DraftInput | null) => void;
  collectActiveAttachmentIds: () => string[];
}

interface DraftStoreRuntimeState {
  attachmentFocusRequestByDraftKey: Record<string, number>;
  /** Counts `replaceDraftText`, so a mounted input knows to show text it did not type. */
  textReplacementRequestByDraftKey: Record<string, number>;
  /**
   * Kept beside the prompt so a composer that remounts finds it. Not persisted, and not cleared
   * with an emptied prompt: a plugin's choice outlives the text until the draft is sent.
   */
  metadataByDraftKey: Record<string, Record<string, JsonValue>>;
}

type DraftStore = DraftStoreState & DraftStoreRuntimeState & DraftStoreActions;

export function hasUnsavedDraft(state: DraftStoreState, draftKey: string): boolean {
  const record = state.drafts[draftKey];
  return record?.lifecycle === "active" && hasDraftContent(record.input);
}

const stagedDraftText = new Map<string, AfterPaintPublication<string>>();

interface InFlightDraftHold {
  token: number;
  record: DraftRecord;
  phase: "clearing" | "pending";
  submittedRecord: DraftRecord | undefined;
}

let nextInFlightDraftToken = 1;
const inFlightDrafts = new Map<string, InFlightDraftHold>();

function isInFlightHoldCurrent(
  draftKey: string,
  entry: InFlightDraftHold,
  drafts: Record<string, DraftRecord>,
): boolean {
  if (entry.phase === "clearing") {
    return true;
  }
  return drafts[draftKey] === entry.submittedRecord;
}

function reconcileAndApplyInFlightDrafts(
  drafts: Record<string, DraftRecord>,
): Record<string, DraftRecord> {
  if (inFlightDrafts.size === 0) {
    return drafts;
  }
  let nextDrafts: Record<string, DraftRecord> | null = null;
  for (const [draftKey, entry] of inFlightDrafts) {
    if (!isInFlightHoldCurrent(draftKey, entry, drafts)) {
      inFlightDrafts.delete(draftKey);
      continue;
    }
    nextDrafts ??= { ...drafts };
    nextDrafts[draftKey] = entry.record;
  }
  return nextDrafts ?? drafts;
}

function cancelStagedDraftText(draftKey: string): void {
  stagedDraftText.get(draftKey)?.cancel();
  stagedDraftText.delete(draftKey);
}

const DRAFT_STORE_STORAGE_KEY = "paseo-drafts";

let gcScheduled = false;
const draftPersistStorage = createDraftPersistStorage(
  createValidatedPersistStorage(AsyncStorage, PersistedDraftStoreSchema),
);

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
  const nowMs = Date.now();

  useDraftStore.setState((state) => {
    const prunedDrafts = pruneFinalizedDraftRecords({
      drafts: state.drafts,
      nowMs,
      preservedKeys: inFlightDrafts.size > 0 ? new Set(inFlightDrafts.keys()) : undefined,
    });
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
        const hadInFlightHold = inFlightDrafts.has(draftKey);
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

        if (hadInFlightHold && lifecycle === "sent") {
          void flushDraftPersistStorage();
        }
        scheduleAttachmentGc();
      },

      holdDraftForSend: ({ draftKey, clear }) => {
        get().flushDraftText(draftKey);
        const record = get().drafts[draftKey];
        if (!record || record.lifecycle !== "active" || !hasDraftContent(record.input)) {
          clear();
          get().flushDraftText(draftKey);
          const submittedRecord = get().drafts[draftKey];
          return {
            isCurrent: () => {
              get().flushDraftText(draftKey);
              return get().drafts[draftKey] === submittedRecord;
            },
            restore: (restoreComposer) => {
              restoreComposer();
            },
            release: () => {},
          };
        }

        const token = nextInFlightDraftToken++;
        const entry: InFlightDraftHold = {
          token,
          record,
          phase: "clearing",
          submittedRecord: undefined,
        };
        inFlightDrafts.set(draftKey, entry);

        try {
          clear();
          get().flushDraftText(draftKey);
        } catch (error) {
          if (inFlightDrafts.get(draftKey)?.token === token) {
            inFlightDrafts.delete(draftKey);
          }
          throw error;
        }

        entry.phase = "pending";
        entry.submittedRecord = get().drafts[draftKey];
        // Flush the pre-send checkpoint immediately so newly added images survive eviction
        // even when Send is tapped inside the 200ms throttle window.
        void flushDraftPersistStorage();

        return {
          isCurrent: () => {
            get().flushDraftText(draftKey);
            return (
              inFlightDrafts.get(draftKey)?.token === token &&
              isInFlightHoldCurrent(draftKey, entry, get().drafts)
            );
          },
          restore: (restoreComposer) => {
            if (inFlightDrafts.get(draftKey)?.token !== token) {
              restoreComposer();
              return;
            }
            // Keep the complete pre-send draft persisted across both text and attachment restores
            // so a crash between the two writes can never leave a text-only recovery draft.
            entry.phase = "clearing";
            try {
              restoreComposer();
            } finally {
              if (inFlightDrafts.get(draftKey)?.token === token) {
                inFlightDrafts.delete(draftKey);
              }
            }
          },
          release: () => {
            if (inFlightDrafts.get(draftKey)?.token === token) {
              inFlightDrafts.delete(draftKey);
            }
          },
        };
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
          const { [draftKey]: _previous, ...others } = state.metadataByDraftKey;
          return {
            metadataByDraftKey:
              Object.keys(next).length > 0 ? { ...others, [draftKey]: next } : others,
          };
        });
      },

      clearDraftMetadata: ({ draftKey }) => {
        set((state) => {
          if (!(draftKey in state.metadataByDraftKey)) return state;
          const { [draftKey]: _removed, ...others } = state.metadataByDraftKey;
          return { metadataByDraftKey: others };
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

      appendDraftInput: async ({ draftKey, addition }) => {
        await get().hydrateDraftInput({ draftKey });
        get().flushDraftText(draftKey);
        set((state) => {
          const existing = state.drafts[draftKey];
          const draft = toDraftInputIfReady(existing) ?? { text: "", attachments: [] };
          return {
            drafts: {
              ...state.drafts,
              [draftKey]: createDraftRecord({
                draft: appendToDraftInput(draft, addition),
                lifecycle: "active",
                previousVersion: existing?.version,
              }),
            },
            ...(addition.attachments.length > 0
              ? {
                  attachmentFocusRequestByDraftKey: {
                    ...state.attachmentFocusRequestByDraftKey,
                    [draftKey]: (state.attachmentFocusRequestByDraftKey[draftKey] ?? 0) + 1,
                  },
                }
              : {}),
            ...(addition.text.length > 0
              ? {
                  textReplacementRequestByDraftKey: {
                    ...state.textReplacementRequestByDraftKey,
                    [draftKey]: (state.textReplacementRequestByDraftKey[draftKey] ?? 0) + 1,
                  },
                }
              : {}),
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
      partialize: ({ drafts, createModalDraft }) => ({
        drafts: reconcileAndApplyInFlightDrafts(drafts),
        createModalDraft,
      }),
      migrate: (state) =>
        migratePersistedState(state, {
          migrateLegacyImages,
          nowMs: Date.now(),
        }),
      onRehydrateStorage: () => {
        return () => {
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
