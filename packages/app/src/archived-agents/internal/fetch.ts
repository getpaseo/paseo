import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useSessionStore } from "@/stores/session-store";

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

/** Whether the host marks the workspace background. Its agents are hidden unless asked for. */
export function isBackgroundWorkspace(serverId: string, workspaceId: string): boolean {
  const sessions = useSessionStore.getState().sessions;
  return sessions[serverId]?.workspaces.get(workspaceId)?.background === true;
}

/**
 * One page of a workspace's archived agents, latest archive first, without subagents: they are
 * archived with their parent and belong to it. A search matches on the host, against everything
 * the workspace has archived. A background workspace lists every agent, as its head does.
 */
export async function fetchArchivedAgentsPage(input: {
  client: ArchivedAgentsClient;
  serverId: string;
  workspaceId: string;
  inBackgroundWorkspace: boolean;
  search: string;
  limit: number;
  cursor: string | null;
}): Promise<ArchivedAgentsPage> {
  const payload = await input.client.fetchAgentHistory({
    filter: {
      workspaceId: input.workspaceId,
      archivedOnly: true,
      excludeSubagents: true,
      ...(input.inBackgroundWorkspace ? { includeBackground: true } : {}),
    },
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
