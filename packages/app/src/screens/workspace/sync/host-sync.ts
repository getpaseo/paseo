import { useEffect } from "react";
import { prefetchProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import { getWorkspaceDirectory } from "@/screens/workspace/workspace-selectors";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspace } from "@/stores/session-store-hooks";
import type { WorkspaceRef } from "@/workspace/ref";

/** Asks the host for a workspace the app does not hold yet. */
export function usePrepareWorkspaceRoute({ serverId, workspaceId }: WorkspaceRef): void {
  const descriptor = useWorkspace(serverId, workspaceId);
  useEffect(() => {
    if (descriptor) return;
    void getHostRuntimeStore()
      .prepareWorkspaceRoute(serverId, workspaceId)
      .catch(() => undefined);
  }, [serverId, workspaceId, descriptor]);
}

/**
 * The focused workspace keeps its script status live even when no sidebar or viewed agent
 * timeline demands the directory. Retained, hidden workspaces release it.
 */
export function useScriptStatusDemand(
  { serverId, workspaceId }: WorkspaceRef,
  isFocused: boolean,
): void {
  useEffect(() => {
    if (!isFocused) return;
    return getHostRuntimeStore().acquireScriptStatusDemand(serverId, workspaceId);
  }, [isFocused, serverId, workspaceId]);
}

export function usePrefetchWorkspaceProviders(
  { serverId, workspaceId }: WorkspaceRef,
  isFocused: boolean,
  beforeRead?: () => Promise<void>,
): void {
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const supportsProvidersSnapshot = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.providersSnapshot === true,
  );
  const directory = getWorkspaceDirectory(useWorkspace(serverId, workspaceId));

  useEffect(() => {
    if (!isFocused || !isConnected || !client || !directory || !supportsProvidersSnapshot) {
      return;
    }
    let cancelled = false;
    void Promise.resolve(beforeRead?.()).then(() => {
      if (!cancelled) prefetchProvidersSnapshot(serverId, client, { cwd: directory });
      return undefined;
    });
    return () => {
      cancelled = true;
    };
  }, [client, isConnected, isFocused, serverId, supportsProvidersSnapshot, directory, beforeRead]);
}
