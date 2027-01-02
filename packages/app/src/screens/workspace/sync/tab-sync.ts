import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { useRecordWorkspaceVisit } from "@/navigation/app-visit-history-navigation";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import type { WorkspaceTerminals } from "@/screens/workspace/terminals/use-workspace-terminals";
import type { WorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import type { WorkspaceLayoutTabs } from "@/screens/workspace/workspace-selectors";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import { findPaneById } from "@/stores/workspace-layout-actions";
import { useHasHydratedWorkspaces, useWorkspace } from "@/stores/session-store-hooks";
import {
  DEFAULT_PANE_ID,
  type WorkspaceLayout,
  useConsumePendingWorkspaceOpen,
  usePendingWorkspaceOpenTarget,
  useWorkspaceLayoutStore,
  selectFocusedPaneId,
  useWorkspaceLayoutStoreHydrated,
} from "@/stores/workspace-layout-store";
import {
  shouldSeedWorkspaceSetupTab,
  useWorkspaceSetupStore,
} from "@/stores/workspace-setup-store";
import { useOpenAgentTabLabels } from "@/subagents/use-open-agent-tab-labels";
import { getOrCreateClientId } from "@/utils/client-id";
import { applyOrDeferLayoutUpdate, useLayoutCommitDeferral } from "@/utils/layout-commit-deferral";
import {
  buildWorkspaceTabSnapshot,
  type WorkspaceAgentVisibility,
} from "@/workspace-tabs/agent-visibility";
import { useClosingWorkspaceTabIds } from "@/workspace-tabs/close";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { normalizeWorkspaceTabTarget } from "@/workspace-tabs/identity";
import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import { useWorkspaceScreenModel } from "@/workspace/context";
import type { WorkspaceRef } from "@/workspace/ref";

export function useOpenPendingWorkspaceTab({ serverId, workspaceId, key }: WorkspaceRef): void {
  const descriptor = useWorkspace(serverId, workspaceId);
  const hasHydratedWorkspaces = useHasHydratedWorkspaces(serverId);
  useConsumePendingWorkspaceOpen({
    onOpened: revealWorkspaceTab,
    workspaceKey: key,
    hasHydratedWorkspaces,
    workspaceExists: descriptor !== null,
  });
}

export function useLabelOpenAgentTabs(
  { serverId, workspaceId, key }: WorkspaceRef,
  uiTabs: WorkspaceTab[],
): void {
  useOpenAgentTabLabels({
    closingTabIds: useClosingWorkspaceTabIds(key),
    client: useHostRuntimeClient(serverId),
    serverId,
    workspaceId,
    tabs: uiTabs,
    enabled: useWorkspaceLayoutStoreHydrated(),
    isConnected: useHostRuntimeIsConnected(serverId),
    getClientId: getOrCreateClientId,
  });
}

/** Synchronizes host-driven tabs and records the resulting workspace visit. */
export function useReconcileWorkspaceTabs(
  workspace: WorkspaceRef,
  input: {
    isFocused: boolean;
    layoutTabs: WorkspaceLayoutTabs;
    focusedPane: WorkspacePaneState;
    terminals: WorkspaceTerminals;
    agentVisibility: WorkspaceAgentVisibility;
    agentsHydrated: boolean;
  },
): void {
  const { serverId, workspaceId, key } = workspace;
  const { isFocused, layoutTabs, focusedPane, terminals } = input;
  const { workspaceLayout, uiTabs } = layoutTabs;
  const { agentVisibility, agentsHydrated } = input;
  const {
    hasSettled,
    isListed: terminalsHydrated,
    liveTerminalIds,
    standaloneTerminalIds,
  } = terminals;
  const { pendingCreations } = useWorkspaceScreenModel();
  const { pendingTerminalIds, hasActivePendingTerminalCreate } = useSyncExternalStore(
    pendingCreations.subscribe,
    pendingCreations.getSnapshot,
  );
  const hasHydratedLayoutStore = useWorkspaceLayoutStoreHydrated();
  const pendingByDraftId = useCreateFlowStore((state) => state.pendingByDraftId);
  const reconcileTabs = useWorkspaceLayoutStore((state) => state.reconcileTabs);
  const automaticSelectionLayout = useRef<WorkspaceLayout | undefined>(undefined);
  const workspaceExists = Boolean(useWorkspace(serverId, workspaceId));
  const hasPendingOpen = Boolean(usePendingWorkspaceOpenTarget(key));
  const activeTabId = focusedPane.activeTabId;
  const activeTabKind = focusedPane.activeTab?.descriptor.target.kind;
  const layoutDeferral = useLayoutCommitDeferral();

  useLayoutEffect(() => {
    if (!isFocused) {
      return;
    }
    if (!hasHydratedLayoutStore) {
      return;
    }

    const hasActivePendingDraftCreate = uiTabs.some((tab) => {
      if (tab.target.kind !== "draft") {
        return false;
      }
      const pending = pendingByDraftId[tab.target.draftId];
      return pending?.serverId === serverId && pending.lifecycle === "active";
    });

    const snapshot = buildWorkspaceTabSnapshot({
      agentVisibility,
      agentsHydrated,
      terminalsHydrated,
      terminalsSettled: hasSettled,
      knownTerminalIds: liveTerminalIds,
      standaloneTerminalIds,
      pendingTerminalIds,
      hasActivePendingTerminalCreate,
      hasActivePendingDraftCreate,
    });

    return applyOrDeferLayoutUpdate(layoutDeferral, () => {
      const before = useWorkspaceLayoutStore.getState().layoutByWorkspace[key];
      reconcileTabs(key, snapshot);
      const reconciled = useWorkspaceLayoutStore.getState();
      const after = reconciled.layoutByWorkspace[key];
      // Attribute the fallback to reconciliation only if it started from the rendered layout.
      if (
        (before ?? null) === workspaceLayout &&
        after !== before &&
        (!activeTabId ||
          activeTabKind === "new_tab" ||
          !reconciled.getTabDestination(key, activeTabId))
      ) {
        automaticSelectionLayout.current = after;
      }
    });
  }, [
    agentsHydrated,
    hasHydratedLayoutStore,
    hasActivePendingTerminalCreate,
    isFocused,
    layoutDeferral,
    serverId,
    pendingByDraftId,
    key,
    reconcileTabs,
    liveTerminalIds,
    standaloneTerminalIds,
    pendingTerminalIds,
    terminalsHydrated,
    hasSettled,
    uiTabs,
    agentVisibility,
    activeTabId,
    activeTabKind,
    workspaceLayout,
  ]);

  useSeedSetupTab(workspace, { isFocused, uiTabs, automaticSelectionLayout });
  useRecordWorkspaceVisit({
    serverId,
    workspaceId,
    pane: focusedPane,
    workspaceKey: key,
    layout: workspaceLayout,
    automaticSelectionLayout,
    routeFocused: isFocused,
    workspaceExists,
    layoutHydrated: hasHydratedLayoutStore,
    hasPendingOpen,
  });
}

/** Puts a failed setup's tab in the workspace once, without taking focus. */
function useSeedSetupTab(
  { serverId, workspaceId, key }: WorkspaceRef,
  input: {
    isFocused: boolean;
    uiTabs: WorkspaceTab[];
    automaticSelectionLayout: RefObject<WorkspaceLayout | undefined>;
  },
): void {
  const { isFocused, uiTabs, automaticSelectionLayout } = input;
  const { commands } = useWorkspaceScreenModel();
  const setupStatus = useWorkspace(serverId, workspaceId)?.setupStatus ?? null;
  const claimFailedSetupSurface = useWorkspaceSetupStore((state) => state.claimFailedSetupSurface);
  const hasSetupTab = useMemo(
    () =>
      uiTabs.some((tab) => tab.target.kind === "setup" && tab.target.workspaceId === workspaceId),
    [workspaceId, uiTabs],
  );

  useEffect(() => {
    if (!isFocused) {
      return;
    }
    if (!shouldSeedWorkspaceSetupTab(setupStatus)) {
      return;
    }

    const target = normalizeWorkspaceTabTarget({ kind: "setup", workspaceId });
    if (!target) {
      return;
    }
    if (!claimFailedSetupSurface({ serverId, workspaceId, status: setupStatus })) {
      return;
    }
    if (hasSetupTab) {
      return;
    }

    const tabId = commands.tabs.openInBackground(target, {
      mode: "prefer",
      paneId: DEFAULT_PANE_ID,
    });
    if (!tabId) return;

    // Opening in the background still selects the setup tab if it replaces New Tab.
    const layout = useWorkspaceLayoutStore.getState();
    const next = layout.layoutByWorkspace[key];
    if (next && findPaneById(next.root, selectFocusedPaneId(layout, key))?.focusedTabId === tabId) {
      automaticSelectionLayout.current = next;
    }
  }, [
    automaticSelectionLayout,
    claimFailedSetupSurface,
    commands,
    hasSetupTab,
    isFocused,
    key,
    workspaceId,
    serverId,
    setupStatus,
  ]);
}
