import { useMemo, type ReactNode } from "react";
import { View } from "react-native";
import { useWorkspaceTabDrag } from "@/components/workspace-tab-drag-context";
import { StyleSheet } from "react-native-unistyles";
import { RetainedPanel } from "@/components/retained-panel";
import { TitlebarDragSurface } from "@/components/desktop/titlebar-drag-surface";
import { WorkspacePanelHost } from "@/screens/workspace/workspace-panel-host";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import { WorkspaceTabs } from "@/screens/workspace/tabs";
import type { WorkspacePaneContentModel } from "@/screens/workspace/workspace-pane-content";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import type { SplitPane } from "@/stores/workspace-layout-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { controlSizingForLayout, ICON_BUTTON_SIZES } from "@/components/ui/control-geometry";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useTrailingRegionLayout } from "@/shell-layout/provider";
import { SPACING } from "@/styles/theme";
import { WindowChromeRegion, WindowChromeSafeArea } from "@/utils/desktop-window";
import type { WorkspaceRef } from "@/workspace/ref";

interface ExplorerSidebarDockProps {
  pane: SplitPane;
  uiTabs: WorkspaceTab[];
  workspace: WorkspaceRef;
  isWorkspaceFocused: boolean;
  paneFocusSuspended: boolean;
  buildPaneContentModel: (input: {
    paneId: string;
    tab: WorkspaceTabDescriptor;
  }) => WorkspacePaneContentModel;
  headerAction?: ReactNode;
}

/** A dock shell over the shared panel host. It owns no workspace-pane capabilities. */
export function ExplorerSidebarDock({
  pane,
  uiTabs,
  workspace,
  isWorkspaceFocused,
  paneFocusSuspended,
  buildPaneContentModel,
  headerAction,
}: ExplorerSidebarDockProps) {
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
  return (
    <RetainedPanel active>
      <WindowChromeRegion corners="top-right">
        <View style={styles.dock} testID="workspace-explorer-sidebar">
          <TitlebarDragSurface style={styles.tabRailDragSurface}>
            <WindowChromeSafeArea placement="inline" style={styles.tabRail}>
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
          <View style={styles.content}>
            <WorkspacePanelHost
              paneId={pane.id}
              tabs={tabs}
              activeTabId={activeTabId}
              workspace={workspace}
              isWorkspaceFocused={isWorkspaceFocused}
              isPaneFocused={!paneFocusSuspended}
              buildPaneContentModel={buildPaneContentModel}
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
    backgroundColor: theme.colors.surfaceSidebar,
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
    backgroundColor: theme.colors.surfaceSidebar,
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
    backgroundColor: theme.colors.surfaceSidebar,
  },
}));
