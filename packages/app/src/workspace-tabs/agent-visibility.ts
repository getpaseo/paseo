import type { Agent } from "@/stores/session-store";
import type { WorkspaceTabSnapshot } from "@/stores/workspace-layout-actions";
import { isWorkspaceRootAgent } from "@/subagents/policies";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";

export interface WorkspaceAgentVisibility {
  activeAgentIds: Set<string>;
  activeAgentIdsAreCanonical?: boolean;
  autoOpenAgentIds: Set<string>;
  foreignAgentIds: Set<string>;
}

export function deriveWorkspaceAgentVisibility(input: {
  sessionAgents: Map<string, Agent> | undefined;
  agentDetails?: Map<string, Agent> | undefined;
  workspaceId: string | null | undefined;
  foreignAgentCandidates?: ReadonlySet<string>;
}): WorkspaceAgentVisibility {
  const { sessionAgents, agentDetails } = input;
  const workspaceId = normalizeWorkspaceOpaqueId(input.workspaceId);
  if (!workspaceId) {
    return {
      activeAgentIds: new Set<string>(),
      autoOpenAgentIds: new Set<string>(),
      foreignAgentIds: new Set<string>(),
    };
  }

  const activeAgentIds = new Set<string>();
  const autoOpenAgentIds = new Set<string>();
  const foreignAgentIds = new Set<string>();
  const localAgents: Agent[] = [];
  let activeAgentIdsAreCanonical = true;
  for (const agent of sessionAgents?.values() ?? []) {
    const ownerId = normalizeWorkspaceOpaqueId(agent.workspaceId);
    if (ownerId !== workspaceId) {
      if (ownerId && !input.foreignAgentCandidates) {
        foreignAgentIds.add(agent.id);
      }
      continue;
    }
    if (!agent.archivedAt) localAgents.push(agent);
  }
  // Only local tabs use creation order. Foreign agents are used for membership checks.
  localAgents.sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
  );
  for (const agent of localAgents) {
    // A background agent stays active so a tab opened by id isn't pruned, but never auto-opens.
    activeAgentIds.add(agent.id);
    activeAgentIdsAreCanonical &&= normalizeWorkspaceOpaqueId(agent.id) === agent.id;
    if (shouldAutoOpenAgent({ agent, sessionAgents, agentDetails })) {
      autoOpenAgentIds.add(agent.id);
    }
  }
  if (input.foreignAgentCandidates) {
    for (const agentId of input.foreignAgentCandidates) {
      const agent = sessionAgents?.get(agentId) ?? agentDetails?.get(agentId);
      const ownerId = normalizeWorkspaceOpaqueId(agent?.workspaceId);
      if (ownerId && ownerId !== workspaceId) foreignAgentIds.add(agentId);
    }
    return { activeAgentIds, activeAgentIdsAreCanonical, autoOpenAgentIds, foreignAgentIds };
  }
  addForeignAgentDetails(foreignAgentIds, sessionAgents, agentDetails, workspaceId);
  return { activeAgentIds, activeAgentIdsAreCanonical, autoOpenAgentIds, foreignAgentIds };
}

function addForeignAgentDetails(
  foreignAgentIds: Set<string>,
  sessionAgents: ReadonlyMap<string, Agent> | undefined,
  agentDetails: ReadonlyMap<string, Agent> | undefined,
  workspaceId: string,
): void {
  for (const agent of agentDetails?.values() ?? []) {
    if (sessionAgents?.has(agent.id)) {
      continue;
    }
    const ownerId = normalizeWorkspaceOpaqueId(agent.workspaceId);
    if (ownerId && ownerId !== workspaceId) {
      foreignAgentIds.add(agent.id);
    }
  }
}

export function hasForeignWorkspaceOwner(
  session: AgentMapsSnapshot["sessions"][string],
  workspaceId: string,
  agentId: string,
): boolean {
  const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
  const ownerId = normalizeWorkspaceOpaqueId(agent?.workspaceId);
  return ownerId !== null && ownerId !== normalizeWorkspaceOpaqueId(workspaceId);
}

