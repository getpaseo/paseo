import AsyncStorage from "@react-native-async-storage/async-storage";
import { persist, type StateStorage } from "zustand/middleware";
import { z } from "zod";
import { WorkspaceContextSchema } from "./context-storage";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import { createDraftPersistStorage } from "@/stores/draft-store/persistence";
import { useMemo } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/shallow";
import type { WorkspaceComposerAttachment } from "./types";

const EMPTY_WORKSPACE_ATTACHMENTS: readonly WorkspaceComposerAttachment[] = [];

export interface WorkspaceAttachmentScopeInput {
  kind?: "workspace";
  serverId: string;
  workspaceId?: string | null;
  cwd: string;
}

export interface DraftWorkspaceAttachmentScopeInput {
  kind: "draft";
  draftId: string;
}

export type WorkspaceAttachmentScope =
  | WorkspaceAttachmentScopeInput
  | DraftWorkspaceAttachmentScopeInput;

interface WorkspaceAttachmentsStoreState {
  attachmentsByScope: Record<string, readonly WorkspaceComposerAttachment[]>;
}

interface WorkspaceAttachmentsStoreActions {
  setWorkspaceAttachments: (input: {
    scopeKey: string;
    attachments: readonly WorkspaceComposerAttachment[];
  }) => void;
  addWorkspaceAttachment: (input: {
    scopeKey: string;
    attachment: WorkspaceComposerAttachment;
  }) => void;
  clearWorkspaceAttachments: (input: { scopeKey: string }) => void;
}

type WorkspaceAttachmentsStore = WorkspaceAttachmentsStoreState & WorkspaceAttachmentsStoreActions;

function encodeScopePart(value: string): string {
  return encodeURIComponent(value.trim());
}

function normalizeCwd(cwd: string): string {
  const trimmed = cwd.trim();
  if (trimmed === "/") {
    return trimmed;
  }
  return trimmed.replace(/\/+$/, "");
}

export function buildWorkspaceAttachmentScopeKey(input: WorkspaceAttachmentScopeInput): string {
  const workspaceId = input.workspaceId?.trim();
  // workspaceId is opaque; do not parse this key back into a path.
  const workspacePart = workspaceId
    ? `workspace=${encodeScopePart(workspaceId)}`
    : `cwd=${encodeScopePart(normalizeCwd(input.cwd))}`;

  return ["workspace-attachments", `server=${encodeScopePart(input.serverId)}`, workspacePart].join(
    ":",
  );
}

export function buildDraftWorkspaceAttachmentScopeKey(draftId: string): string {
  return ["workspace-attachments", `draft=${encodeScopePart(draftId)}`].join(":");
}

function areWorkspaceAttachmentsEqual(
  left: readonly WorkspaceComposerAttachment[],
  right: readonly WorkspaceComposerAttachment[],
): boolean {
  if (left === right) {
    return true;
  }
  if (left.length !== right.length) {
    return false;
  }
  return left.every((attachment, index) => attachment === right[index]);
}

function getContextAttachmentKey(attachment: WorkspaceComposerAttachment): string | null {
  if (
    attachment.kind !== "chat_history" &&
    attachment.kind !== "forge.change_request_comment" &&
    attachment.kind !== "forge.change_request_review" &&
    attachment.kind !== "forge.change_request_check" &&
    attachment.kind !== "github.pull_request_comment" &&
    attachment.kind !== "github.pull_request_review" &&
    attachment.kind !== "github.pull_request_check"
  ) {
    return null;
  }
  return JSON.stringify({
    kind: attachment.kind,
    id: attachment.id,
  });
}

export function appendWorkspaceAttachment(
  current: readonly WorkspaceComposerAttachment[],
  attachment: WorkspaceComposerAttachment,
): WorkspaceComposerAttachment[] {
  const contextKey = getContextAttachmentKey(attachment);
  if (contextKey === null) {
    return [...current, attachment];
  }

  const next = current.filter(
    (currentAttachment) => getContextAttachmentKey(currentAttachment) !== contextKey,
  );
  return [...next, attachment];
}

