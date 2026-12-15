import type { Agent } from "@/stores/session-store";
import { memoizeOnSessionMaps } from "@/utils/memoize-on-session-maps";

interface ActiveAgentSession {
  agents: ReadonlyMap<string, Pick<Agent, "status" | "archivedAt">>;
}

interface ActiveAgentSource {
  sessions: Record<string, ActiveAgentSession | undefined>;
}

/**
 * Count non-archived agents that are currently mid-turn or starting up across all connected hosts.
 * Background agents are included because restarting the desktop app also restarts the local daemon.
 */
export function countActiveAgents(state: ActiveAgentSource): number {
  let count = 0;
  for (const session of Object.values(state.sessions)) {
    if (!session) continue;
    for (const agent of session.agents.values()) {
      if (agent.archivedAt) continue;
      if (agent.status === "running" || agent.status === "initializing") {
        count += 1;
      }
    }
  }
  return count;
}

/** A session-store selector for active agent count that rescans only when an agent map changes. */
export const selectActiveAgentCount = memoizeOnSessionMaps<
  ActiveAgentSession,
  ActiveAgentSource,
  number
>((session) => [session.agents], countActiveAgents);
