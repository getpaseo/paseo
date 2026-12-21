import { memo, useMemo, useRef, type ReactNode } from "react";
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
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { ExplorerSidebarDock } from "./dock";
import { ExplorerFrame } from "./frame";

type ExplorerPane = NonNullable<ReturnType<typeof findPaneById>>;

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

interface ExplorerSnapshot {
  workspaceKey: string;
  isFocused: boolean;
  isPaneFocused: boolean;
  paneFocusSuspended: boolean;
  pane: ExplorerPane;
  uiTabs: WorkspaceTab[];
  headerAction: ReactNode;
}

const MemoExplorerFrameBody = memo(function MemoExplorerFrameBody({
  snapshot,
}: {
  snapshot: ExplorerSnapshot;
}) {
  return (
    <ExplorerFrame isWorkspaceActive={snapshot.isFocused} persistenceKey={snapshot.workspaceKey}>
      <ExplorerSidebarDock
        key={snapshot.workspaceKey}
        pane={snapshot.pane}
        uiTabs={snapshot.uiTabs}
        isWorkspaceFocused={snapshot.isPaneFocused}
        paneFocusSuspended={snapshot.paneFocusSuspended}
        headerAction={snapshot.headerAction}
      />
    </ExplorerFrame>
  );
});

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
  const frozenSnapshotRef = useRef<ExplorerSnapshot | null>(null);
  const liveSnapshot = useMemo<ExplorerSnapshot | null>(
    () =>
      pane
        ? {
            workspaceKey,
            isFocused,
            isPaneFocused,
            paneFocusSuspended,
            pane,
            uiTabs,
            headerAction,
          }
        : null,
    [workspaceKey, isFocused, isPaneFocused, paneFocusSuspended, pane, uiTabs, headerAction],
  );
  if (!freezeHiddenExplorer) {
    frozenSnapshotRef.current = liveSnapshot;
  }
  const snapshot = freezeHiddenExplorer ? frozenSnapshotRef.current : liveSnapshot;
  if (!snapshot) return null;
  return <MemoExplorerFrameBody snapshot={snapshot} />;
});
