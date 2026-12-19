import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useRecordWorkspaceVisit } from "@/navigation/app-visit-history-navigation";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import type { WorkspaceTerminals } from "@/screens/workspace/terminals/use-workspace-terminals";
import type { WorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import type { WorkspaceLayoutTabs } from "@/screens/workspace/workspace-selectors";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import { useHasHydratedWorkspaces, useWorkspace } from "@/stores/session-store-hooks";
import {
  DEFAULT_PANE_ID,
  type WorkspaceLayout,
  useConsumePendingWorkspaceOpen,
  usePendingWorkspaceOpenTarget,
  useWorkspaceLayoutStore,
  useWorkspaceLayoutStoreHydrated,
} from "@/stores/workspace-layout-store";
import {
  shouldSeedWorkspaceSetupTab,
  useWorkspaceSetupStore,
} from "@/stores/workspace-setup-store";
import { useOpenAgentTabLabels } from "@/subagents/use-open-agent-tab-labels";
import { getOrCreateClientId } from "@/utils/client-id";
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

/** Drops tabs the host no longer backs and adds the ones it says should be open. */
export function useReconcileWorkspaceTabs(
  workspace: WorkspaceRef,
  input: {
    isFocused: boolean;
    layoutTabs: WorkspaceLayoutTabs;
    focusedPane: WorkspacePaneState;
    terminals: WorkspaceTerminals;
    isTerminalCreateActive: boolean;
    agentVisibility: WorkspaceAgentVisibility;
    agentsHydrated: boolean;
  },
): void {
  const { serverId, workspaceId, key } = workspace;
  const { isFocused, layoutTabs, focusedPane, terminals, isTerminalCreateActive } = input;
  const { workspaceLayout, uiTabs } = layoutTabs;
  const { agentVisibility, agentsHydrated } = input;
  const {
    hasSettled,
    isListed: terminalsHydrated,
    knownTerminalIds,
    standaloneTerminalIds,
  } = terminals;
  const hasHydratedLayoutStore = useWorkspaceLayoutStoreHydrated();
  const pendingByDraftId = useCreateFlowStore((state) => state.pendingByDraftId);
  const reconcileTabs = useWorkspaceLayoutStore((state) => state.reconcileTabs);
  const reconciledSelectionLayout = useRef<WorkspaceLayout | undefined>(undefined);
  const workspaceExists = Boolean(useWorkspace(serverId, workspaceId));
  const hasPendingOpen = Boolean(usePendingWorkspaceOpenTarget(key));
  const activeTabId = focusedPane.activeTabId;
  const activeTabKind = focusedPane.activeTab?.descriptor.target.kind;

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

    const before = useWorkspaceLayoutStore.getState().layoutByWorkspace[key];
    reconcileTabs(
      key,
      buildWorkspaceTabSnapshot({
        agentVisibility,
        agentsHydrated,
        terminalsHydrated,
        terminalsSettled: hasSettled,
        knownTerminalIds,
        standaloneTerminalIds,
        hasActivePendingTerminalCreate: isTerminalCreateActive,
        hasActivePendingDraftCreate,
      }),
    );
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
      reconciledSelectionLayout.current = after;
    }
  }, [
    agentsHydrated,
    hasHydratedLayoutStore,
    isTerminalCreateActive,
    isFocused,
    serverId,
    pendingByDraftId,
    key,
    reconcileTabs,
    knownTerminalIds,
    standaloneTerminalIds,
    terminalsHydrated,
    hasSettled,
    uiTabs,
    agentVisibility,
    activeTabId,
    activeTabKind,
    workspaceLayout,
  ]);

  useRecordWorkspaceVisit({
    serverId,
    workspaceId,
    pane: focusedPane,
    workspaceKey: key,
    layout: workspaceLayout,
    reconciledSelectionLayout,
    routeFocused: isFocused,
    workspaceExists,
    layoutHydrated: hasHydratedLayoutStore,
    hasPendingOpen,
  });
}

/** Puts a failed setup's tab in the workspace once, without taking focus. */
export function useSeedSetupTab(
  { serverId, workspaceId }: WorkspaceRef,
  input: { isFocused: boolean; uiTabs: WorkspaceTab[] },
): void {
  const { isFocused, uiTabs } = input;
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

    commands.tabs.openInBackground(target, { mode: "prefer", paneId: DEFAULT_PANE_ID });
  }, [
    claimFailedSetupSurface,
    commands,
    hasSetupTab,
    isFocused,
    workspaceId,
    serverId,
    setupStatus,
  ]);
}
