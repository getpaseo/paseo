import type { Agent } from "@/stores/session-store";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";

type AgentMap = ReadonlyMap<string, Agent>;
type ParentIndex = Map<string, Set<string>>;

const indexes = new WeakMap<AgentMap, Map<string, ParentIndex>>();

function parentKey(serverId: string, agentId: string): string {
  return JSON.stringify([serverId, agentId]);
}

function agentParentKey(agent: Agent | undefined, serverId: string): string | undefined {
  if (!agent || agent.archivedAt || agent.background) return;
  const parent = getParentAddressFromLabels(agent.labels, serverId);
  if (parent) return parentKey(parent.serverId, parent.agentId);
}

function cacheIndex(agents: AgentMap, serverId: string, index: ParentIndex): void {
  const cached = indexes.get(agents) ?? new Map();
  cached.set(serverId, index);
  indexes.set(agents, cached);
}

export function managedSubagentIds(
  agents: AgentMap,
  serverId: string,
  parentServerId: string,
  parentAgentId: string,
): ReadonlySet<string> | undefined {
  let index = indexes.get(agents)?.get(serverId);
  if (!index) {
    index = new Map();
    for (const [id, agent] of agents) {
      const parent = agentParentKey(agent, serverId);
      if (parent === undefined) continue;
      const ids = index.get(parent);
      if (ids) ids.add(id);
      else index.set(parent, new Set([id]));
    }
    cacheIndex(agents, serverId, index);
  }
  return index.get(parentKey(parentServerId, parentAgentId));
}

export function inheritManagedSubagentIndex(
  previous: AgentMap,
  next: AgentMap,
  serverId: string,
  id: string,
): void {
  const index = indexes.get(previous)?.get(serverId);
  if (!index || previous === next) return;
  const oldParent = agentParentKey(previous.get(id), serverId);
  const newParent = agentParentKey(next.get(id), serverId);
  if (oldParent === newParent) {
    cacheIndex(next, serverId, index);
    return;
  }
  // A moved or unhidden child keeps its original map position among timestamp ties.
  if (newParent !== undefined && previous.has(id)) return;
  const changed = new Map(index);
  if (oldParent !== undefined) {
    const ids = new Set(index.get(oldParent));
    ids.delete(id);
    if (ids.size > 0) changed.set(oldParent, ids);
    else changed.delete(oldParent);
  }
  if (newParent !== undefined) {
    changed.set(newParent, new Set(index.get(newParent)).add(id));
  }
  cacheIndex(next, serverId, changed);
}
