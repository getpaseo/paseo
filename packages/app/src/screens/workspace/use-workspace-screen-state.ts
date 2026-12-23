import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useIsCompactFormFactor } from "@/constants/layout";
import {
  useReadyAfterWorkspaceSwitch,
  useWorkspaceSwitchDestination,
} from "@/mobile-panels/switch-cover";
import { useWorkspacePullRequestDiscovery } from "@/panels/pull-request/discovery";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { resolveWorkspaceLayoutMode } from "@/shell-layout/layout-mode";
import { useWorkspace } from "@/stores/session-store-hooks";
import {
  FOCUSED_PANE_PLACEMENT,
  selectFocusedPaneId,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { shouldShowWorkspaceSetup } from "@/stores/workspace-setup-store";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import { useIsExplorerSidebarOpen } from "@/workspace-tabs/explorer-sidebar";
import { normalizeWorkspaceTabTarget } from "@/workspace-tabs/identity";
import { useWorkspaceGate } from "./gate";
import { deriveWorkspaceHeaderFields } from "./header";
import { useWorkspaceTerminals } from "./terminals/use-workspace-terminals";
import { showsChat, useWaitBeforeChatReads } from "./use-wait-before-chat-reads";
import { useWorkspaceCheckoutStatus } from "./use-workspace-checkout-status";
import { deriveWorkspacePaneState } from "./workspace-pane-state";
import {
  getWorkspaceDirectory,
  getWorkspaceScripts,
  useAgentsHydratedForTabs,
  useWorkspaceAgentVisibility,
  useWorkspaceLayoutTabs,
} from "./workspace-selectors";

export type WorkspaceScreenState = ReturnType<typeof useWorkspaceScreenState>;

/**
 * What the screen's sync, actions, gate and shell all read. Some of it holds state or runs effects
 * (the gate's handoff, the checkout refetch on focus, pull request auto-open), so it has one owner
 * and the parts receive it. State that only one part reads belongs in that part.
 */
export function useWorkspaceScreenState(isFocused: boolean) {
  const workspace = useWorkspaceRef();
  const { serverId, workspaceId, key: workspaceKey } = workspace;
  const { commands, scripts, terminals: terminalQueue } = useWorkspaceScreenModel();
  const isCompact = useIsCompactFormFactor();

  const layoutTabs = useWorkspaceLayoutTabs(workspaceKey);
  const agentVisibility = useWorkspaceAgentVisibility(workspace);
  const gate = useWorkspaceGate(workspace, isFocused, { layoutTabs, agentVisibility });
  const descriptor = useWorkspace(serverId, workspaceId);
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const workspaceDirectory = getWorkspaceDirectory(descriptor);

  const focusedPaneOrParkedId = useWorkspaceLayoutStore((state) =>
    selectFocusedPaneId(state, workspaceKey),
  );
  const { workspaceLayout, uiTabs } = layoutTabs;
  const focusedPane = useMemo(
    () =>
      deriveWorkspacePaneState({
        layout: workspaceLayout,
        tabs: uiTabs,
        paneId: focusedPaneOrParkedId,
      }),
    [uiTabs, workspaceLayout, focusedPaneOrParkedId],
  );

  const waitBeforeChatReads = useWaitBeforeChatReads(focusedPane);

  const scriptOperations = useSyncExternalStore(scripts.subscribe, scripts.getSnapshot);
  const observeTerminals = useReadyAfterWorkspaceSwitch(workspaceKey, !showsChat(focusedPane));
  const terminals = useWorkspaceTerminals({
    client,
    isConnected,
    isRouteFocused: isFocused,
    normalizedServerId: serverId,
    normalizedWorkspaceId: workspaceId,
    workspaceDirectory,
    workspaceScripts: getWorkspaceScripts(descriptor),
    pendingScriptTerminalIds: scriptOperations.pendingTerminalIds,
    observe: observeTerminals,
  });
  const terminalCreate = useSyncExternalStore(terminalQueue.subscribe, terminalQueue.getSnapshot);

  const { checkoutQuery, isCheckoutStatusLoading } = useWorkspaceCheckoutStatus({
    client,
    isConnected,
    isRouteFocused: isFocused,
    normalizedServerId: serverId,
    normalizedWorkspaceId: workspaceId,
    workspaceDirectory,
    beforeRefresh: waitBeforeChatReads,
  });
  const agentsHydrated = useAgentsHydratedForTabs(workspace);
  const layoutMode = resolveWorkspaceLayoutMode({ canDockSidebars: !isCompact });
  const headerFields = useMemo(
    () =>
      deriveWorkspaceHeaderFields({
        workspace: descriptor,
        checkoutStatus: {
          isLoading: isCheckoutStatusLoading,
          isError: checkoutQuery.isError,
          data: checkoutQuery.data,
        },
      }),
    [descriptor, isCheckoutStatusLoading, checkoutQuery.isError, checkoutQuery.data],
  );
  const hasPullRequest = useWorkspacePullRequestDiscovery({
    workspaceKey,
    serverId,
    cwd: workspaceDirectory,
    workspaceActive: isFocused,
    isGit: headerFields.isGitCheckout,
    layoutMode,
    explorerOpen: useIsExplorerSidebarOpen({ isCompact, workspaceKey }),
  });

  const supportsSetupObservation = useHostFeature(serverId, "workspaceSetupObservation");
  const showWorkspaceSetup = shouldShowWorkspaceSetup(
    descriptor?.setupStatus ?? null,
    supportsSetupObservation,
  );
  const openSetupTab = useCallback(() => {
    const target = normalizeWorkspaceTabTarget({ kind: "setup", workspaceId });
    if (!target) {
      return;
    }
    commands.tabs.open(target, { placement: FOCUSED_PANE_PLACEMENT });
  }, [commands, workspaceId]);

  return {
    layoutMode,
    layoutTabs,
    focusedPane,
    agentVisibility,
    agentsHydrated,
    gate,
    switchDestination: useWorkspaceSwitchDestination(serverId, workspaceId, isFocused),
    terminals,
    isTerminalCreateActive: terminalCreate.tag !== "idle",
    headerFields,
    hasPullRequest,
    showWorkspaceSetup,
    openSetupTab,
  };
}