function shouldAutoOpenAgent(input: {
  agent: Agent;
  sessionAgents: Map<string, Agent> | undefined;
  agentDetails: Map<string, Agent> | undefined;
}): boolean {
  const { agent, sessionAgents, agentDetails } = input;
  if (agent.background) {
    return false;
  }
  const parentAgent = agent.parentAgentId
    ? (sessionAgents?.get(agent.parentAgentId) ?? agentDetails?.get(agent.parentAgentId))
    : undefined;
  return isWorkspaceRootAgent(agent, parentAgent);
}

interface AgentMapsSnapshot {
  sessions: Record<
    string,
    { agents: Map<string, Agent>; agentDetails: Map<string, Agent> } | undefined
  >;
}

// Session-store selectors run on every store update, including every stream tick, which
// leaves the agent maps untouched. Reuse the previous result until either map changes, and
// keep it when a recompute yields the same sets so the hook's equality check stays O(1).
export function createWorkspaceAgentVisibilitySelector(input: {
  serverId: string;
  workspaceId: string | null | undefined;
  foreignAgentCandidates?: ReadonlySet<string>;
}): (state: AgentMapsSnapshot) => WorkspaceAgentVisibility {
  let previousAgents: Map<string, Agent> | undefined;
  let previousAgentDetails: Map<string, Agent> | undefined;
  let previousVisibility: WorkspaceAgentVisibility | null = null;

  return (state) => {
    const session = state.sessions[input.serverId];
    const agents = session?.agents;
    const agentDetails = session?.agentDetails;
    if (previousVisibility && agents === previousAgents && agentDetails === previousAgentDetails) {
      return previousVisibility;
    }

    const visibility = deriveWorkspaceAgentVisibility({
      sessionAgents: agents,
      agentDetails,
      workspaceId: input.workspaceId,
      foreignAgentCandidates: input.foreignAgentCandidates,
    });
    previousAgents = agents;
    previousAgentDetails = agentDetails;
    if (!previousVisibility || !workspaceAgentVisibilityEqual(previousVisibility, visibility)) {
      previousVisibility = visibility;
    }
    return previousVisibility;
  };
}

export function buildWorkspaceTabSnapshot(input: {
  agentVisibility: WorkspaceAgentVisibility;
  agentsHydrated: boolean;
  terminalsHydrated: boolean;
  knownTerminalIds: Iterable<string>;
  standaloneTerminalIds: Iterable<string>;
  hasActivePendingTerminalCreate: boolean;
  hasActivePendingDraftCreate: boolean;
}): WorkspaceTabSnapshot {
  return {
    agentsHydrated: input.agentsHydrated,
    terminalsHydrated: input.terminalsHydrated,
    activeAgentIds: input.agentVisibility.activeAgentIds,
    ...(input.agentVisibility.activeAgentIdsAreCanonical
      ? { canonicalActiveAgentIds: input.agentVisibility.activeAgentIds }
      : {}),
    autoOpenAgentIds: input.agentVisibility.autoOpenAgentIds,
    foreignAgentIds: input.agentVisibility.foreignAgentIds,
    knownTerminalIds: input.knownTerminalIds,
    standaloneTerminalIds: input.standaloneTerminalIds,
    hasActivePendingTerminalCreate: input.hasActivePendingTerminalCreate,
    hasActivePendingDraftCreate: input.hasActivePendingDraftCreate,
  };
}

export function workspaceAgentVisibilityEqual(
  a: WorkspaceAgentVisibility,
  b: WorkspaceAgentVisibility,
): boolean {
  return (
    a === b ||
    (setsEqual(a.activeAgentIds, b.activeAgentIds) &&
      setsEqual(a.autoOpenAgentIds, b.autoOpenAgentIds) &&
      setsEqual(a.foreignAgentIds, b.foreignAgentIds))
  );
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const item of a) {
    if (!b.has(item)) {
      return false;
    }
  }
  return true;
}

// Prune agent tabs that are no longer active once agents are hydrated.
// Archived agents get pruned so that archiving on one client closes the tab on all clients.
export function shouldPruneWorkspaceAgentTab(input: {
  agentId: string;
  agentsHydrated: boolean;
  activeAgentIds: Set<string>;
}): boolean {
  if (!input.agentId.trim()) {
    return false;
  }
  if (!input.agentsHydrated) {
    return false;
  }
  return !input.activeAgentIds.has(input.agentId);
}
