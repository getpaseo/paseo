import { useCallback } from "react";
import { create } from "zustand";
import { useHostFeature } from "@/runtime/host-features";
import { selectWorkspaceBucket } from "@/stores/session-agent-index";
import { useSessionStore } from "@/stores/session-store";
import { workspaceRef, type WorkspaceRef } from "@/workspace/ref";
import { isMovableAgent } from "./move-agent-candidates";
import { MoveAgentSheet } from "./move-agent-sheet";

const useSidebarMoveTarget = create<{ workspace: WorkspaceRef | null }>(() => ({
  workspace: null,
}));

function closeSheet() {
  useSidebarMoveTarget.setState({ workspace: null });
}

/** The sidebar row's Move action, or undefined when the workspace has nothing to move. */
export function useSidebarMoveAgent(serverId?: string, workspaceId?: string) {
  const supported = useHostFeature(serverId, "agentWorkspaceMove");
  const movable = useSessionStore((state) => {
    if (!supported || !serverId || !workspaceId) return false;
    const index = state.sessions[serverId]?.agentIndex;
    const bucket = index && selectWorkspaceBucket(index, workspaceId);
    return !!bucket && Array.from(bucket.values()).some(isMovableAgent);
  });
  const open = useCallback(() => {
    if (!serverId || !workspaceId) return;
    useSidebarMoveTarget.setState({ workspace: workspaceRef(serverId, workspaceId) });
  }, [serverId, workspaceId]);
  return movable ? open : undefined;
}

export function SidebarMoveAgentHost() {
  const workspace = useSidebarMoveTarget((state) => state.workspace);
  return workspace ? (
    <MoveAgentSheet key={workspace.key} workspace={workspace} onClose={closeSheet} />
  ) : null;
}
