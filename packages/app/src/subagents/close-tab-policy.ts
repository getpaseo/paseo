import type { Agent } from "@/stores/session-store";
import { isWorkspaceRootAgent } from "./workspace-root-policy";

export type CloseAgentTabPolicy = { kind: "archive-on-close" } | { kind: "layout-only" };

export function resolveCloseAgentTabPolicy(
  agent:
    | (Parameters<typeof isWorkspaceRootAgent>[0] & Partial<Pick<Agent, "archivedAt">>)
    | null
    | undefined,
  parentAgent?: Pick<Agent, "workspaceId">,
): CloseAgentTabPolicy {
  if (!agent) {
    return { kind: "archive-on-close" };
  }
  if (agent.archivedAt != null) {
    return { kind: "layout-only" };
  }
  if (!isWorkspaceRootAgent(agent, parentAgent)) {
    return { kind: "layout-only" };
  }
  return { kind: "archive-on-close" };
}
