import { PluginWorkspaceUnavailableError } from "@getpaseo/plugin/client";
import { getFocusedWorkspaceSelection } from "@/navigation/workspace-route-navigation";
import { selectWorkspace } from "@/stores/session-store-hooks/selectors";
import { useSessionStore } from "@/stores/session-store";
import {
  collectAllTabs,
  createWorkspaceLayoutWithExplorerSidebar,
  findPaneContainingTab,
  selectExplorerSidebarPaneId,
  useWorkspaceLayoutStore,
  type SheetTab,
  type WorkspaceLayout,
} from "@/stores/workspace-layout-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import type { AppOverlays } from "@/workspace-tabs/navigation";
import { parseWorkspaceRef, type WorkspaceRef } from "@/workspace/ref";

/** A workspace this client knows, ready to be read and arranged. */
export interface Workspace extends WorkspaceRef {
  directory: string | null;
}

/** Null until the session knows the workspace and the stored layouts have loaded. */
export function findWorkspace(serverId: string, workspaceId: string): Workspace | null {
  if (!useWorkspaceLayoutStore.persist.hasHydrated()) return null;
  const descriptor = selectWorkspace(useSessionStore.getState(), serverId, workspaceId);
  if (!descriptor) return null;
  const ref = parseWorkspaceRef({ serverId, workspaceId: descriptor.id });
  if (!ref) return null;
  return {
    serverId: ref.serverId,
    workspaceId: ref.workspaceId,
    key: ref.key,
    directory: descriptor.workspaceDirectory || null,
  };
}

export function requireWorkspace(serverId: string, workspaceId: string): Workspace {
  const workspace = findWorkspace(serverId, workspaceId);
  if (!workspace) throw new PluginWorkspaceUnavailableError();
  return workspace;
}

// One instance, so a workspace nobody has laid out yet reads the same ids every time.
const UNTOUCHED_LAYOUT = createWorkspaceLayoutWithExplorerSidebar();

export function readLayout(workspace: Workspace): WorkspaceLayout {
  return useWorkspaceLayoutStore.getState().layoutByWorkspace[workspace.key] ?? UNTOUCHED_LAYOUT;
}

export function readExplorerPaneId(workspace: Workspace): string | null {
  return selectExplorerSidebarPaneId(useWorkspaceLayoutStore.getState(), workspace.key);
}

/** Tabs shown over the workspace instead of in a pane, bottom first. */
export function readSheets(workspace: Workspace): readonly SheetTab[] {
  return useWorkspaceLayoutStore.getState().sheetsByWorkspace[workspace.key] ?? [];
}

export interface OpenTab {
  tab: WorkspaceTab;
  /** Null for a tab in a sheet. */
  paneId: string | null;
}

export function listOpenTabs(workspace: Workspace): OpenTab[] {
  const layout = readLayout(workspace);
  const inPanes = collectAllTabs(layout.root).map((tab) => ({
    tab,
    paneId: findPaneContainingTab(layout.root, tab.tabId)?.id ?? null,
  }));
  const inSheets = readSheets(workspace).map((sheet) => ({ tab: sheet.tab, paneId: null }));
  return [...inPanes, ...inSheets];
}

/**
 * The app's overlays follow a command only when its workspace is the one on screen. Another
 * workspace, a screen that is not a workspace, and an app that has not mounted its navigation yet
 * (nothing is drawn) all count as not on screen.
 */
export function appOverlaysFor(workspace: Workspace): AppOverlays {
  const shown = getFocusedWorkspaceSelection();
  const onScreen =
    shown?.serverId === workspace.serverId && shown.workspaceId === workspace.workspaceId;
  return onScreen ? "follow" : "keep";
}

export function isCompactLayout(): boolean {
  return useWorkspaceLayoutStore.getState().layoutMode === "compact";
}

/** Phones and touch tablets render one pane, so placements that need splits mean that pane. */
export function hasSplitPanes(): boolean {
  return useWorkspaceLayoutStore.getState().layoutMode === "split-panes";
}
