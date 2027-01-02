import { useMemo } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { QueryClient, useQueryClient } from "@tanstack/react-query";
import { useLocalQuery } from "@/data/query";
import { z } from "zod";
import {
  readValidatedJson,
  readValidatedString,
  type ValidatedStorage,
} from "@/storage/validated-storage";

type EditorTargetId = string;

const PREFERRED_EDITOR_STORAGE_KEY = "@paseo:preferred-editor";
const PREFERRED_EDITORS_STORAGE_KEY = "@paseo:preferred-editors";

const preferredEditorIdSchema = z.string().trim().min(1);
const preferredEditorIdsSchema = z.array(preferredEditorIdSchema);

interface EditorPreferenceStorage extends ValidatedStorage {
  setItem(key: string, value: string): Promise<void>;
}

interface ProjectEditorScope {
  serverId: string;
  projectId: string | null;
  workspacePath?: string;
}

function uniqueEditorIds(ids: readonly EditorTargetId[]): EditorTargetId[] {
  const seen = new Set<EditorTargetId>();
  const unique: EditorTargetId[] = [];
  for (const rawId of ids) {
    const id = rawId.trim();
    if (id.length === 0 || seen.has(id)) {
      continue;
    }
    seen.add(id);
    unique.push(id);
  }
  return unique;
}

function buildScopeKeys(scope: ProjectEditorScope) {
  if (scope.projectId !== null) {
    const scopeSuffix = JSON.stringify([scope.serverId, scope.projectId]);
    return {
      queryKey: ["preferred-editors", scope.serverId, scope.projectId] as const,
      multiStorageKey: `${PREFERRED_EDITORS_STORAGE_KEY}:${scopeSuffix}`,
      legacyProjectStorageKey: `${PREFERRED_EDITOR_STORAGE_KEY}:${scopeSuffix}`,
    };
  }
  const normalizedWorkspacePath = scope.workspacePath?.trim();
  if (normalizedWorkspacePath) {
    const scopeSuffix = JSON.stringify([scope.serverId, null, normalizedWorkspacePath]);
    return {
      queryKey: ["preferred-editors", scope.serverId, null, normalizedWorkspacePath] as const,
      multiStorageKey: `${PREFERRED_EDITORS_STORAGE_KEY}:${scopeSuffix}`,
      legacyProjectStorageKey: null,
    };
  }
  return null;
}

export function createPreferredEditorPreference({
  scope,
  queryClient,
  storage,
}: {
  scope: ProjectEditorScope;
  queryClient: QueryClient;
  storage: EditorPreferenceStorage;
}) {
  const keys = buildScopeKeys(scope);
  const queryKey = keys?.queryKey ?? (["preferred-editors", scope.serverId, null] as const);
  let writeChain: Promise<void> = Promise.resolve();
  let latestWriteSeq = 0;

  async function load(): Promise<EditorTargetId[] | null> {
    if (!keys) return null;
    const storedEditors = await readValidatedJson(
      storage,
      keys.multiStorageKey,
      preferredEditorIdsSchema,
    );
    if (storedEditors !== null) {
      return uniqueEditorIds(storedEditors);
    }
    if (keys.legacyProjectStorageKey) {
      const legacyProjectEditor = await readValidatedString(
        storage,
        keys.legacyProjectStorageKey,
        preferredEditorIdSchema,
      );
      if (legacyProjectEditor !== null) {
        return [legacyProjectEditor];
      }
    }
    const legacyGlobalEditor = await readValidatedString(
      storage,
      PREFERRED_EDITOR_STORAGE_KEY,
      preferredEditorIdSchema,
    );
    return legacyGlobalEditor !== null ? [legacyGlobalEditor] : null;
  }

  async function updateMany(editorIds: readonly EditorTargetId[] | null): Promise<void> {
    if (!keys) return;
    const mySeq = ++latestWriteSeq;
    const next = editorIds === null ? null : uniqueEditorIds(editorIds);
    const previous = queryClient.getQueryData<EditorTargetId[] | null>(queryKey);
    queryClient.setQueryData(queryKey, next);

    const runWrite = async () => {
      try {
        if (next === null) {
          await storage.removeItem(keys.multiStorageKey);
          if (keys.legacyProjectStorageKey) {
            await storage.removeItem(keys.legacyProjectStorageKey);
          }
        } else {
          await storage.setItem(keys.multiStorageKey, JSON.stringify(next));
        }
        if (mySeq === latestWriteSeq) {
          queryClient.setQueryData(queryKey, await load());
        }
      } catch (error) {
        if (mySeq === latestWriteSeq) {
          queryClient.setQueryData(queryKey, previous !== undefined ? previous : await load());
        }
        throw error;
      }
    };

    const pending = writeChain.then(runWrite, runWrite);
    writeChain = pending.catch(() => {});
    await pending;
  }

  return {
    queryOptions: {
      queryKey,
      queryFn: load,
      enabled: keys !== null,
      staleTime: Infinity,
      gcTime: Infinity,
    },
    updateMany,
    async update(editorId: EditorTargetId | null) {
      await updateMany(editorId ? [editorId] : null);
    },
  };
}

