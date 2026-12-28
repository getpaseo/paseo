// Store reads the screen and its sync, gate and dialog parts all need, so each derives them one way.
import { useMemo } from "react";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import {
  collectAllTabs,
  useWorkspaceLayoutStore,
  type WorkspaceLayout,
} from "@/stores/workspace-layout-store";
import { useWorkspaceArchiveUndoRunning } from "@/workspace/archive-undo";
import type { WorkspaceRef } from "@/workspace/ref";
import {
  createWorkspaceAgentVisibilitySelector,
  workspaceAgentVisibilityEqual,
} from "@/workspace-tabs/agent-visibility";
import type { WorkspaceTab } from "@/workspace-tabs/model";

const EMPTY_UI_TABS: WorkspaceTab[] = [];
const EMPTY_WORKSPACE_SCRIPTS: WorkspaceDescriptor["scripts"] = [];

export function getWorkspaceDirectory(
  descriptor: WorkspaceDescriptor | null | undefined,
): string | null {
  return descriptor?.workspaceDirectory || null;
}

export function isWorkspaceDirectoryMissing(
  descriptor: WorkspaceDescriptor | null | undefined,
): boolean {
  return Boolean(descriptor) && !getWorkspaceDirectory(descriptor);
}

export function getWorkspaceScripts(
  descriptor: WorkspaceDescriptor | null | undefined,
): WorkspaceDescriptor["scripts"] {
  return descriptor?.scripts ?? EMPTY_WORKSPACE_SCRIPTS;
}

export interface WorkspaceLayoutTabs {
  workspaceLayout: WorkspaceLayout | null;
  uiTabs: WorkspaceTab[];
}

/**
 * The workspace's persisted pane layout and the tabs in it. The screen reads it once and passes it
 * on, so one layout change flattens the tab tree once.
 */
export function useWorkspaceLayoutTabs(workspaceKey: string): WorkspaceLayoutTabs {
  const workspaceLayout = useWorkspaceLayoutStore(
    (state) => state.layoutByWorkspace[workspaceKey] ?? null,
  );
  const uiTabs = useMemo(
    () => (workspaceLayout ? collectAllTabs(workspaceLayout.root) : EMPTY_UI_TABS),
    [workspaceLayout],
  );
  return useMemo(() => ({ workspaceLayout, uiTabs }), [workspaceLayout, uiTabs]);
}

export function useWorkspaceAgentVisibility(workspace: WorkspaceRef) {
  const { serverId, workspaceId } = workspace;
  const selectVisibility = useMemo(
    () => createWorkspaceAgentVisibilitySelector({ serverId, workspaceId }),
    [serverId, workspaceId],
  );
  return useStoreWithEqualityFn(useSessionStore, selectVisibility, workspaceAgentVisibilityEqual);
}

export function useHasHydratedAgents(serverId: string): boolean {
  return useSessionStore((state) => state.sessions[serverId]?.hasHydratedAgents ?? false);
}

/**
 * Whether tabs may be reconciled against the host's agents. An undo puts the row back before the
 * host restores its agents, so their tabs stay until it settles.
 */
export function useAgentsHydratedForTabs(workspace: WorkspaceRef): boolean {
  const { serverId, workspaceId } = workspace;
  const hasHydratedAgents = useHasHydratedAgents(serverId);
  const isArchiveUndoRunning = useWorkspaceArchiveUndoRunning({ serverId, workspaceId });
  return hasHydratedAgents && !isArchiveUndoRunning;
}
