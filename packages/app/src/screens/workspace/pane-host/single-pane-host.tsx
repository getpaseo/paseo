import { memo, useCallback, useLayoutEffect, useMemo, useRef } from "react";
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
import type { WorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import {
  selectExplorerSidebarPaneId,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { RenderProfile } from "@/utils/render-profiler";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import { useMountedPaneTabs } from "./mounted-panels";
import {
  allocateSinglePaneSlots,
  isConversationTab,
  type SinglePaneSlot,
  type SinglePaneSlotAllocation,
} from "./single-pane-slots";

export interface SinglePaneHostProps {
  /** The focused pane and its tabs, as the screen resolved them for the header. */
  paneState: WorkspacePaneState;
  isWorkspaceFocused: boolean;
  paneFocusSuspended: boolean;
  /** Reported by the presented conversation, or for it when the tab is not one. */
  switchDestination: SwitchDestination | null;
}

const SWITCH_NON_CHAT_CONTENT: FirstContent = { kind: "fallthrough", view: "other" };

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
  const isConversation = isConversationTab(tabDescriptor);
  useSwitchDestinationReport(
    isConversation ? null : switchDestination,
    isConversation ? null : SWITCH_NON_CHAT_CONTENT,
  );
  const handleTouch = useCallback(() => {
    if (paneId) onFocusPane(paneId);
    return false;
  }, [onFocusPane, paneId]);

  return (
    <RenderProfile id={`MobileMountedTabSlot:${tabDescriptor.kind}:${tabDescriptor.tabId}`}>
      <RetainedPanel active={isVisible} style={styles.mobileMountedTabSlot}>
        <View style={styles.mobileMountedTabSlot} onStartShouldSetResponderCapture={handleTouch}>
          <SwitchDestinationProvider value={isConversation ? switchDestination : null}>
            <WorkspacePaneContent
              // A conversation's slot can take another workspace's conversation, so its panel
              // is not keyed by the tab.
              panelKey={isConversation ? "conversation" : undefined}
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

function useSinglePaneSlots(
  input: Parameters<typeof allocateSinglePaneSlots>[1],
): readonly SinglePaneSlot[] {
  const committedRef = useRef<SinglePaneSlotAllocation | null>(null);
  const allocation = allocateSinglePaneSlots(committedRef.current, input);
  useLayoutEffect(() => {
    committedRef.current = allocation;
  });
  return allocation.slots;
}

export function SinglePaneHost({
  paneState,
  isWorkspaceFocused,
  paneFocusSuspended,
  switchDestination,
}: SinglePaneHostProps) {
  const workspace = useWorkspaceRef();
  const { commands } = useWorkspaceScreenModel();
  const explorerSidebarPaneId = useWorkspaceLayoutStore((state) =>
    selectExplorerSidebarPaneId(state, workspace.key),
  );
  const tabs = useMemo(() => paneState.tabs.map((tab) => tab.descriptor), [paneState.tabs]);
  const { activeTabId } = paneState;
  const paneId = paneState.pane?.id ?? null;
  const mountedTabs = useMountedPaneTabs({ workspace, tabs, activeTabId });
  const slots = useSinglePaneSlots({
    workspaceKey: workspace.key,
    tabs: mountedTabs,
    activeTabId,
  });

  return slots.map(({ slotKey, tab: tabDescriptor }) => {
    const { tabId } = tabDescriptor;
    const isActiveTab = isWorkspaceFocused && tabId === activeTabId;
    return (
      <MobileMountedTabSlot
        key={slotKey}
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
