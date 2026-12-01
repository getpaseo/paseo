import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";

export interface FollowTarget {
  serverId: string;
  agentId: string;
}

export type FollowStatus = "working" | "attention" | "ended";

export function getFollowStatus(agent: AgentSnapshotPayload): FollowStatus {
  if (agent.archivedAt || agent.background || agent.status === "closed") return "ended";
  if (agent.pendingPermissions.length > 0 || agent.attentionReason === "permission") {
    return "attention";
  }
  const backgroundRunning = agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count ?? 0;
  if (agent.status === "running" || agent.status === "initializing" || backgroundRunning > 0) {
    return "working";
  }
  return "ended";
}

export function sameTarget(left: FollowTarget | null, right: FollowTarget): boolean {
  return left?.serverId === right.serverId && left.agentId === right.agentId;
}
