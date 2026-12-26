import { useMemo, type ReactNode } from "react";
import { View } from "react-native";
import { useWorkspaceTabDrag } from "@/components/workspace-tab-drag-context";
import { StyleSheet } from "react-native-unistyles";
import { useSidebarSurfaceStyles } from "@/components/sidebar-surface";
import { RetainedPanel } from "@/components/retained-panel";
import { TitlebarDragSurface } from "@/components/desktop/titlebar-drag-surface";
import { WorkspacePanelHost } from "@/screens/workspace/pane-host";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import { WorkspaceTabs } from "@/screens/workspace/tabs";
import type { SplitPane } from "@/stores/workspace-layout-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { controlSizingForLayout, ICON_BUTTON_SIZES } from "@/components/ui/control-geometry";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useTrailingRegionLayout } from "@/shell-layout/provider";
import { SPACING } from "@/styles/theme";
import { WindowChromeRegion, WindowChromeSafeArea } from "@/utils/desktop-window";
import { useWorkspaceRef } from "@/workspace/context";

interface ExplorerSidebarDockProps {
  pane: SplitPane;
  uiTabs: WorkspaceTab[];
  isWorkspaceFocused: boolean;
  paneFocusSuspended: boolean;
  headerAction?: ReactNode;
}

/** A dock shell over the shared panel host. It owns no workspace-pane capabilities. */
export function ExplorerSidebarDock({
  pane,
  uiTabs,
  isWorkspaceFocused,
  paneFocusSuspended,
  headerAction,
}: ExplorerSidebarDockProps) {
  const workspace = useWorkspaceRef();
  const { activeDragTabId, tabDropPreview, externalDndContext } = useWorkspaceTabDrag();
  const isCompact = useIsCompactFormFactor();
  const trailing = useTrailingRegionLayout();
  const headerActionWidth = headerAction
    ? ICON_BUTTON_SIZES.large[controlSizingForLayout(isCompact)] + SPACING[1]
    : 0;
  const explorerTabRailWidth = Math.max(0, trailing.tabRailWidth - headerActionWidth);
  const paneState = useMemo(() => deriveWorkspacePaneState({ pane, tabs: uiTabs }), [pane, uiTabs]);
  const tabs = useMemo(() => paneState.tabs.map((tab) => tab.descriptor), [paneState.tabs]);
  const activeTabId = paneState.activeTabId;
  const surfaceStyles = useSidebarSurfaceStyles();
  return (
    <RetainedPanel active>
      <WindowChromeRegion corners="top-right">
        <View style={[styles.dock, surfaceStyles.base]} testID="workspace-explorer-sidebar">
          <TitlebarDragSurface style={styles.tabRailDragSurface}>
            <WindowChromeSafeArea placement="inline" style={[styles.tabRail, surfaceStyles.base]}>
              <View style={styles.tabRow}>
                <WorkspaceTabs
                  host="explorer"
                  launchPurpose="supporting"
                  isFocused={isWorkspaceFocused}
                  focusModeEnabled={false}
                  externalDndContext={externalDndContext}
                  paneId={pane.id}
                  tabs={tabs}
                  activeTabId={activeTabId}
                  activeDragTabId={activeDragTabId}
                  tabDropPreviewIndex={
                    tabDropPreview?.paneId === pane.id ? tabDropPreview.indicatorIndex : null
                  }
                  availableWidth={explorerTabRailWidth}
                />
              </View>
              {headerAction ? <View style={styles.headerAction}>{headerAction}</View> : null}
              <View pointerEvents="none" style={styles.tabRailDivider} />
            </WindowChromeSafeArea>
          </TitlebarDragSurface>
          <View style={[styles.content, surfaceStyles.base]}>
            <WorkspacePanelHost
              paneId={pane.id}
              tabs={tabs}
              activeTabId={activeTabId}
              workspace={workspace}
              isWorkspaceFocused={isWorkspaceFocused}
              isPaneFocused={!paneFocusSuspended}
              host="explorer"
            />
          </View>
        </View>
      </WindowChromeRegion>
    </RetainedPanel>
  );
}

const styles = StyleSheet.create((theme) => ({
  dock: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  tabRailDragSurface: {
    position: "relative",
    flexShrink: 0,
  },
  tabRail: {
    position: "relative",
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
  },
  tabRow: {
    flex: 1,
    minWidth: 0,
  },
  headerAction: {
    marginRight: theme.spacing[1],
  },
  tabRailDivider: {
    position: "absolute",
    right: 0,
    bottom: 0,
    left: 0,
    height: theme.borderWidth[1],
    backgroundColor: theme.colors.border,
  },
  content: {
    flex: 1,
    minHeight: 0,
  },
}));