export function resolvePreferredEditorIds(
  availableEditorIds: readonly EditorTargetId[],
  storedEditorIds: readonly EditorTargetId[] | null | undefined,
): EditorTargetId[] {
  if (storedEditorIds === undefined || availableEditorIds.length === 0) {
    return [];
  }
  if (storedEditorIds === null) {
    return [availableEditorIds[0]];
  }
  if (storedEditorIds.length === 0) {
    return [];
  }
  const selectedSet = new Set(storedEditorIds);
  const matched = availableEditorIds.filter((availableId) => selectedSet.has(availableId));
  if (matched.length > 0) {
    return matched;
  }
  return [availableEditorIds[0]];
}

export function togglePreferredEditorId(input: {
  availableEditorIds: readonly EditorTargetId[];
  storedEditorIds: readonly EditorTargetId[] | null | undefined;
  targetId: EditorTargetId;
}): EditorTargetId[] {
  const current = resolvePreferredEditorIds(input.availableEditorIds, input.storedEditorIds);
  if (current.includes(input.targetId)) {
    return current.filter((id) => id !== input.targetId);
  }
  const nextSet = new Set([...current, input.targetId]);
  return input.availableEditorIds.filter((id) => nextSet.has(id));
}

export function resolvePreferredEditorId(
  availableEditorIds: readonly EditorTargetId[],
  storedEditorIds: EditorTargetId | readonly EditorTargetId[] | null | undefined,
): EditorTargetId | null {
  if (storedEditorIds === undefined) {
    return null;
  }
  if (typeof storedEditorIds === "string") {
    if (
      storedEditorIds &&
      availableEditorIds.some((availableEditorId) => availableEditorId === storedEditorIds)
    ) {
      return storedEditorIds;
    }
    return availableEditorIds[0] ?? null;
  }
  if (Array.isArray(storedEditorIds)) {
    const availableSet = new Set(availableEditorIds);
    const matched = storedEditorIds.find((storedId) => availableSet.has(storedId));
    if (matched) {
      return matched;
    }
    return availableEditorIds[0] ?? null;
  }
  return availableEditorIds[0] ?? null;
}

export function usePreferredEditor(scope: ProjectEditorScope) {
  const queryClient = useQueryClient();
  const { serverId, projectId, workspacePath } = scope;
  const preference = useMemo(
    () =>
      createPreferredEditorPreference({
        scope: { serverId, projectId, workspacePath },
        queryClient,
        storage: AsyncStorage,
      }),
    [queryClient, serverId, projectId, workspacePath],
  );
  const { data, isPending } = useLocalQuery({
    ...preference.queryOptions,
    dataShape: "value",
    staleTimeMs: "untilInvalidated",
    refetchOnMount: false,
  });

  const isLoading = preference.queryOptions.enabled && isPending;
  const preferredEditorIds = isLoading ? undefined : (data ?? null);
  return {
    preferredEditorIds,
    preferredEditorId: isLoading ? undefined : (data?.[0] ?? null),
    isLoading,
    updatePreferredEditor: preference.update,
    updatePreferredEditors: preference.updateMany,
  };
}
