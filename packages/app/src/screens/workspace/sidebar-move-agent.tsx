import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { create } from "zustand";
import { useHostFeature } from "@/runtime/host-features";
import { selectWorkspaceBucket } from "@/stores/session-agent-index";
import { useSessionStore } from "@/stores/session-store";
import { workspaceRef, type WorkspaceRef } from "@/workspace/ref";
import { MoveAgentSheet } from "./move-agent-sheet";
import { canMoveAgent } from "./use-move-agent-action";

const useSidebarMoveTarget = create<{
  target: { workspace: WorkspaceRef; agentId: string } | null;
}>(() => ({ target: null }));

function closeSheet() {
  useSidebarMoveTarget.setState({ target: null });
}

export const MOVE_AGENT_PAGE = "sidebar-move-agent";

export function useSidebarMoveAgent(serverId?: string, workspaceId?: string) {
  const { t } = useTranslation();
  const supported = useHostFeature(serverId, "agentWorkspaceMove");
  const agents = useSessionStore((state) => {
    if (!supported || !serverId || !workspaceId) return undefined;
    const index = state.sessions[serverId]?.agentIndex;
    return index && selectWorkspaceBucket(index, workspaceId);
  });

  const open = useCallback(
    (agentId: string) => {
      if (!serverId || !workspaceId) return;
      useSidebarMoveTarget.setState({
        target: { workspace: workspaceRef(serverId, workspaceId), agentId },
      });
    },
    [serverId, workspaceId],
  );

  return useMemo(() => {
    if (!serverId || !workspaceId || !agents) return null;
    const eligible = [...agents.values()].filter(
      (agent) =>
        !agent.archivedAt && !agent.background && !agent.parentAgentId && canMoveAgent(agent),
    );
    if (eligible.length === 0) return null;
    if (eligible.length === 1) {
      const agentId = eligible[0].id;
      return { onSelect: () => open(agentId) };
    }
    return {
      page: {
        id: MOVE_AGENT_PAGE,
        title: t("workspace.tabs.menu.moveAgent"),
        scrollable: true,
        content: eligible.map((agent) => (
          <MoveAgentMenuItem key={agent.id} agentId={agent.id} title={agent.title} open={open} />
        )),
      },
    };
  }, [agents, serverId, workspaceId, t, open]);
}

function MoveAgentMenuItem({
  agentId,
  title,
  open,
}: {
  agentId: string;
  title: string | null;
  open: (agentId: string) => void;
}) {
  const { t } = useTranslation();
  const onSelect = useCallback(() => open(agentId), [open, agentId]);
  return (
    <DropdownMenuItem description={agentId.slice(0, 7)} onSelect={onSelect}>
      {title || t("workspace.tabs.fallback.agent")}
    </DropdownMenuItem>
  );
}

export function SidebarMoveAgentHost() {
  const target = useSidebarMoveTarget((state) => state.target);
  return target ? (
    <MoveAgentSheet key={target.workspace.key} {...target} onClose={closeSheet} />
  ) : null;
}
