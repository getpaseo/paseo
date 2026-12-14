import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";

type WorkspaceImpactEntry = Pick<WorkspaceDescriptor, "id" | "projectId" | "archivingAt">;

type AgentImpactEntry = Pick<Agent, "id" | "workspaceId" | "status" | "turn" | "archivedAt">;

export interface ArchiveImpactSession {
  workspaces: ReadonlyMap<string, WorkspaceImpactEntry>;
  agents: ReadonlyMap<string, AgentImpactEntry>;
}

export type ArchiveImpactSessions = Record<string, ArchiveImpactSession | undefined>;

export interface WorkspaceArchiveImpact {
  activeAgentCount: number;
  runningAgentCount: number;
}

export interface ProjectRemoveImpact {
  workspaceCount: number;
  activeAgentCount: number;
  runningAgentCount: number;
}

export interface ProjectImpactTarget {
  serverId: string;
  projectId: string;
}

function isAgentTurnActive(agent: Pick<AgentImpactEntry, "status" | "turn">): boolean {
  if (agent.turn) {
    return agent.turn.phase !== "idle";
  }
  return agent.status === "running";
}

/**
 * Counts all live non-archived agents and mid-turn running agents in a single workspace from
 * client-synced session state.
 */
export function summarizeWorkspaceArchiveImpact(
  sessions: ArchiveImpactSessions,
  target: { serverId: string; workspaceId: string },
): WorkspaceArchiveImpact {
  const session = sessions[target.serverId];
  const targetWorkspaceId = normalizeWorkspaceOpaqueId(target.workspaceId);
  if (!session || !targetWorkspaceId) {
    return { activeAgentCount: 0, runningAgentCount: 0 };
  }

  let activeAgentCount = 0;
  let runningAgentCount = 0;

  for (const agent of session.agents.values()) {
    if (agent.archivedAt != null) continue;
    if (normalizeWorkspaceOpaqueId(agent.workspaceId) !== targetWorkspaceId) continue;
    activeAgentCount += 1;
    if (isAgentTurnActive(agent)) {
      runningAgentCount += 1;
    }
  }

  return { activeAgentCount, runningAgentCount };
}

export function getCurrentWorkspaceArchiveImpact(target: {
  serverId: string;
  workspaceId: string;
}): WorkspaceArchiveImpact {
  return summarizeWorkspaceArchiveImpact(useSessionStore.getState().sessions, target);
}

/**
 * Counts active workspaces, active agents, and mid-turn running agents across all hosts
 * participating in a project removal.
 */
export function summarizeProjectRemoveImpact(
  sessions: ArchiveImpactSessions,
  hosts: readonly ProjectImpactTarget[],
): ProjectRemoveImpact {
  const projectIdsByServer = new Map<string, Set<string>>();
  for (const host of hosts) {
    let projectIds = projectIdsByServer.get(host.serverId);
    if (!projectIds) {
      projectIds = new Set();
      projectIdsByServer.set(host.serverId, projectIds);
    }
    projectIds.add(host.projectId);
  }

  let workspaceCount = 0;
  let activeAgentCount = 0;
  let runningAgentCount = 0;

  for (const [serverId, projectIds] of projectIdsByServer) {
    const session = sessions[serverId];
    if (!session) continue;

    const matchedWorkspaceIds = new Set<string>();
    for (const workspace of session.workspaces.values()) {
      if (workspace.archivingAt != null || workspace.projectId === null) continue;
      if (!projectIds.has(workspace.projectId)) continue;
      const workspaceId = normalizeWorkspaceOpaqueId(workspace.id);
      if (workspaceId) {
        matchedWorkspaceIds.add(workspaceId);
      }
    }

    if (matchedWorkspaceIds.size === 0) continue;
    workspaceCount += matchedWorkspaceIds.size;

    for (const agent of session.agents.values()) {
      if (agent.archivedAt != null) continue;
      const workspaceId = normalizeWorkspaceOpaqueId(agent.workspaceId);
      if (!workspaceId || !matchedWorkspaceIds.has(workspaceId)) continue;
      activeAgentCount += 1;
      if (isAgentTurnActive(agent)) {
        runningAgentCount += 1;
      }
    }
  }

  return { workspaceCount, activeAgentCount, runningAgentCount };
}

export function getCurrentProjectRemoveImpact(
  hosts: readonly ProjectImpactTarget[],
): ProjectRemoveImpact {
  return summarizeProjectRemoveImpact(useSessionStore.getState().sessions, hosts);
}
