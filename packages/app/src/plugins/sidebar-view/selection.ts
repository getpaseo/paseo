import { useCallback } from "react";
import { useFetchQuery } from "@/data/query";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHosts } from "@/runtime/host-runtime";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useMutation, useQueryClient } from "@tanstack/react-query";

const key = "sidebar.view";
const queryKey = [key];

export interface SidebarViewStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}
export type SidebarViewSelectionState =
  | { status: "loading" }
  | { status: "error"; error: Error }
  | { status: "ready"; selection: string; stored: string | null };

export interface SidebarViewSelectionOptions {
  /** Host-configured fallback view ID used only when local storage has no saved selection yet. */
  hostDefault?: string | null;
  /** Registered plugin sidebar view IDs ("<pluginId>/<viewId>"). When provided, unknown host defaults fall back to "default". */
  availableViewIds?: readonly string[];
}

/**
 * Resolves the effective sidebar view: an explicit user choice stored on the client always wins
 * (including explicit "default"); otherwise an installed host-configured default applies.
 */
export function resolveEffectiveSidebarView(input: {
  stored: string | null;
  hostDefault?: string | null;
  availableViewIds?: readonly string[];
}): string {
  if (input.stored !== null) {
    return input.stored;
  }
  const candidate = input.hostDefault?.trim() ?? "";
  if (!candidate || candidate === "default") {
    return "default";
  }
  if (input.availableViewIds && !input.availableViewIds.includes(candidate)) {
    return "default";
  }
  return candidate;
}

/**
 * Reads `app.defaultSidebarView` from the active host's (or first online host's) daemon config.
 */
export function useHostDefaultSidebarView(): string | null {
  const activeWorkspace = useActiveWorkspaceSelection();
  const hosts = useHosts();
  const targetServerId = activeWorkspace?.serverId ?? hosts[0]?.serverId ?? null;
  const { config } = useDaemonConfig(targetServerId);
  return config?.app?.defaultSidebarView ?? null;
}

export function useSidebarViewSelection(
  storage: SidebarViewStorage = AsyncStorage,
  options?: SidebarViewSelectionOptions,
) {
  const client = useQueryClient();
  const query = useFetchQuery({
    queryKey,
    queryFn: async () => await storage.getItem(key),
    dataShape: "value",
    immutableWhen: () => true,
  });
  const save = useMutation({
    mutationFn: (selection: string) => storage.setItem(key, selection),
    onSuccess: (_result, selection) => {
      client.setQueryData(queryKey, selection);
    },
  });
  let state: SidebarViewSelectionState;
  if (query.isPending) state = { status: "loading" };
  else if (query.isError) state = { status: "error", error: query.error };
  else {
    const stored = query.data ?? null;
    const selection = resolveEffectiveSidebarView({
      stored,
      hostDefault: options?.hostDefault,
      availableViewIds: options?.availableViewIds,
    });
    state = { status: "ready", selection, stored };
  }
  const { refetch } = query;
  const reload = useCallback(() => {
    void refetch();
  }, [refetch]);
  return {
    state,
    reload,
    setSelection: save.mutate,
    pending: save.isPending,
    error: save.error,
  };
}
