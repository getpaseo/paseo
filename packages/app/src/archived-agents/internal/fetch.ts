import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";

export type ArchivedAgentsClient = Pick<DaemonClient, "fetchAgentHistory">;

export interface ArchivedAgent {
  kind: "archived-agent";
  serverId: string;
  workspaceId: string;
  id: string;
  title: string | null;
  provider: string;
  archivedAt: Date;
}

export interface ArchivedAgentsPage {
  agents: ArchivedAgent[];
  nextCursor: string | null;
}

/**
 * One page of a workspace's archived agents, latest archive first, without subagents: they are
 * archived with their parent and belong to it. A search matches on the host, against everything
 * the workspace has archived.
 */
export async function fetchArchivedAgentsPage(input: {
  client: ArchivedAgentsClient;
  serverId: string;
  workspaceId: string;
  search: string;
  limit: number;
  cursor: string | null;
}): Promise<ArchivedAgentsPage> {
  const payload = await input.client.fetchAgentHistory({
    filter: { workspaceId: input.workspaceId, archivedOnly: true, excludeSubagents: true },
    ...(input.search ? { search: input.search } : {}),
    sort: [{ key: "archived_at", direction: "desc" }],
    page: input.cursor ? { limit: input.limit, cursor: input.cursor } : { limit: input.limit },
  });
  return {
    agents: payload.entries.map(({ agent }) => ({
      kind: "archived-agent" as const,
      serverId: input.serverId,
      workspaceId: input.workspaceId,
      id: agent.id,
      title: agent.title ?? null,
      provider: agent.provider,
      archivedAt: new Date(agent.archivedAt ?? agent.updatedAt),
    })),
    nextCursor: payload.pageInfo.hasMore ? payload.pageInfo.nextCursor : null,
  };
}
