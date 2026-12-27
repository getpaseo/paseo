import { useMemo } from "react";
import { MIN_EXPLORER_SIDEBAR_WIDTH } from "@/components/explorer-sidebar-layout";
import { useExplorerActivePanelMinWidth } from "@/screens/workspace/explorer-sidebar/active-panel-min-width";
import { usePresentedWorkspace } from "@/screens/workspace/presented-workspace";
import {
  collectAllTabs,
  findPaneById,
  selectExplorerSidebarPaneId,
  selectIsExplorerSidebarVisible,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";

const DEFAULT_EXPLORER_PREFERRED_WIDTH = 320;
const EMPTY_EXPLORER_TABS: WorkspaceTab[] = [];

export interface ActiveWorkspaceExplorerIntent {
  readonly open: boolean;
  readonly preferredWidth: number;
  readonly minWidth: number;
}

/**
 * Single owner deriving the active workspace's trailing Explorer intent (open state, preferred
 * width, and active panel `minWidth`) for `ShellLayoutProvider`. `ExplorerFrame` consumes the
 * solved `trailing` geometry directly without re-deriving these inputs.
 *
 * The active workspace here is the one on screen, not the route's: the room reserved for its
 * Explorer has to change in the same commit as its chat.
 */
export function useActiveWorkspaceExplorerIntent(input: {
  enabled: boolean;
}): ActiveWorkspaceExplorerIntent {
  const activeWorkspace = usePresentedWorkspace({ enabled: input.enabled });
  const activeWorkspaceKey = activeWorkspace?.key ?? null;
  const open = useWorkspaceLayoutStore((state) =>
    input.enabled && activeWorkspaceKey
      ? selectIsExplorerSidebarVisible(state, activeWorkspaceKey)
      : false,
  );
  const preferredWidth = useWorkspaceLayoutStore(
    (state) =>
      (activeWorkspaceKey
        ? state.explorerSidebarWidthByWorkspace[activeWorkspaceKey]
        : undefined) ?? DEFAULT_EXPLORER_PREFERRED_WIDTH,
  );
  const activeWorkspaceLayout = useWorkspaceLayoutStore((state) =>
    open && activeWorkspaceKey ? (state.layoutByWorkspace[activeWorkspaceKey] ?? null) : null,
  );
  const activeExplorerPaneId = useWorkspaceLayoutStore((state) =>
    open && activeWorkspaceKey ? selectExplorerSidebarPaneId(state, activeWorkspaceKey) : null,
  );
  const activeExplorerPane = useMemo(
    () =>
      activeWorkspaceLayout && activeExplorerPaneId
        ? findPaneById(activeWorkspaceLayout.root, activeExplorerPaneId)
        : null,
    [activeExplorerPaneId, activeWorkspaceLayout],
  );
  const activeExplorerTabs = useMemo(
    () =>
      activeWorkspaceLayout ? collectAllTabs(activeWorkspaceLayout.root) : EMPTY_EXPLORER_TABS,
    [activeWorkspaceLayout],
  );
  const minWidth =
    useExplorerActivePanelMinWidth({
      workspace: activeWorkspace,
      pane: activeExplorerPane,
      tabs: activeExplorerTabs,
    }) ?? MIN_EXPLORER_SIDEBAR_WIDTH;

  return { open, preferredWidth, minWidth };
}
