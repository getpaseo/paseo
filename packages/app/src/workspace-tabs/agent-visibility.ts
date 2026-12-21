import { selectWorkspaceBucket, type SessionAgentIndex } from "@/stores/session-agent-index";
import type { Agent } from "@/stores/session-store";
import type { WorkspaceTabSnapshot } from "@/stores/workspace-layout-actions";
import { isWorkspaceRootAgent } from "@/subagents/policies";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";

export interface ForeignAgentIds {
  /** Another workspace on this host owns the agent. */
  has(agentId: string): boolean;
  /** Compared to tell whether any answer of `has` may have changed. */
  readonly ownership: object | null;
  readonly fromDetails: ReadonlySet<string>;
}

export interface WorkspaceAgentVisibility {
  activeAgentIds: Set<string>;
  autoOpenAgentIds: Set<string>;
  foreignAgentIds: ForeignAgentIds;
}

interface AgentVisibilitySession {
  agents: ReadonlyMap<string, Agent>;
  agentDetails: ReadonlyMap<string, Agent>;
  agentIndex: SessionAgentIndex;
}

function emptyVisibility(): WorkspaceAgentVisibility {
  return {
    activeAgentIds: new Set(),
    autoOpenAgentIds: new Set(),
    foreignAgentIds: { has: () => false, ownership: null, fromDetails: new Set() },
  };
}

export function deriveWorkspaceAgentVisibility(input: {
  session: AgentVisibilitySession | undefined;
  workspaceId: string | null | undefined;
}): WorkspaceAgentVisibility {
  const { session } = input;
  const workspaceId = normalizeWorkspaceOpaqueId(input.workspaceId);
  if (!workspaceId || !session) {
    return emptyVisibility();
  }
  const { agents, agentDetails, agentIndex } = session;

  const activeAgentIds = new Set<string>();
  const autoOpenCandidates: Agent[] = [];
  for (const agent of selectWorkspaceBucket(agentIndex, workspaceId)?.values() ?? []) {
    if (!agent.archivedAt) {
      // A background agent stays active so a tab opened by id isn't pruned, but never auto-opens.
      activeAgentIds.add(agent.id);
      if (shouldAutoOpenAgent({ agent, agents, agentDetails })) {
        autoOpenCandidates.push(agent);
      }
    }
  }
  // Tabs open in the order their agents were created, so a workspace's first agent stays first.
  autoOpenCandidates.sort(compareAgentsByCreation);
  const autoOpenAgentIds = new Set<string>();
  for (const agent of autoOpenCandidates) {
    autoOpenAgentIds.add(agent.id);
  }
  return {
    activeAgentIds,
    autoOpenAgentIds,
    foreignAgentIds: foreignAgents(session, workspaceId),
  };
}

function foreignAgents(session: AgentVisibilitySession, workspaceId: string): ForeignAgentIds {
  const { agents, agentDetails, agentIndex } = session;
  const isForeign = (agent: Agent) => {
    const ownerId = normalizeWorkspaceOpaqueId(agent.workspaceId);
    return ownerId !== null && ownerId !== workspaceId;
  };
  const fromDetails = new Set<string>();
  for (const agent of agentDetails.values()) {
    if (!agents.has(agent.id) && isForeign(agent)) {
      fromDetails.add(agent.id);
    }
  }
  return {
    // Answered on demand: listing them would walk every agent on the host.
    has: (agentId) => {
      const agent = agents.get(agentId);
      return agent ? isForeign(agent) : fromDetails.has(agentId);
    },
    ownership: agentIndex.ownership,
    fromDetails,
  };
}

function compareAgentsByCreation(a: Agent, b: Agent): number {
  return a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id);
}

function shouldAutoOpenAgent(input: {
  agent: Agent;
  agents: ReadonlyMap<string, Agent>;
  agentDetails: ReadonlyMap<string, Agent>;
}): boolean {
  const { agent, agents, agentDetails } = input;
  if (agent.background) {
    return false;
  }
  const parentAgent = agent.parentAgentId
    ? (agents.get(agent.parentAgentId) ?? agentDetails.get(agent.parentAgentId))
    : undefined;
  return isWorkspaceRootAgent(agent, parentAgent);
}

interface AgentMapsSnapshot {
  sessions: Record<string, AgentVisibilitySession | undefined>;
}

// Session-store selectors run on every store update. Recompute only when this workspace's agents,
// the host's agent ownership or the fetched details change, and keep the previous result when a
// recompute yields the same answer so the hook's equality check stays O(1).
export function createWorkspaceAgentVisibilitySelector(input: {
  serverId: string;
  workspaceId: string | null | undefined;
}): (state: AgentMapsSnapshot) => WorkspaceAgentVisibility {
  const workspaceId = normalizeWorkspaceOpaqueId(input.workspaceId);
  let previousBucket: ReadonlyMap<string, Agent> | undefined;
  let previousOwnership: object | undefined;
  let previousAgentDetails: ReadonlyMap<string, Agent> | undefined;
  let previousVisibility: WorkspaceAgentVisibility | null = null;

  return (state) => {
    const session = state.sessions[input.serverId];
    const bucket =
      session && workspaceId ? selectWorkspaceBucket(session.agentIndex, workspaceId) : undefined;
    const ownership = session?.agentIndex.ownership;
    const agentDetails = session?.agentDetails;
    if (
      previousVisibility &&
      bucket === previousBucket &&
      ownership === previousOwnership &&
      agentDetails === previousAgentDetails
    ) {
      return previousVisibility;
    }

    const visibility = deriveWorkspaceAgentVisibility({ session, workspaceId });
    previousBucket = bucket;
    previousOwnership = ownership;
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
  terminalsSettled?: boolean;
  knownTerminalIds: Iterable<string>;
  standaloneTerminalIds: Iterable<string>;
  hasActivePendingTerminalCreate: boolean;
  hasActivePendingDraftCreate: boolean;
}): WorkspaceTabSnapshot {
  return {
    agentsHydrated: input.agentsHydrated,
    terminalsHydrated: input.terminalsHydrated,
    ...(input.terminalsSettled !== undefined ? { terminalsSettled: input.terminalsSettled } : {}),
    activeAgentIds: input.agentVisibility.activeAgentIds,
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
      a.foreignAgentIds.ownership === b.foreignAgentIds.ownership &&
      setsEqual(a.foreignAgentIds.fromDetails, b.foreignAgentIds.fromDetails))
  );
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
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
