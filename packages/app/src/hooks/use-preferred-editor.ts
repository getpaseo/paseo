import { useMemo } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { QueryClient, useQueryClient } from "@tanstack/react-query";
import { useLocalQuery } from "@/data/query";
import { z } from "zod";
import { readValidatedString, type ValidatedStorage } from "@/storage/validated-storage";

type EditorTargetId = string;

const PREFERRED_EDITOR_STORAGE_KEY = "@paseo:preferred-editor";

interface EditorPreferenceStorage extends ValidatedStorage {
  setItem(key: string, value: string): Promise<void>;
}

interface EditorScope {
  serverId: string;
  workspaceId: string;
  projectId: string | null;
}

export function createPreferredEditorPreference({
  scope,
  queryClient,
  storage,
}: {
  scope: EditorScope;
  queryClient: QueryClient;
  storage: EditorPreferenceStorage;
}) {
  const { serverId, projectId, workspaceId } = scope;
  const keyParts = projectId === null ? [serverId, null, workspaceId] : [serverId, projectId];
  const queryKey = ["preferred-editor", ...keyParts];
  const storageKey = `${PREFERRED_EDITOR_STORAGE_KEY}:${JSON.stringify(keyParts)}`;
  async function load() {
    const storedEditor = await readValidatedString(storage, storageKey, z.string().trim().min(1));
    if (storedEditor !== null) return storedEditor;
    return readValidatedString(storage, PREFERRED_EDITOR_STORAGE_KEY, z.string().trim().min(1));
  }
  return {
    queryOptions: {
      queryKey,
      queryFn: load,
      staleTime: Infinity,
      gcTime: Infinity,
    },
    async update(editorId: EditorTargetId | null) {
      if (editorId) {
        await storage.setItem(storageKey, editorId);
      } else {
        await storage.removeItem(storageKey);
      }
      queryClient.setQueryData(queryKey, await load());
    },
  };
}

export function resolvePreferredEditorId(
  availableEditorIds: readonly EditorTargetId[],
  storedEditorId: EditorTargetId | null | undefined,
): EditorTargetId | null {
  if (storedEditorId === undefined) {
    return null;
  }
  if (
    storedEditorId &&
    availableEditorIds.some((availableEditorId) => availableEditorId === storedEditorId)
  ) {
    return storedEditorId;
  }
  return availableEditorIds[0] ?? null;
}

export function usePreferredEditor(scope: EditorScope) {
  const queryClient = useQueryClient();
  const { serverId, projectId, workspaceId } = scope;
  const preference = useMemo(
    () =>
      createPreferredEditorPreference({
        scope: { serverId, projectId, workspaceId },
        queryClient,
        storage: AsyncStorage,
      }),
    [queryClient, serverId, projectId, workspaceId],
  );
  const { data, isPending: isLoading } = useLocalQuery({
    ...preference.queryOptions,
    dataShape: "value",
    staleTimeMs: "untilInvalidated",
    refetchOnMount: false,
  });

  return {
    preferredEditorId: isLoading ? undefined : (data ?? null),
    isLoading,
    updatePreferredEditor: preference.update,
  };
}
