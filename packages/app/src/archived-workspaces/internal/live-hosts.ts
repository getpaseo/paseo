import { useEffect, useMemo } from "react";
import { useShallow } from "zustand/shallow";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ArchivedWorkspacePayload } from "@getpaseo/protocol/messages";
import { queryClient } from "@/data/query-client";
import {
  getHostRuntimeStore,
  useHostRuntimeConnectionStatuses,
  useHosts,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";

export interface ArchiveHostClient {
  serverId: string;
  client: DaemonClient;
}

export function archivedWorkspacesQueryKey(serverId: string) {
  return ["archivedWorkspaces", serverId] as const;
}

/**
 * The host's archive changed. A list on screen asks again and updates in place; one nobody shows
 * is dropped, so the next list to open loads it whole instead of painting the old list first.
 */
export function refreshArchivedWorkspaces(serverId: string): void {
  const queryKey = archivedWorkspacesQueryKey(serverId);
  queryClient.removeQueries({ queryKey, type: "inactive" });
  void queryClient.invalidateQueries({ queryKey });
}

function isCachedAsArchived(serverId: string, workspaceId: string): boolean {
  return queryClient
    .getQueriesData<{ workspaces: ArchivedWorkspacePayload[] }>({
      queryKey: archivedWorkspacesQueryKey(serverId),
    })
    .some(([, data]) => data?.workspaces.some((entry) => entry.workspaceId === workspaceId));
}

/**
 * Refetches when the host's archive changes: a workspace left its list, one we show as archived
 * came back, or a project went away with its archives. The host reports each after recording it.
 */
function watchHostArchive({ serverId, client }: ArchiveHostClient): () => void {
  const offWorkspace = client.on("workspace_update", ({ payload }) => {
    if (payload.kind === "remove" || isCachedAsArchived(serverId, payload.workspace.id)) {
      refreshArchivedWorkspaces(serverId);
    }
  });
  const offProject = client.on("project.update", ({ payload }) => {
    if (payload.kind === "remove") refreshArchivedWorkspaces(serverId);
  });
  return () => {
    offWorkspace();
    offProject();
  };
}

/** Which hosts can list their archive, whether or not they are connected. */
export function useArchiveListingServerIds(): string[] {
  const hosts = useHosts();
  return useSessionStore(
    useShallow((state) =>
      hosts
        .map((host) => host.serverId)
        // COMPAT(workspaceArchiveList): added in v0.21.0, remove gate after 2027-06-07.
        .filter((id) => state.sessions[id]?.serverInfo?.features?.workspaceArchiveList === true),
    ),
  );
}

/** The connected hosts that can list their archive, kept current while mounted. */
export function useArchiveHosts(): ArchiveHostClient[] {
  const serverIds = useArchiveListingServerIds();
  const statuses = useHostRuntimeConnectionStatuses(serverIds);
  const hosts = useMemo(
    () =>
      serverIds.flatMap((serverId) => {
        const client = getHostRuntimeStore().getClient(serverId);
        return client && statuses.get(serverId) === "online" ? [{ serverId, client }] : [];
      }),
    [serverIds, statuses],
  );
  useEffect(() => {
    const stops = hosts.map(watchHostArchive);
    return () => {
      for (const stop of stops) stop();
    };
  }, [hosts]);
  return hosts;
}
