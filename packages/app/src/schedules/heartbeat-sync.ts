import type { QueryClient } from "@tanstack/react-query";
import { isAgentTurnRunning } from "@getpaseo/protocol/agent-state-bucket";
import { listChangedAgents } from "@/stores/session-agent-index";
import { useSessionStore, type Agent } from "@/stores/session-store";
import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import { hostSchedulesQueryKey } from "./aggregated-schedules";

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
    const changed = listChangedAgents(session, before).some(({ agent, previous: old }) => {
      if (waitingWork(agent) !== waitingWork(old)) return true;
      return (
        old !== undefined &&
        isAgentTurnRunning(agent) !== isAgentTurnRunning(old) &&
        hasHeartbeat(agent.id)
      );
    });
    if (!changed) return;
    void queryClient.invalidateQueries({ queryKey: hostSchedulesQueryKey(serverId) });
  });
}

/** Background work that is alive without running. Heartbeats are always among it. */
function waitingWork(agent: Agent | undefined): number {
  const work = agent?.backgroundWork;
  return work ? work.count - (work.runningCount ?? work.count) : 0;
}

function cachedHeartbeatAgents(queryClient: QueryClient, serverId: string): Set<string> {
  const schedules = queryClient.getQueryData<ScheduleSummary[]>(hostSchedulesQueryKey(serverId));
  const agentIds = new Set<string>();
  for (const schedule of schedules ?? []) {
    if (schedule.target.type === "agent") agentIds.add(schedule.target.agentId);
  }
  return agentIds;
}
