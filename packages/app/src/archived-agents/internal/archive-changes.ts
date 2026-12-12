import type { InfiniteData } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { queryClient } from "@/data/query-client";
import type { ArchivedAgentsPage } from "./fetch";

export function archivedAgentsQueryKey(serverId: string, workspaceId?: string) {
  return workspaceId
    ? (["archivedAgents", serverId, workspaceId] as const)
    : (["archivedAgents", serverId] as const);
}

function isCachedAsArchived(serverId: string, agentId: string): boolean {
  return queryClient
    .getQueriesData<InfiniteData<ArchivedAgentsPage>>({
      queryKey: archivedAgentsQueryKey(serverId),
    })
    .some(([, data]) =>
      data?.pages.some((page) => page.agents.some((agent) => agent.id === agentId)),
    );
}

/**
 * The host's archived agents changed. A list on screen asks again and updates in place; one
 * nobody shows is dropped, so the next list to open loads it whole instead of painting the old
 * list first.
 */
function refreshArchivedAgents(serverId: string): void {
  const queryKey = archivedAgentsQueryKey(serverId);
  queryClient.removeQueries({ queryKey, type: "inactive" });
  void queryClient.invalidateQueries({ queryKey });
}

/**
 * Refreshes when the host's archived agents change: an agent left the active directory, which is
 * how the host reports one archived (or deleted), one arrived archived, or one we list as
 * archived came back. A new agent changes nothing, so the archive stays warm.
 */
export function watchArchivedAgents(
  serverId: string,
  client: Pick<DaemonClient, "on">,
): () => void {
  return client.on("agent_update", ({ payload }) => {
    if (
      payload.kind === "remove" ||
      payload.agent.archivedAt ||
      isCachedAsArchived(serverId, payload.agent.id)
    ) {
      refreshArchivedAgents(serverId);
    }
  });
}
