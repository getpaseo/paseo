import type { QueryClient } from "@tanstack/react-query";
import { isAgentTurnRunning } from "@getpaseo/protocol/agent-state-bucket";
import type { SessionAgentIndex } from "@/stores/session-agent-index";
import { useSessionStore, type Agent } from "@/stores/session-store";
import {
  isScheduleListForHost,
  schedulesQueryBaseKey,
  type FetchAggregatedSchedulesState,
} from "./aggregated-schedules";

/**
 * Keeps a host's schedule list current for its agents' heartbeats. The host does not push schedule
 * changes, but what it does push about an agent covers them:
 *
 * - creating, pausing, resuming or deleting a heartbeat changes the agent's background work that is
 *   alive without running;
 * - a heartbeat's run, and an agent editing its own heartbeats, happen inside one of its turns.
 */
export function mountHeartbeatSync({
  serverId,
  queryClient,
}: {
  serverId: string;
  queryClient: QueryClient;
}): () => void {
  return useSessionStore.subscribe((state, previous) => {
    const session = state.sessions[serverId];
    const before = previous.sessions[serverId];
    if (!session || session.agents === before?.agents) return;

    let heartbeatAgents: Set<string> | null = null;
    const hasHeartbeat = (agentId: string) => {
      heartbeatAgents ??= cachedHeartbeatAgents(queryClient, serverId);
      return heartbeatAgents.has(agentId);
    };
    const changed = changedAgents(session.agentIndex, before?.agentIndex).some((agent) => {
      const old = before?.agents.get(agent.id);
      if (agent === old) return false;
      if (waitingWork(agent) !== waitingWork(old)) return true;
      return (
        old !== undefined &&
        isAgentTurnRunning(agent) !== isAgentTurnRunning(old) &&
        hasHeartbeat(agent.id)
      );
    });
    if (!changed) return;
    void queryClient.invalidateQueries({
      predicate: (query) => isScheduleListForHost(query.queryKey, serverId),
    });
  });
}

/** The agents of the workspaces where any agent changed. */
function changedAgents(index: SessionAgentIndex, previous: SessionAgentIndex | undefined): Agent[] {
  const agents: Agent[] = [];
  for (const [workspaceId, bucket] of index.byWorkspaceId) {
    if (bucket !== previous?.byWorkspaceId.get(workspaceId)) {
      agents.push(...bucket.values());
    }
  }
  return agents;
}

/** Background work that is alive without running. Heartbeats are always among it. */
function waitingWork(agent: Agent | undefined): number {
  const work = agent?.backgroundWork;
  return work ? work.count - (work.runningCount ?? work.count) : 0;
}

function cachedHeartbeatAgents(queryClient: QueryClient, serverId: string): Set<string> {
  const lists = queryClient.getQueriesData<FetchAggregatedSchedulesState>({
    queryKey: schedulesQueryBaseKey,
  });
  const agentIds = new Set<string>();
  for (const [, list] of lists) {
    if (list?.status !== "loaded") continue;
    for (const schedule of list.data) {
      if (schedule.serverId === serverId && schedule.target.type === "agent") {
        agentIds.add(schedule.target.agentId);
      }
    }
  }
  return agentIds;
}
