import { useMemo } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  FloatingPanelPortalHost,
  FloatingPanelPortalHostNameProvider,
} from "@/components/ui/floating-panel-portal";
import { WorkspaceTabDragScope } from "@/components/workspace-tab-drag-scope";
import type { InlinePathTarget } from "@/assistant-file-links";
import {
  useWorkspaceExplorerControls,
  WorkspaceExplorer,
} from "@/screens/workspace/explorer-sidebar";
import { WorkspaceMarkdownLinks } from "@/screens/workspace/markdown-links";
import { useDesktopFocusMode } from "@/screens/workspace/use-desktop-focus-mode";
import type { WorkspaceScreenState } from "@/screens/workspace/use-workspace-screen-state";
import { WorkspaceDialogs } from "@/screens/workspace/workspace-dialogs";
import {
  selectExplorerSidebarPaneId,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { RenderProfile } from "@/utils/render-profiler";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import type { OpenFileDisposition } from "@/workspace/file-open";
import type { NewTabLauncher } from "@/workspace-tabs/launcher";
import { WorkspacePanelSurface } from "./panel-surface";
import { WorkspaceToastChromeSlot } from "./toast-chrome-slot";
import { WorkspaceCenter } from "./workspace-center";

const FLOATING_PANEL_PORTAL_HOST_PREFIX = "workspace-floating-panels";

export interface WorkspaceShellProps {
  slotKey: string;
  screen: WorkspaceScreenState;
  isFocused: boolean;
  onOpenMarkdownFile: (target: InlinePathTarget, disposition: OpenFileDisposition) => void;
}

/**
 * The workspace's content: the center column and the Explorer beside it, inside what their panels
 * share, then the dialogs.
 */
export function WorkspaceShell({
  slotKey,
  screen,
  isFocused,
  onOpenMarkdownFile,
}: WorkspaceShellProps) {
  const workspace = useWorkspaceRef();
  const { commands } = useWorkspaceScreenModel();
  const desktopFocusModeEnabled = useDesktopFocusMode();
  const explorerControls = useWorkspaceExplorerControls();
  const explorerSidebarPaneId = useWorkspaceLayoutStore((state) =>
    selectExplorerSidebarPaneId(state, workspace.key),
  );
  const { gate, layoutTabs, hasPullRequest, isTerminalCreateActive } = screen;
  const { isGitCheckout } = screen.headerFields;
  const showCreateBrowserTab = commands.create.isBrowserSupported();
  const launcher = useMemo<NewTabLauncher>(
    () => ({
      showChanges: isGitCheckout,
      showPullRequest: hasPullRequest,
      showBrowser: showCreateBrowserTab,
      terminalDisabled: isTerminalCreateActive,
      launch: commands.create.launch,
    }),
    [commands, isTerminalCreateActive, hasPullRequest, isGitCheckout, showCreateBrowserTab],
  );
  // Named by slot: a rebound screen keeps its composer mounted, and the panels it anchored there.
  const portalHostName = `${FLOATING_PANEL_PORTAL_HOST_PREFIX}:${slotKey}`;

  return (
    <WorkspaceMarkdownLinks onOpenWorkspaceFile={onOpenMarkdownFile}>
      <RenderProfile id="WorkspaceScreenContent">
        <View style={styles.container} testID="workspace-shell">
          <WorkspaceToastChromeSlot active={isFocused} focusMode={desktopFocusModeEnabled} />
          <WorkspacePanelSurface launcher={launcher} uiTabs={layoutTabs.uiTabs}>
            <FloatingPanelPortalHostNameProvider hostName={portalHostName}>
              <WorkspaceTabDragScope
                layout={layoutTabs.workspaceLayout}
                explorerSidebarPaneId={explorerSidebarPaneId}
                allowCrossPane={screen.layoutMode === "split-panes"}
                workspace={workspace}
                uiTabs={layoutTabs.uiTabs}
                onMoveTabToPane={commands.panes.moveTab}
                onReorderTabsInPane={commands.tabs.reorder}
                onSplitPane={commands.panes.split}
              >
                {explorerControls.titlebarAction}
                <WorkspaceCenter
                  screen={screen}
                  isFocused={isFocused}
                  explorerControls={explorerControls}
                />
                <WorkspaceExplorer
                  isFocused={isFocused}
                  isPaneFocused={gate.isPaneRouteFocused}
                  paneFocusSuspended={gate.paneFocusSuspended}
                  layoutTabs={layoutTabs}
                  headerAction={explorerControls.dockAction}
                />
              </WorkspaceTabDragScope>
            </FloatingPanelPortalHostNameProvider>
            {/* A portal host registers its name when it mounts. */}
            <FloatingPanelPortalHost name={portalHostName} />
          </WorkspacePanelSurface>
          <WorkspaceDialogs key={workspace.key} visible={isFocused} />
        </View>
      </RenderProfile>
    </WorkspaceMarkdownLinks>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    backgroundColor: theme.colors.surfaceWorkspace,
  },
}));
