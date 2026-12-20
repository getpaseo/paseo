import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SplitLayout, type SplitPaneFrame } from "@/components/split-layout";
import {
  hasMultipleVisiblePanes,
  resolveEffectiveMaximizedPaneId,
  resolveSplitLayoutRoot,
  splitNodeContainsPane,
} from "@/components/split-layout-focus";
import {
  AdaptiveWorkspaceChrome,
  type WorkspaceCompactHeaderTabs,
} from "@/screens/workspace/adaptive-workspace-chrome";
import { PaneHost } from "@/screens/workspace/pane-host";
import { useCenterChromeLayout } from "@/shell-layout/provider";
import {
  collectAllPanes,
  createDefaultLayout,
  resolveMainSplitTree,
  selectExplorerSidebarPaneId,
  useWorkspaceLayoutStore,
  type WorkspaceLayout,
} from "@/stores/workspace-layout-store";
import {
  removeWindowChromeCorner,
  useWindowChromeCorners,
  WindowChromeRegion,
  WindowChromeSafeArea,
} from "@/utils/desktop-window";
import { RenderProfile } from "@/utils/render-profiler";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";

export interface SplitPanesProps {
  layout: WorkspaceLayout;
  isWorkspaceFocused: boolean;
  focusModeEnabled: boolean;
  compact: boolean;
  hideCompactHeader: boolean;
  renderMainHeader: () => ReactNode;
  renderCompactHeader: (paneTabs: WorkspaceCompactHeaderTabs | null) => ReactNode;
}

/**
 * The workspace's main panes as a split layout: which subtree is shown, which pane is maximized,
 * and whether one pane or the column above them carries the workspace header.
 */
export function SplitPanes({
  layout,
  isWorkspaceFocused,
  focusModeEnabled,
  compact,
  hideCompactHeader,
  renderMainHeader,
  renderCompactHeader,
}: SplitPanesProps) {
  const { key: workspaceKey } = useWorkspaceRef();
  const { commands } = useWorkspaceScreenModel();
  const windowChromeCorners = useWindowChromeCorners();
  const [maximizedPane, setMaximizedPane] = useState<{
    workspaceKey: string;
    paneId: string;
  } | null>(null);
  const maximizedPaneId =
    maximizedPane?.workspaceKey === workspaceKey ? maximizedPane.paneId : null;
  const effectiveMaximizedPaneId = resolveEffectiveMaximizedPaneId({
    maximizedPaneId,
    focusModeEnabled,
    compact,
  });
  const explorerSidebarPaneId = useWorkspaceLayoutStore((state) =>
    selectExplorerSidebarPaneId(state, workspaceKey),
  );
  const savedSizes = useWorkspaceLayoutStore((state) => state.splitSizesByWorkspace[workspaceKey]);

  const mainRoot = useMemo(
    () => resolveMainSplitTree(layout.root, explorerSidebarPaneId),
    [layout.root, explorerSidebarPaneId],
  );
  const workspaceHasMultiplePanes = Boolean(mainRoot && hasMultipleVisiblePanes(mainRoot));
  useEffect(() => {
    if (
      maximizedPaneId &&
      (focusModeEnabled ||
        !workspaceHasMultiplePanes ||
        !mainRoot ||
        !splitNodeContainsPane(mainRoot, maximizedPaneId))
    ) {
      setMaximizedPane(null);
    }
  }, [focusModeEnabled, mainRoot, maximizedPaneId, workspaceHasMultiplePanes]);
  const handleTogglePaneMaximized = useCallback(
    (paneId: string) => {
      setMaximizedPane((current) =>
        current?.workspaceKey === workspaceKey && current.paneId === paneId
          ? null
          : { workspaceKey, paneId },
      );
    },
    [workspaceKey],
  );
  const splitRoot = useMemo(
    () =>
      resolveSplitLayoutRoot({
        root: mainRoot ?? createDefaultLayout().root,
        focusedPaneId: layout.focusedPaneId,
        focusModeEnabled,
        compact,
      }),
    [compact, focusModeEnabled, layout.focusedPaneId, mainRoot],
  );
  const explorerPane = explorerSidebarPaneId
    ? collectAllPanes(layout.root).find((pane) => pane.id === explorerSidebarPaneId)
    : null;
  const mainColumnWindowChromeCorners =
    !compact && !focusModeEnabled && explorerPane && !explorerPane.hidden
      ? removeWindowChromeCorner(windowChromeCorners, "top-right")
      : windowChromeCorners;
  const centerChrome = useCenterChromeLayout();
  const rootAvailableWidth = focusModeEnabled ? centerChrome.tabRailWidth : centerChrome.width;
  const panesShareWorkspaceHeader = hasMultipleVisiblePanes(splitRoot.root);
  const sharedCompactHeader = useMemo(
    () => (panesShareWorkspaceHeader ? renderCompactHeader(null) : null),
    [panesShareWorkspaceHeader, renderCompactHeader],
  );
  const renderPane = useCallback(
    (paneId: string, { availableWidth }: SplitPaneFrame) => (
      <PaneHost
        presentation="split"
        paneId={paneId}
        isWorkspaceFocused={isWorkspaceFocused}
        focusModeEnabled={focusModeEnabled}
        compact={compact}
        hideCompactHeader={hideCompactHeader}
        ownsWorkspaceHeader={!panesShareWorkspaceHeader}
        renderMainHeader={renderMainHeader}
        renderCompactHeader={renderCompactHeader}
        availableWidth={availableWidth}
        maximized={paneId === effectiveMaximizedPaneId}
        canMaximize={workspaceHasMultiplePanes}
        onToggleMaximized={handleTogglePaneMaximized}
      />
    ),
    [
      isWorkspaceFocused,
      focusModeEnabled,
      compact,
      hideCompactHeader,
      panesShareWorkspaceHeader,
      renderMainHeader,
      renderCompactHeader,
      effectiveMaximizedPaneId,
      workspaceHasMultiplePanes,
      handleTogglePaneMaximized,
    ],
  );

  return (
    <RenderProfile id="SplitContainer">
      <View style={styles.workspaceShell}>
        <WindowChromeRegion corners={mainColumnWindowChromeCorners}>
          <View style={styles.mainColumn}>
            {panesShareWorkspaceHeader ? (
              <AdaptiveWorkspaceChrome compactHeader={sharedCompactHeader}>
                {renderMainHeader()}
              </AdaptiveWorkspaceChrome>
            ) : null}
            {splitRoot.usesFallbackStrip && <WindowChromeSafeArea placement="below" />}
            <SplitLayout
              root={splitRoot.root}
              savedSizes={savedSizes}
              maximizedPaneId={effectiveMaximizedPaneId}
              windowChromeCorners={
                splitRoot.usesFallbackStrip || panesShareWorkspaceHeader
                  ? "none"
                  : windowChromeCorners
              }
              availableWidth={rootAvailableWidth}
              renderPane={renderPane}
              onResize={commands.panes.resize}
            />
          </View>
        </WindowChromeRegion>
      </View>
    </RenderProfile>
  );
}

const styles = StyleSheet.create(() => ({
  workspaceShell: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    flexDirection: "row",
  },
  mainColumn: {
    flex: 1,
    flexShrink: 1,
    minWidth: 0,
    minHeight: 0,
  },
}));
