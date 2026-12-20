import { memo, type ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { supportsDesktopPaneSplits, useIsCompactFormFactor } from "@/constants/layout";
import {
  SwitchDestinationProvider,
  useScopedSwitchDestination,
  useSwitchDestinationReport,
  type FirstContent,
  type SwitchDestination,
} from "@/mobile-panels/switch-cover";
import type { WorkspaceCompactHeaderTabs } from "@/screens/workspace/adaptive-workspace-chrome";
import { PaneHost } from "@/screens/workspace/pane-host";
import { WorkspaceLoading } from "@/screens/workspace/workspace-route-state-views";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { usePanelStore } from "@/stores/panel-store";
import {
  selectFocusedPaneId,
  useWorkspaceLayoutStore,
  useWorkspaceLayoutStoreHydrated,
} from "@/stores/workspace-layout-store";
import { useWorkspaceRef } from "@/workspace/context";
import { SplitPanes } from "./split-panes";

export interface WorkspaceBodyProps {
  /** The screen is focused and its panes are not hidden behind a route gate. */
  isPaneFocused: boolean;
  paneFocusSuspended: boolean;
  /** A route gate covers the body, so the body reports nothing to the switch cover. */
  isGated: boolean;
  isMissingWorkspaceDirectory: boolean;
  /** The focused pane's active tab, or `null` while it has none. */
  activeTab: WorkspaceTabDescriptor | null;
  hasHydratedAgents: boolean;
  hasLoadedTerminals: boolean;
  switchDestination: SwitchDestination | null;
  hideCompactHeader: boolean;
  /** Headers the split panes draw. A single pane leaves them to the column above the body. */
  renderMainHeader: () => ReactNode;
  renderCompactHeader: (paneTabs: WorkspaceCompactHeaderTabs | null) => ReactNode;
}

/** Whether the body is a split layout whose panes draw the workspace header themselves. */
export function rendersSplitPanes(input: {
  hasLayout: boolean;
  isMissingWorkspaceDirectory: boolean;
}): boolean {
  return supportsDesktopPaneSplits() && input.hasLayout && !input.isMissingWorkspaceDirectory;
}

const SWITCH_ERROR_USABLE: FirstContent = { kind: "usable", view: "error" };
const SWITCH_EMPTY_USABLE: FirstContent = { kind: "usable", view: "empty" };

/** What the body shows in place of a panel, reported to the switch cover for it. */
function resolveBodySwitchReport(input: {
  isGated: boolean;
  isMissingWorkspaceDirectory: boolean;
  hasActiveTab: boolean;
  hasHydratedLayout: boolean;
  hasHydratedAgents: boolean;
  hasLoadedTerminals: boolean;
}): FirstContent | null {
  if (input.isGated) return null;
  if (input.isMissingWorkspaceDirectory) return SWITCH_ERROR_USABLE;
  if (
    !input.hasActiveTab &&
    input.hasHydratedLayout &&
    input.hasHydratedAgents &&
    input.hasLoadedTerminals
  ) {
    return SWITCH_EMPTY_USABLE;
  }
  return null;
}

/**
 * The workspace's panes: a split layout where the platform can draw one, otherwise the focused
 * pane alone.
 */
export const WorkspaceBody = memo(function WorkspaceBody({
  isPaneFocused,
  paneFocusSuspended,
  isGated,
  isMissingWorkspaceDirectory,
  activeTab,
  hasHydratedAgents,
  hasLoadedTerminals,
  switchDestination,
  hideCompactHeader,
  renderMainHeader,
  renderCompactHeader,
}: WorkspaceBodyProps) {
  const { key: workspaceKey } = useWorkspaceRef();
  const isCompact = useIsCompactFormFactor();
  const isFocusModeEnabled = usePanelStore((state) => state.desktop.focusModeEnabled);
  const layout = useWorkspaceLayoutStore((state) => state.layoutByWorkspace[workspaceKey] ?? null);
  const focusedPaneId = useWorkspaceLayoutStore((state) =>
    selectFocusedPaneId(state, workspaceKey),
  );
  const hasHydratedLayout = useWorkspaceLayoutStoreHydrated();

  const contentSwitchDestination = isGated ? null : switchDestination;
  const activeTabSwitchDestination = useScopedSwitchDestination(
    contentSwitchDestination,
    activeTab ? `${activeTab.tabId}:${JSON.stringify(activeTab.target)}` : null,
  );
  useSwitchDestinationReport(
    contentSwitchDestination,
    resolveBodySwitchReport({
      isGated,
      isMissingWorkspaceDirectory,
      hasActiveTab: activeTab !== null,
      hasHydratedLayout,
      hasHydratedAgents,
      hasLoadedTerminals,
    }),
  );

  if (layout && rendersSplitPanes({ hasLayout: true, isMissingWorkspaceDirectory })) {
    return (
      <SplitPanes
        layout={layout}
        isWorkspaceFocused={isPaneFocused}
        focusModeEnabled={isFocusModeEnabled && !isCompact}
        compact={isCompact}
        hideCompactHeader={hideCompactHeader}
        renderMainHeader={renderMainHeader}
        renderCompactHeader={renderCompactHeader}
      />
    );
  }
  if (isMissingWorkspaceDirectory) {
    return (
      <View style={styles.emptyState}>
        <Text style={styles.emptyStateText}>
          Workspace directory is missing. Reload workspace data before opening tabs.
        </Text>
      </View>
    );
  }
  // The saved tabs come from local storage. Without them, the tabs wait on the host's agents
  // and terminals.
  if (!activeTab && !hasHydratedLayout) {
    return (
      <SwitchDestinationProvider value={contentSwitchDestination}>
        <WorkspaceLoading waitingFor="cache" />
      </SwitchDestinationProvider>
    );
  }
  if (!activeTab && (!hasHydratedAgents || !hasLoadedTerminals)) {
    return (
      <SwitchDestinationProvider value={contentSwitchDestination}>
        <WorkspaceLoading waitingFor="workspace" />
      </SwitchDestinationProvider>
    );
  }
  if (!activeTab) {
    return (
      <View style={styles.emptyState}>
        <Text style={styles.emptyStateText}>
          No tabs are available yet. Use New tab to create an agent or terminal.
        </Text>
      </View>
    );
  }
  return (
    <PaneHost
      presentation="single"
      paneId={focusedPaneId}
      isWorkspaceFocused={isPaneFocused}
      paneFocusSuspended={paneFocusSuspended}
      switchDestination={activeTabSwitchDestination}
    />
  );
});

const styles = StyleSheet.create((theme) => ({
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[6],
  },
  emptyStateText: {
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
}));
