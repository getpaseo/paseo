import type { AgentAddress } from "@getpaseo/protocol/addresses";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import type { Agent } from "@/stores/session-store";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";

type AgentBuckets = ReadonlyMap<string, ReadonlyMap<string, Agent>>;

/**
 * One host's `agents` map, grouped the two ways a mounting workspace reads it, so neither read
 * scans every agent on every host. Archived and background agents are included; readers filter.
 *
 * A bucket keeps its identity until one of its agents changes, so a reader can compare buckets to
 * learn whether anything it shows changed.
 */
export interface SessionAgentIndex {
  byWorkspaceId: AgentBuckets;
  subagentsByParent: AgentBuckets;
  /** Replaced when an agent is added, removed or moved to another workspace. */
  ownership: object;
}

export function createSessionAgentIndex(): SessionAgentIndex {
  return { byWorkspaceId: new Map(), subagentsByParent: new Map(), ownership: {} };
}

/** The agents of one workspace on this host. `workspaceId` is already normalized. */
export function selectWorkspaceBucket(
  index: SessionAgentIndex,
  workspaceId: string,
): ReadonlyMap<string, Agent> | undefined {
  return index.byWorkspaceId.get(workspaceId);
}

/** This host's direct subagents of `parent`, which may live on another host. */
export function selectSubagentBucket(
  index: SessionAgentIndex,
  parent: AgentAddress,
): ReadonlyMap<string, Agent> | undefined {
  return index.subagentsByParent.get(parentKey(parent));
}

export interface IndexedAgents {
  agents: ReadonlyMap<string, Agent>;
  agentIndex: SessionAgentIndex;
}

export interface AgentChange {
  agent: Agent;
  /** Absent when the agent was added. */
  previous: Agent | undefined;
}

/**
 * The agents added or replaced between two states of one host. Only looks inside the workspaces
 * where something changed.
 */
export function listChangedAgents(
  next: IndexedAgents,
  previous: IndexedAgents | undefined,
): AgentChange[] {
  const changes: AgentChange[] = [];
  for (const [workspaceId, bucket] of next.agentIndex.byWorkspaceId) {
    if (bucket === previous?.agentIndex.byWorkspaceId.get(workspaceId)) continue;
    for (const [agentId, agent] of bucket) {
      const old = previous?.agents.get(agentId);
      if (old !== agent) changes.push({ agent, previous: old });
    }
  }
  return changes;
}

/**
 * The index of `next`, given the index of `previous`. Costs one identity comparison per agent and
 * copies only the buckets that changed.
 */
export function updateSessionAgentIndex(input: {
  index: SessionAgentIndex;
  serverId: string;
  previous: ReadonlyMap<string, Agent>;
  next: ReadonlyMap<string, Agent>;
}): SessionAgentIndex {
  const { index, serverId, previous, next } = input;
  if (previous === next) return index;

  const workspaces = editBuckets(index.byWorkspaceId);
  const parents = editBuckets(index.subagentsByParent);
  let ownershipChanged = false;
  let added = 0;

  for (const [agentId, agent] of next) {
    const old = previous.get(agentId);
    if (old === agent) continue;
    if (!old) added += 1;
    if (workspaces.move(agentId, old && workspaceKey(old), workspaceKey(agent), agent)) {
      ownershipChanged = true;
    }
    parents.move(agentId, old && subagentKey(old, serverId), subagentKey(agent, serverId), agent);
  }

  if (next.size - added < previous.size) {
    for (const [agentId, old] of previous) {
      if (next.has(agentId)) continue;
      workspaces.move(agentId, workspaceKey(old), undefined, old);
      parents.move(agentId, subagentKey(old, serverId), undefined, old);
      ownershipChanged = true;
    }
  }

  const byWorkspaceId = workspaces.result();
  const subagentsByParent = parents.result();
  if (byWorkspaceId === index.byWorkspaceId && subagentsByParent === index.subagentsByParent) {
    return index;
  }
  return {
    byWorkspaceId,
    subagentsByParent,
    ownership: ownershipChanged ? {} : index.ownership,
  };
}

/** Agents with no workspace share the empty key. */
function workspaceKey(agent: Agent): string {
  return normalizeWorkspaceOpaqueId(agent.workspaceId) ?? "";
}

function parentKey(parent: AgentAddress): string {
  return `${parent.serverId}\0${parent.agentId}`;
}

function subagentKey(agent: Agent, serverId: string): string | undefined {
  const parent = getParentAddressFromLabels(agent.labels, serverId);
  return parent ? parentKey(parent) : undefined;
}

/** Copy-on-write edits: the source map and its untouched buckets are returned as they are. */
function editBuckets(source: AgentBuckets) {
  let buckets: Map<string, ReadonlyMap<string, Agent>> | null = null;
  const owned = new Map<string, Map<string, Agent>>();

  function bucketFor(key: string): Map<string, Agent> {
    const existing = owned.get(key);
    if (existing) return existing;
    buckets ??= new Map(source);
    const copy = new Map(buckets.get(key));
    owned.set(key, copy);
    buckets.set(key, copy);
    return copy;
  }

  return {
    /** Puts the agent under `to`, out of `from`. Returns whether its key changed. */
    move(agentId: string, from: string | undefined, to: string | undefined, agent: Agent): boolean {
      if (from !== undefined && from !== to) {
        const bucket = bucketFor(from);
        bucket.delete(agentId);
        if (bucket.size === 0) {
          buckets?.delete(from);
          owned.delete(from);
        }
      }
      if (to !== undefined) bucketFor(to).set(agentId, agent);
      return from !== to;
    },
    result(): AgentBuckets {
      return buckets ?? source;
    },
  };
}
