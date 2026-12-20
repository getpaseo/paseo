import { memo, useCallback, useMemo } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { RetainedPanel } from "@/components/retained-panel";
import {
  SwitchDestinationProvider,
  useSwitchDestinationReport,
  type FirstContent,
  type SwitchDestination,
} from "@/mobile-panels/switch-cover";
import {
  useTabPanelRevision,
  WorkspacePaneContent,
} from "@/screens/workspace/workspace-pane-content";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import { useWorkspaceLayoutTabs } from "@/screens/workspace/workspace-selectors";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import {
  selectExplorerSidebarPaneId,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { RenderProfile } from "@/utils/render-profiler";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import { useMountedPaneTabs } from "./mounted-panels";

export interface SinglePaneHostProps {
  paneId: string | null;
  isWorkspaceFocused: boolean;
  paneFocusSuspended: boolean;
  /** Reported by the presented conversation, or for it when the tab is not one. */
  switchDestination: SwitchDestination | null;
}

const SWITCH_NON_CHAT_USABLE: FirstContent = { kind: "usable", view: "other" };

interface MobileMountedTabSlotProps {
  tabDescriptor: WorkspaceTabDescriptor;
  isVisible: boolean;
  isWorkspaceFocused: boolean;
  isPaneFocused: boolean;
  paneId: string | null;
  host: "main" | "explorer";
  onFocusPane: (paneId: string) => void;
  switchDestination: SwitchDestination | null;
}

const MobileMountedTabSlot = memo(function MobileMountedTabSlot({
  tabDescriptor,
  isVisible,
  isWorkspaceFocused,
  isPaneFocused,
  paneId,
  host,
  onFocusPane,
  switchDestination,
}: MobileMountedTabSlotProps) {
  const panelRevision = useTabPanelRevision(useWorkspaceRef().key, tabDescriptor.tabId);
  const isConversationTab =
    tabDescriptor.target.kind === "agent" || tabDescriptor.target.kind === "draft";
  useSwitchDestinationReport(
    isConversationTab ? null : switchDestination,
    isConversationTab ? null : SWITCH_NON_CHAT_USABLE,
  );
  const handleTouch = useCallback(() => {
    if (paneId) onFocusPane(paneId);
    return false;
  }, [onFocusPane, paneId]);

  return (
    <RenderProfile id={`MobileMountedTabSlot:${tabDescriptor.kind}:${tabDescriptor.tabId}`}>
      <RetainedPanel active={isVisible} style={styles.mobileMountedTabSlot}>
        <View style={styles.mobileMountedTabSlot} onStartShouldSetResponderCapture={handleTouch}>
          <SwitchDestinationProvider value={isConversationTab ? switchDestination : null}>
            <WorkspacePaneContent
              tab={tabDescriptor}
              panelRevision={panelRevision}
              paneId={paneId}
              host={host}
              isWorkspaceFocused={isWorkspaceFocused}
              isPaneFocused={isPaneFocused}
            />
          </SwitchDestinationProvider>
        </View>
      </RetainedPanel>
    </RenderProfile>
  );
});

export function SinglePaneHost({
  paneId: requestedPaneId,
  isWorkspaceFocused,
  paneFocusSuspended,
  switchDestination,
}: SinglePaneHostProps) {
  const workspace = useWorkspaceRef();
  const { commands } = useWorkspaceScreenModel();
  const { workspaceLayout, uiTabs } = useWorkspaceLayoutTabs(workspace.key);
  const explorerSidebarPaneId = useWorkspaceLayoutStore((state) =>
    selectExplorerSidebarPaneId(state, workspace.key),
  );
  const paneState = useMemo(
    () =>
      deriveWorkspacePaneState({
        layout: workspaceLayout,
        tabs: uiTabs,
        paneId: requestedPaneId,
      }),
    [uiTabs, workspaceLayout, requestedPaneId],
  );
  const tabs = useMemo(() => paneState.tabs.map((tab) => tab.descriptor), [paneState.tabs]);
  const { activeTabId } = paneState;
  const paneId = paneState.pane?.id ?? null;
  const { mountedTabIds, stableTabs } = useMountedPaneTabs({ workspace, tabs, activeTabId });

  return mountedTabIds.map((tabId) => {
    const tabDescriptor = stableTabs.get(tabId);
    if (!tabDescriptor) {
      return null;
    }
    const isActiveTab = isWorkspaceFocused && tabId === activeTabId;
    return (
      <MobileMountedTabSlot
        key={tabId}
        tabDescriptor={tabDescriptor}
        isVisible={isActiveTab}
        isWorkspaceFocused={isWorkspaceFocused}
        isPaneFocused={!paneFocusSuspended && tabId === activeTabId}
        paneId={paneId}
        host={paneId !== null && paneId === explorerSidebarPaneId ? "explorer" : "main"}
        onFocusPane={commands.panes.focus}
        switchDestination={isActiveTab ? switchDestination : null}
      />
    );
  });
}

const styles = StyleSheet.create(() => ({
  mobileMountedTabSlot: {
    ...StyleSheet.absoluteFill,
  },
}));
