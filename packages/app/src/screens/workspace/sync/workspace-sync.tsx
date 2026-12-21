import { isWeb } from "@/constants/platform";
import { useDesktopBrowserNewTabRequests } from "@/desktop/browser/new-tab-requests";
import { useActiveRefusalHost } from "@/hosts/host-refusal-sheet-state";
import type { WorkspaceTerminals } from "@/screens/workspace/terminals/use-workspace-terminals";
import { useWaitBeforeChatReads } from "@/screens/workspace/use-wait-before-chat-reads";
import type { WorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import type { WorkspaceLayoutTabs } from "@/screens/workspace/workspace-selectors";
import type { WorkspaceAgentVisibility } from "@/workspace-tabs/agent-visibility";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import {
  useFocusedPaneTarget,
  usePrepareAgentTimelines,
  useViewedAgentTimelines,
} from "./agent-sync";
import { TabDocumentTitle } from "./document-title";
import {
  usePrefetchWorkspaceProviders,
  usePrepareWorkspaceRoute,
  useScriptStatusDemand,
} from "./host-sync";
import {
  useBindWorkspaceScreen,
  useObserveTerminalCreateConditions,
  useObserveWorkspaceScripts,
} from "./model-sync";
import {
  useCancelPathOpenOnNavigation,
  useDefaultDocumentTitle,
  useDismissExplorerOnHardwareBack,
  usePublishActiveBrowser,
} from "./platform-sync";
import {
  useLabelOpenAgentTabs,
  useOpenPendingWorkspaceTab,
  useReconcileWorkspaceTabs,
  useSeedSetupTab,
} from "./tab-sync";

export interface WorkspaceSyncProps {
  isFocused: boolean;
  /** The screen is focused and its panes are not hidden behind a route gate. */
  isPaneFocused: boolean;
  isContentMounted: boolean;
  visibleAgentIds: readonly string[];
  layoutTabs: WorkspaceLayoutTabs;
  focusedPane: WorkspacePaneState;
  terminals: WorkspaceTerminals;
  isTerminalCreateActive: boolean;
  agentVisibility: WorkspaceAgentVisibility;
  /** Tabs may be reconciled against the host's agents. */
  agentsHydrated: boolean;
  branchName: string | null;
  markdownPathOpener: { cancel: () => void };
}

/**
 * Connects the enclosing workspace to the host, the stores, its screen model and the platform.
 * Effects that reach beyond this workspace run only while it is focused. Layout effects run in the
 * order below, and so do the passive ones.
 */
export function WorkspaceSync({
  isFocused,
  isPaneFocused,
  isContentMounted,
  visibleAgentIds,
  layoutTabs,
  focusedPane,
  terminals,
  isTerminalCreateActive,
  agentVisibility,
  agentsHydrated,
  branchName,
  markdownPathOpener,
}: WorkspaceSyncProps) {
  const workspace = useWorkspaceRef();
  const { commands } = useWorkspaceScreenModel();
  const activeTab = focusedPane.activeTab?.descriptor ?? null;
  const { workspaceLayout, uiTabs } = layoutTabs;
  const waitBeforeChatReads = useWaitBeforeChatReads(focusedPane);

  useActiveRefusalHost(workspace.serverId, isFocused);
  usePrepareWorkspaceRoute(workspace);
  useScriptStatusDemand(workspace, isFocused);
  usePrefetchWorkspaceProviders(workspace, isFocused, waitBeforeChatReads);
  useOpenPendingWorkspaceTab(workspace);
  useObserveTerminalCreateConditions(workspace, terminals.canCreateNow);
  useObserveWorkspaceScripts(workspace, terminals);
  useDismissExplorerOnHardwareBack(workspace, isFocused);
  useLabelOpenAgentTabs(workspace, uiTabs);
  usePublishActiveBrowser(workspace, workspaceLayout);
  usePrepareAgentTimelines(workspace, visibleAgentIds);
  useViewedAgentTimelines(workspace, visibleAgentIds);
  useFocusedPaneTarget(workspace, {
    isFocused,
    isPaneFocused,
    target: activeTab?.target ?? null,
  });
  useReconcileWorkspaceTabs(workspace, {
    isFocused,
    uiTabs,
    terminals,
    isTerminalCreateActive,
    agentVisibility,
    agentsHydrated,
  });
  useSeedSetupTab(workspace, { isFocused, uiTabs });
  useDesktopBrowserNewTabRequests({
    enabled: true,
    workspaceLayout,
    openUrl: commands.create.browserUrl,
  });
  useBindWorkspaceScreen(workspace, branchName);
  useDefaultDocumentTitle(isFocused && !activeTab);
  useCancelPathOpenOnNavigation(markdownPathOpener, {
    isFocused,
    activeTabId: focusedPane.activeTabId,
  });

  if (!isFocused || !isWeb || !isContentMounted || !activeTab) {
    return null;
  }
  return <TabDocumentTitle tab={activeTab} workspace={workspace} />;
}
