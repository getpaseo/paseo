import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import type { Agent } from "@/stores/session-store";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";

type WorkspaceAgent = Pick<Agent, "serverId" | "workspaceId" | "parentAgentId" | "labels">;

export function isWorkspaceRootAgent(
  agent: WorkspaceAgent,
  parentAgent: Pick<Agent, "workspaceId"> | undefined,
): boolean {
  if (!agent.parentAgentId) return true;
  const parentAddress = getParentAddressFromLabels(agent.labels, agent.serverId);
  if (parentAddress && parentAddress.serverId !== agent.serverId) return true;
  if (!parentAgent) return true;
  const ws = normalizeWorkspaceOpaqueId(agent.workspaceId);
  const parentWs = normalizeWorkspaceOpaqueId(parentAgent.workspaceId);
  return Boolean(ws && parentWs && ws !== parentWs);
}