const CONTEXT_STORAGE_KEY = "draft-workspace-context";
const ContextStateSchema: z.ZodType<WorkspaceAttachmentsStoreState> = z.object({
  attachmentsByScope: z.record(z.string(), z.array(WorkspaceContextSchema)),
});
function persistedContext(state: WorkspaceAttachmentsStoreState): WorkspaceAttachmentsStoreState {
  return {
    attachmentsByScope: Object.fromEntries(
      Object.entries(state.attachmentsByScope).filter(([key]) =>
        key.startsWith("workspace-attachments:draft="),
      ),
    ),
  };
}
export function createWorkspaceAttachmentsStore(storage: StateStorage = AsyncStorage) {
  const checkpointStorage = createDraftPersistStorage(
    createValidatedPersistStorage(storage, ContextStateSchema),
  );
  const touched = new Set<string>();
  let hydration: Promise<void> | undefined;
  let hydrationError: unknown;
  let hydrated = false;
  const store = create<WorkspaceAttachmentsStore>()(
    persist<WorkspaceAttachmentsStore, [], [], WorkspaceAttachmentsStoreState>(
      (set) => ({
        attachmentsByScope: {},
        setWorkspaceAttachments: ({ scopeKey, attachments }) => {
          touched.add(scopeKey);
          set((state) => {
            const current = state.attachmentsByScope[scopeKey] ?? EMPTY_WORKSPACE_ATTACHMENTS;
            if (areWorkspaceAttachmentsEqual(current, attachments)) {
              return state;
            }
            if (attachments.length === 0) {
              if (!state.attachmentsByScope[scopeKey]) {
                return state;
              }
              const next = { ...state.attachmentsByScope };
              delete next[scopeKey];
              return { attachmentsByScope: next };
            }
            return {
              attachmentsByScope: {
                ...state.attachmentsByScope,
                [scopeKey]: attachments,
              },
            };
          });
        },
        addWorkspaceAttachment: ({ scopeKey, attachment }) => {
          touched.add(scopeKey);
          set((state) => {
            const current = state.attachmentsByScope[scopeKey] ?? EMPTY_WORKSPACE_ATTACHMENTS;
            const attachments = appendWorkspaceAttachment(current, attachment);
            if (areWorkspaceAttachmentsEqual(current, attachments)) {
              return state;
            }
            return {
              attachmentsByScope: {
                ...state.attachmentsByScope,
                [scopeKey]: attachments,
              },
            };
          });
        },
        clearWorkspaceAttachments: ({ scopeKey }) => {
          touched.add(scopeKey);
          set((state) => {
            if (!state.attachmentsByScope[scopeKey]) {
              return state;
            }
            const next = { ...state.attachmentsByScope };
            delete next[scopeKey];
            return { attachmentsByScope: next };
          });
        },
      }),
      {
        name: CONTEXT_STORAGE_KEY,
        version: 1,
        storage: {
          ...checkpointStorage,
          setItem: (name, value) => {
            if (hydrated) return checkpointStorage.setItem(name, value);
          },
        },
        partialize: persistedContext,
        skipHydration: true,
        merge: (saved, current) => {
          const parsed = ContextStateSchema.safeParse(saved);
          const restored = parsed.success ? { ...parsed.data.attachmentsByScope } : {};
          for (const key of touched) delete restored[key];
          return { ...current, attachmentsByScope: { ...restored, ...current.attachmentsByScope } };
        },
        onRehydrateStorage: () => (_state, error) => {
          hydrationError = error;
          hydrated = error === undefined;
        },
      },
    ),
  );
  const hydrate = async () => {
    if (!store.persist.hasHydrated()) {
      hydration ??= Promise.resolve(store.persist.rehydrate()).finally(() => {
        hydration = undefined;
      });
      await hydration;
      if (hydrationError !== undefined) throw hydrationError;
    }
  };
  return Object.assign(store, {
    hydrate,
    checkpointDraftContext: async (input: {
      draftId: string;
      attachments: readonly WorkspaceComposerAttachment[];
    }) => {
      await hydrate();
      store.getState().setWorkspaceAttachments({
        scopeKey: buildDraftWorkspaceAttachmentScopeKey(input.draftId),
        attachments: input.attachments,
      });
      await checkpointStorage.checkpoint(CONTEXT_STORAGE_KEY, {
        state: persistedContext(store.getState()),
        version: 1,
      });
    },
    checkpoint: async () => {
      await hydrate();
      await checkpointStorage.checkpoint(CONTEXT_STORAGE_KEY, {
        state: persistedContext(store.getState()),
        version: 1,
      });
    },
  });
}
export const useWorkspaceAttachmentsStore = createWorkspaceAttachmentsStore();

