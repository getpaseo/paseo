import AsyncStorage from "@react-native-async-storage/async-storage";
import { persist, type StateStorage } from "zustand/middleware";
import { z } from "zod";
import { WorkspaceContextSchema } from "./context-storage";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import { createDraftPersistStorage } from "@/stores/draft-store/persistence";
import { withDraftPersistenceLock } from "@/composer/draft/creation-admission-lock";
import { withLocalCreationAdmissionLock } from "@/composer/draft/creation-admission-lock.local";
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
  reviewRecoveryByDraftScope?: Record<
    string,
    { workspaceScopeKey: string; reviewDraftKeys: string[]; editable: boolean }
  >;
}

interface WorkspaceAttachmentsStoreActions {
  allowDraftReviewEdits: (input: { draftId: string; workspaceScopeKey: string }) => void;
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
  reviewRecoveryByDraftScope: z
    .record(
      z.string(),
      z.object({
        workspaceScopeKey: z.string(),
        reviewDraftKeys: z.array(z.string()),
        editable: z.boolean(),
      }),
    )
    .optional(),
});
function persistedContext(state: WorkspaceAttachmentsStoreState): WorkspaceAttachmentsStoreState {
  return {
    ...(Object.keys(state.reviewRecoveryByDraftScope ?? {}).length
      ? { reviewRecoveryByDraftScope: state.reviewRecoveryByDraftScope }
      : {}),
    attachmentsByScope: Object.fromEntries(
      Object.entries(state.attachmentsByScope).filter(([key]) =>
        key.startsWith("workspace-attachments:draft="),
      ),
    ),
  };
}
export function createWorkspaceAttachmentsStore(
  storage: StateStorage = AsyncStorage,
  withLock = withLocalCreationAdmissionLock,
) {
  const validatedStorage = createValidatedPersistStorage(storage, ContextStateSchema);
  let lastWritten: WorkspaceAttachmentsStoreState = { attachmentsByScope: {} };
  const admittedScopes = new WeakMap<WorkspaceAttachmentsStoreState, string>();
  const checkpointStorage = createDraftPersistStorage<WorkspaceAttachmentsStoreState>({
    getItem: (name) =>
      withLock(CONTEXT_STORAGE_KEY, async () => {
        const saved = await validatedStorage.getItem(name);
        lastWritten = saved?.state ?? { attachmentsByScope: {} };
        return saved;
      }),
    setItem: (name, value) =>
      withLock(CONTEXT_STORAGE_KEY, async () => {
        // Diff against this window's last successful snapshot, not the shared record.
        // Replaying unchanged local scopes would resurrect consumed peer context.
        const keys = new Set([
          ...Object.keys(lastWritten.attachmentsByScope),
          ...Object.keys(value.state.attachmentsByScope),
          ...Object.keys(lastWritten.reviewRecoveryByDraftScope ?? {}),
          ...Object.keys(value.state.reviewRecoveryByDraftScope ?? {}),
        ]);
        const admittedScope = admittedScopes.get(value.state);
        if (admittedScope) keys.add(admittedScope);
        const saved = await validatedStorage.getItem(name);
        const attachments = { ...saved?.state.attachmentsByScope };
        const recoveries = { ...saved?.state.reviewRecoveryByDraftScope };
        for (const scope of keys) {
          const before = [
            lastWritten.attachmentsByScope[scope],
            lastWritten.reviewRecoveryByDraftScope?.[scope],
          ];
          const after = [
            value.state.attachmentsByScope[scope],
            value.state.reviewRecoveryByDraftScope?.[scope],
          ];
          if (scope !== admittedScope && JSON.stringify(before) === JSON.stringify(after)) continue;
          // Context and its review ownership are one scope update, including deletion.
          const context = value.state.attachmentsByScope[scope];
          const recovery = value.state.reviewRecoveryByDraftScope?.[scope];
          if (context) attachments[scope] = context;
          else delete attachments[scope];
          if (recovery) recoveries[scope] = recovery;
          else delete recoveries[scope];
        }
        await validatedStorage.setItem(name, {
          ...value,
          state: { attachmentsByScope: attachments, reviewRecoveryByDraftScope: recoveries },
        });
        lastWritten = value.state;
      }),
    removeItem: (name) =>
      withLock(CONTEXT_STORAGE_KEY, async () => {
        await validatedStorage.removeItem(name);
        lastWritten = { attachmentsByScope: {} };
      }),
  });
  const touched = new Set<string>();
  const published = new Set<string>();
  let hydration: Promise<void> | undefined;
  let hydrationError: unknown;
  let hydrated = false;
  const store = create<WorkspaceAttachmentsStore>()(
    persist<WorkspaceAttachmentsStore, [], [], WorkspaceAttachmentsStoreState>(
      (set, get) => ({
        attachmentsByScope: {},
        reviewRecoveryByDraftScope: {},
        allowDraftReviewEdits: ({ draftId, workspaceScopeKey }) => {
          const scope = buildDraftWorkspaceAttachmentScopeKey(draftId);
          set((state) => {
            const recovery = state.reviewRecoveryByDraftScope?.[scope];
            if (!recovery || recovery.workspaceScopeKey !== workspaceScopeKey) return state;
            return {
              reviewRecoveryByDraftScope: {
                ...state.reviewRecoveryByDraftScope,
                [scope]: { ...recovery, editable: true },
              },
            };
          });
          if (published.has(workspaceScopeKey))
            get().setWorkspaceAttachments({
              scopeKey: workspaceScopeKey,
              attachments:
                get().attachmentsByScope[workspaceScopeKey] ?? EMPTY_WORKSPACE_ATTACHMENTS,
            });
        },
        setWorkspaceAttachments: ({ scopeKey, attachments }) => {
          touched.add(scopeKey);
          published.add(scopeKey);
          set((state) => {
            let byScope = state.attachmentsByScope;
            let recoveries = state.reviewRecoveryByDraftScope;
            // Editable fallbacks follow the publisher, including an empty snapshot after
            // deletion. Keep that snapshot if the Changes pane subsequently unmounts.
            for (const [draftScope, recovery] of Object.entries(
              state.reviewRecoveryByDraftScope ?? {},
            )) {
              if (!recovery.editable || recovery.workspaceScopeKey !== scopeKey) continue;
              const saved = byScope[draftScope] ?? EMPTY_WORKSPACE_ATTACHMENTS;
              const reviews = attachments.filter((attachment) => attachment.kind === "review");
              const remaining = saved.filter(
                (attachment) =>
                  attachment.kind !== "review" ||
                  !recovery.reviewDraftKeys.includes(attachment.reviewDraftKey),
              );
              const next = [...remaining, ...reviews];
              if (!areWorkspaceAttachmentsEqual(saved, next)) {
                if (byScope === state.attachmentsByScope) byScope = { ...state.attachmentsByScope };
                if (next.length) byScope[draftScope] = next;
                else delete byScope[draftScope];
              }
              const keys = reviews.map((review) => review.reviewDraftKey);
              if (
                keys.length !== recovery.reviewDraftKeys.length ||
                keys.some((key, index) => key !== recovery.reviewDraftKeys[index])
              ) {
                if (!recoveries || recoveries === state.reviewRecoveryByDraftScope)
                  recoveries = { ...state.reviewRecoveryByDraftScope };
                recoveries[draftScope] = { ...recovery, reviewDraftKeys: keys };
              }
            }
            const current = byScope[scopeKey] ?? EMPTY_WORKSPACE_ATTACHMENTS;
            if (!areWorkspaceAttachmentsEqual(current, attachments)) {
              byScope = { ...byScope };
              if (attachments.length) byScope[scopeKey] = attachments;
              else delete byScope[scopeKey];
            }
            return byScope === state.attachmentsByScope &&
              recoveries === state.reviewRecoveryByDraftScope
              ? state
              : { attachmentsByScope: byScope, reviewRecoveryByDraftScope: recoveries };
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
          published.delete(scopeKey);
          set((state) => {
            if (
              !state.attachmentsByScope[scopeKey] &&
              !state.reviewRecoveryByDraftScope?.[scopeKey]
            )
              return state;
            const next = { ...state.attachmentsByScope };
            delete next[scopeKey];
            const editable = { ...state.reviewRecoveryByDraftScope };
            delete editable[scopeKey];
            return { attachmentsByScope: next, reviewRecoveryByDraftScope: editable };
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
          const editable = parsed.success ? { ...parsed.data.reviewRecoveryByDraftScope } : {};
          for (const key of touched) {
            delete restored[key];
            delete editable[key];
          }
          return {
            ...current,
            attachmentsByScope: { ...restored, ...current.attachmentsByScope },
            reviewRecoveryByDraftScope: { ...editable, ...current.reviewRecoveryByDraftScope },
          };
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
      for (const scopeKey of published) {
        if (
          Object.values(store.getState().reviewRecoveryByDraftScope ?? {}).some(
            (recovery) => recovery.editable && recovery.workspaceScopeKey === scopeKey,
          )
        )
          store.getState().setWorkspaceAttachments({
            scopeKey,
            attachments:
              store.getState().attachmentsByScope[scopeKey] ?? EMPTY_WORKSPACE_ATTACHMENTS,
          });
      }
    }
  };
  function checkpointHydratedScope(scopeKey?: string) {
    const snapshot = persistedContext(store.getState());
    if (scopeKey) admittedScopes.set(snapshot, scopeKey);
    return checkpointStorage.checkpoint(CONTEXT_STORAGE_KEY, { state: snapshot, version: 1 });
  }
  return Object.assign(store, {
    hydrate,
    reset: () => {
      published.clear();
      store.setState({ attachmentsByScope: {}, reviewRecoveryByDraftScope: {} });
    },
    checkpointDraftContext: async (input: {
      draftId: string;
      attachments: readonly WorkspaceComposerAttachment[];
      workspaceScopeKey?: string;
    }) => {
      await hydrate();
      const scope = buildDraftWorkspaceAttachmentScopeKey(input.draftId);
      const recovery = { ...store.getState().reviewRecoveryByDraftScope };
      const previous = recovery[scope];
      const source = input.workspaceScopeKey;
      const sourceKeys = new Set(
        (source ? (store.getState().attachmentsByScope[source] ?? []) : [])
          .filter((attachment) => attachment.kind === "review")
          .map((attachment) => attachment.reviewDraftKey),
      );
      if (previous && previous.workspaceScopeKey === source)
        for (const key of previous.reviewDraftKeys) sourceKeys.add(key);
      const keys = input.attachments.flatMap((attachment) =>
        attachment.kind === "review" && sourceKeys.has(attachment.reviewDraftKey)
          ? [attachment.reviewDraftKey]
          : [],
      );
      if (source && keys.length)
        recovery[scope] = { workspaceScopeKey: source, reviewDraftKeys: keys, editable: false };
      else delete recovery[scope];
      store.setState({ reviewRecoveryByDraftScope: recovery });
      store.getState().setWorkspaceAttachments({
        scopeKey: buildDraftWorkspaceAttachmentScopeKey(input.draftId),
        attachments: input.attachments,
      });
      // Admission deliberately owns this scope even when its context is unchanged.
      await checkpointHydratedScope(scope);
    },
    checkpoint: async (input?: { scopeKey: string }) => {
      await hydrate();
      await checkpointHydratedScope(input?.scopeKey);
    },
  });
}
export const useWorkspaceAttachmentsStore = createWorkspaceAttachmentsStore(
  AsyncStorage,
  withDraftPersistenceLock,
);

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
  useWorkspaceAttachmentsStore.reset();
}
