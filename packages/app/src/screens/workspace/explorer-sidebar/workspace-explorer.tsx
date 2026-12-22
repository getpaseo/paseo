import { memo, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative } from "@/constants/platform";
import { useIsWorkspaceSwitchActive } from "@/mobile-panels/switch-cover";
import type { WorkspaceLayoutTabs } from "@/screens/workspace/workspace-selectors";
import {
  findPaneById,
  selectExplorerSidebarPaneId,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { useWorkspaceRef } from "@/workspace/context";
import { ExplorerSidebarDock } from "./dock";
import { ExplorerFrame } from "./frame";

export interface WorkspaceExplorerProps {
  /** The screen is focused. */
  isFocused: boolean;
  /** The screen is focused and its panes are not hidden behind a route gate. */
  isPaneFocused: boolean;
  paneFocusSuspended: boolean;
  /** The screen's one read of the layout, so the Explorer pane and its tabs cannot disagree. */
  layoutTabs: WorkspaceLayoutTabs;
  /** The Explorer's slot from `useWorkspaceExplorerControls`. */
  headerAction: ReactNode;
}

/** The enclosing workspace's Explorer: its Explorer pane in a sidebar or, on compact, a drawer. */
export const WorkspaceExplorer = memo(function WorkspaceExplorer({
  isFocused,
  isPaneFocused,
  paneFocusSuspended,
  layoutTabs,
  headerAction,
}: WorkspaceExplorerProps) {
  const { key: workspaceKey } = useWorkspaceRef();
  const isCompact = useIsCompactFormFactor();
  const isSwitchActive = useIsWorkspaceSwitchActive();
  const freezeHiddenExplorer = isNative && isCompact && isSwitchActive;
  const { workspaceLayout: layout, uiTabs } = layoutTabs;
  const paneId = useWorkspaceLayoutStore((state) =>
    selectExplorerSidebarPaneId(state, workspaceKey),
  );
  const pane = useMemo(
    () => (layout && paneId ? findPaneById(layout.root, paneId) : null),
    [layout, paneId],
  );
  const committedContentRef = useRef<ReactNode>(null);
  const liveContent = pane ? (
    <ExplorerFrame isWorkspaceActive={isFocused} persistenceKey={workspaceKey}>
      <ExplorerSidebarDock
        key={workspaceKey}
        pane={pane}
        uiTabs={uiTabs}
        isWorkspaceFocused={isPaneFocused}
        paneFocusSuspended={paneFocusSuspended}
        headerAction={headerAction}
      />
    </ExplorerFrame>
  ) : null;
  useLayoutEffect(() => {
    if (!freezeHiddenExplorer) {
      committedContentRef.current = liveContent;
    }
  });
  return freezeHiddenExplorer ? committedContentRef.current : liveContent;
});