export function useWorkspaceAttachmentScopeKey(input: WorkspaceAttachmentScope): string {
  const isDraftScope = input.kind === "draft";
  const draftId = isDraftScope ? input.draftId : "";
  const serverId = isDraftScope ? "" : input.serverId;
  const workspaceId = isDraftScope ? undefined : input.workspaceId;
  const cwd = isDraftScope ? "" : input.cwd;
  return useMemo(() => {
    if (isDraftScope) {
      return buildDraftWorkspaceAttachmentScopeKey(draftId);
    }
    return buildWorkspaceAttachmentScopeKey({ serverId, workspaceId, cwd });
  }, [cwd, draftId, isDraftScope, serverId, workspaceId]);
}

export function useDraftWorkspaceAttachmentScopeKey(draftId: string | null | undefined): string {
  const normalizedDraftId = useMemo(() => draftId?.trim() ?? "", [draftId]);
  return useMemo(
    () => (normalizedDraftId ? buildDraftWorkspaceAttachmentScopeKey(normalizedDraftId) : ""),
    [normalizedDraftId],
  );
}

export function useWorkspaceAttachments(scopeKey: string): readonly WorkspaceComposerAttachment[] {
  return useWorkspaceAttachmentsStore(
    (state) => state.attachmentsByScope[scopeKey] ?? EMPTY_WORKSPACE_ATTACHMENTS,
  );
}

export function collectWorkspaceAttachmentsForScopes(input: {
  attachmentsByScope: Record<string, readonly WorkspaceComposerAttachment[]>;
  scopeKeys: readonly string[];
}): readonly WorkspaceComposerAttachment[] {
  const attachments: WorkspaceComposerAttachment[] = [];
  const seen = new Set<string>();
  for (const scopeKey of input.scopeKeys) {
    const normalizedScopeKey = scopeKey.trim();
    if (!normalizedScopeKey) {
      continue;
    }
    // A restored draft and a publisher can independently reconstruct the same context.
    for (const attachment of input.attachmentsByScope[normalizedScopeKey] ??
      EMPTY_WORKSPACE_ATTACHMENTS) {
      const key = JSON.stringify(attachment, (_key, value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
          : value,
      );
      if (seen.has(key)) continue;
      seen.add(key);
      attachments.push(attachment);
    }
  }
  return attachments;
}

export function useWorkspaceAttachmentsForScopes(
  scopeKeys: readonly string[] | undefined,
): readonly WorkspaceComposerAttachment[] {
  const normalizedScopeKeys = useMemo(
    () => (scopeKeys ?? []).map((scopeKey) => scopeKey.trim()).filter(Boolean),
    [scopeKeys],
  );
  const attachmentsByScope = useWorkspaceAttachmentsStore(
    useShallow((state) => state.attachmentsByScope),
  );
  return useMemo(
    () =>
      collectWorkspaceAttachmentsForScopes({
        attachmentsByScope,
        scopeKeys: normalizedScopeKeys,
      }),
    [attachmentsByScope, normalizedScopeKeys],
  );
}

export function resetWorkspaceAttachmentsStore(): void {
  useWorkspaceAttachmentsStore.setState({ attachmentsByScope: {} });
}
