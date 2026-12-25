import { isWorkspaceArchiveUndoPending } from "@/contexts/session-workspace-upserts";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { WorkspaceRef } from "@/workspace/ref";
import {
  buildWorkspaceTabSnapshot,
  createWorkspaceAgentVisibilitySelector,
} from "./agent-visibility";

/**
 * Opens the agents of a workspace that has no saved tabs yet, before its screen mounts. The screen
 * reconciles its tabs only after its first commit, so without this a first visit mounts the
 * tabless screen, then throws its header and composer away to mount them again with the chat.
 * The screen still owns reconciliation, and adds the terminals once the host has listed them.
 */
export function openFirstVisitTabs(workspace: WorkspaceRef): void {
  const layouts = useWorkspaceLayoutStore.getState();
  if (layouts.layoutByWorkspace[workspace.key]) return;
  // A tab waiting to open goes in first. The screen opens it, then adds the agents beside it.
  if (layouts.pendingOpenByWorkspace[workspace.key]) return;
  // The undone workspace is listed again before the host has restored its agents.
  if (isWorkspaceArchiveUndoPending(workspace)) return;

  const sessions = useSessionStore.getState();
  layouts.reconcileTabs(
    workspace.key,
    buildWorkspaceTabSnapshot({
      agentVisibility: createWorkspaceAgentVisibilitySelector(workspace)(sessions),
      agentsHydrated: sessions.sessions[workspace.serverId]?.hasHydratedAgents ?? false,
      terminalsHydrated: false,
      terminalsSettled: false,
      knownTerminalIds: [],
      standaloneTerminalIds: [],
      hasActivePendingTerminalCreate: false,
      hasActivePendingDraftCreate: false,
    }),
  );
}
