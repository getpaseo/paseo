import { memo, useMemo } from "react";
import {
  findPaneById,
  selectExplorerSidebarPaneId,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { useWorkspaceRef } from "@/workspace/context";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { useWorkspaceExplorerControls } from "./controls";
import { ExplorerSidebarDock } from "./dock";
import { ExplorerFrame } from "./frame";

export interface WorkspaceExplorerProps {
  /** The screen is focused. */
  isFocused: boolean;
  /** The screen is focused and its panes are not hidden behind a route gate. */
  isPaneFocused: boolean;
  paneFocusSuspended: boolean;
  /** The workspace's tabs, from the screen's one read of the layout. */
  uiTabs: WorkspaceTab[];
}

/** The enclosing workspace's Explorer: its Explorer pane in a sidebar or, on compact, a drawer. */
export const WorkspaceExplorer = memo(function WorkspaceExplorer({
  isFocused,
  isPaneFocused,
  paneFocusSuspended,
  uiTabs,
}: WorkspaceExplorerProps) {
  const { key: workspaceKey } = useWorkspaceRef();
  const layout = useWorkspaceLayoutStore((state) => state.layoutByWorkspace[workspaceKey] ?? null);
  const paneId = useWorkspaceLayoutStore((state) =>
    selectExplorerSidebarPaneId(state, workspaceKey),
  );
  const { dockAction } = useWorkspaceExplorerControls();
  const pane = useMemo(
    () => (layout && paneId ? findPaneById(layout.root, paneId) : null),
    [layout, paneId],
  );
  if (!pane) return null;
  return (
    <ExplorerFrame isWorkspaceActive={isFocused} persistenceKey={workspaceKey}>
      <ExplorerSidebarDock
        pane={pane}
        uiTabs={uiTabs}
        isWorkspaceFocused={isPaneFocused}
        paneFocusSuspended={paneFocusSuspended}
        headerAction={dockAction}
      />
    </ExplorerFrame>
  );
});
