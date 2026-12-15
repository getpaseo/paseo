import { useMemo } from "react";
import { isAgentBusy } from "@getpaseo/protocol/agent-state-bucket";
import { useDirectoryDemand } from "@/hooks/use-directory-demand";
import { useLocalDaemonServerIdState } from "@/hooks/use-is-local-daemon";
import { useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore, type Agent } from "@/stores/session-store";

export type ActiveAgentEntry = Pick<
  Agent,
  "status" | "archivedAt" | "turn" | "backgroundWork" | "waitingOn"
>;

export interface ActiveAgentSession {
  agents: ReadonlyMap<string, ActiveAgentEntry>;
}

export interface ActiveAgentSource {
  sessions: Record<string, ActiveAgentSession | undefined>;
}

/**
 * Whether an agent still has work in flight that a local desktop restart would interrupt:
 * starting up, running a turn, queued for a next turn (`pending_next`), or waiting on background
 * work. Background agents are included because restarting the app restarts the local daemon.
 */
export function isAgentActiveForUpdate(agent: ActiveAgentEntry): boolean {
  if (agent.archivedAt != null) return false;
  if (agent.status === "initializing") return true;
  if (isAgentBusy(agent)) return true;
  return agent.turn != null && agent.turn.phase !== "idle";
}

export function countActiveAgentsInMap(agents: ReadonlyMap<string, ActiveAgentEntry>): number {
  let count = 0;
  for (const agent of agents.values()) {
    if (isAgentActiveForUpdate(agent)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Counts active agents on a specific host (`serverId`). Returns `null` when the host session is
 * absent (for example during initial load or `clearHostReplica` reconciliation) so callers never
 * mistake missing state for 0 running agents.
 */
export function countActiveAgentsForServer(
  state: ActiveAgentSource,
  serverId: string | null,
): number | null {
  if (!serverId) return null;
  const session = state.sessions[serverId];
  if (!session) return null;
  return countActiveAgentsInMap(session.agents);
}

/**
 * Selector memoized on the target host's `agents` Map reference so updates on other hosts or
 * unrelated store slices do not rescan agents.
 */
export function createActiveAgentCountSelector(
  serverId: string | null,
  counter: (agents: ReadonlyMap<string, ActiveAgentEntry>) => number = countActiveAgentsInMap,
): (state: ActiveAgentSource) => number | null {
  if (!serverId) {
    return () => null;
  }

  let lastAgents: ReadonlyMap<string, ActiveAgentEntry> | undefined;
  let lastResult: number | null = null;
  let hasResult = false;

  return (state: ActiveAgentSource): number | null => {
    const session = state.sessions[serverId];
    if (!session) {
      lastAgents = undefined;
      lastResult = null;
      hasResult = true;
      return null;
    }
    if (hasResult && session.agents === lastAgents) {
      return lastResult;
    }
    lastAgents = session.agents;
    lastResult = counter(session.agents);
    hasResult = true;
    return lastResult;
  };
}

/**
 * Live count of active agents on the desktop-managed local host.
 * Returns `null` while the local host ID, connection, or agent directory is not ready/online so
 * scheduled updates never fire against stale or unhydrated state.
 */
export function useLocalActiveAgentCount(options?: { keepDemand?: boolean }): {
  activeAgentCount: number | null;
  localServerId: string | null;
} {
  const localServerIdState = useLocalDaemonServerIdState();
  const localServerId =
    localServerIdState.status === "resolved" ? localServerIdState.serverId : null;

  useDirectoryDemand(options?.keepDemand ? localServerId : null);

  const hostSnapshot = useHostRuntimeSnapshot(localServerId ?? "");
  const selector = useMemo(() => createActiveAgentCountSelector(localServerId), [localServerId]);
  const sessionCount = useSessionStore(selector);

  if (localServerIdState.status !== "resolved") {
    return { activeAgentCount: null, localServerId: null };
  }
  if (localServerId === null) {
    return { activeAgentCount: 0, localServerId: null };
  }
  if (
    hostSnapshot?.connectionStatus !== "online" ||
    hostSnapshot.agentDirectoryStatus !== "ready"
  ) {
    return { activeAgentCount: null, localServerId };
  }
  return { activeAgentCount: sessionCount, localServerId };
}
