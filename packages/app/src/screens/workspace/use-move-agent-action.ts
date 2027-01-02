import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useHostFeature } from "@/runtime/host-features";
import { useSessionStore, type Agent } from "@/stores/session-store";
import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceTabDescriptor } from "./workspace-tabs-types";

export function canMoveAgent(agent: Agent | null | undefined): boolean {
  return (
    !!agent?.persistence?.sessionId && (agent.provider === "claude" || agent.provider === "codex")
  );
}

export function useMoveAgentAction(
  { serverId }: WorkspaceRef,
  tab: WorkspaceTabDescriptor,
  dismiss: () => void,
  openMoveAgent: (agentId: string) => void,
) {
  const { t } = useTranslation();
  const supported = useHostFeature(serverId, "agentWorkspaceMove");
  const agentId = tab.target.kind === "agent" ? tab.target.agentId : null;
  const eligible = useSessionStore((state) => {
    const agent = agentId ? state.sessions[serverId]?.agents.get(agentId) : null;
    return canMoveAgent(agent);
  });
  return useMemo(
    () =>
      supported && eligible && agentId
        ? {
            label: t("workspace.tabs.menu.moveAgent"),
            onSelect: () => {
              dismiss();
              openMoveAgent(agentId);
            },
          }
        : undefined,
    [supported, eligible, agentId, t, dismiss, openMoveAgent],
  );
}
