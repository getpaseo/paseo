import { useEffect, useLayoutEffect, useMemo } from "react";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useWorkspaceTabSync } from "@/hooks/use-workspace-tab-sync";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import type { WorkspaceTerminals } from "@/screens/workspace/terminals/use-workspace-terminals";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import { useHasHydratedWorkspaces, useWorkspace } from "@/stores/session-store-hooks";
import {
  DEFAULT_PANE_ID,
  useConsumePendingWorkspaceOpen,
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

export function useOpenPendingWorkspaceTab({ serverId, workspaceId, key }: WorkspaceRef) {
  const descriptor = useWorkspace(serverId, workspaceId);
  const hasHydratedWorkspaces = useHasHydratedWorkspaces(serverId);
  const sync = useWorkspaceTabSync({
    serverId,
    workspaceId,
    workspaceKey: key,
    client: useHostRuntimeClient(serverId),
    connected: useHostRuntimeIsConnected(serverId),
    hydrated: useWorkspaceLayoutStoreHydrated(),
    compact: useIsCompactFormFactor(),
    workspace: descriptor,
  });
  useConsumePendingWorkspaceOpen({
    tabSyncReady: sync.ready,
    onOpened: revealWorkspaceTab,
    workspaceKey: key,
    hasHydratedWorkspaces,
    workspaceExists: descriptor !== null,
  });
  return sync;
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
    uiTabs: WorkspaceTab[];
    terminals: WorkspaceTerminals;
    isTerminalCreateActive: boolean;
    tabSync: ReturnType<typeof useWorkspaceTabSync>;
    agentVisibility: WorkspaceAgentVisibility;
    agentsHydrated: boolean;
  },
): void {
  const { serverId, key } = workspace;
  const { isFocused, uiTabs, terminals, isTerminalCreateActive } = input;
  const { agentVisibility, agentsHydrated } = input;
  const { ready, allowsAutoOpenTerminal } = input.tabSync;
  const {
    hasSettled,
    isListed: terminalsHydrated,
    knownTerminalIds,
    standaloneTerminalIds,
  } = terminals;
  const hasHydratedLayoutStore = useWorkspaceLayoutStoreHydrated();
  const pendingByDraftId = useCreateFlowStore((state) => state.pendingByDraftId);
  const reconcileTabs = useWorkspaceLayoutStore((state) => state.reconcileTabs);

  useLayoutEffect(() => {
    if (!isFocused) {
      return;
    }
    if (!hasHydratedLayoutStore || !ready) {
      return;
    }

    const hasActivePendingDraftCreate = uiTabs.some((tab) => {
      if (tab.target.kind !== "draft") {
        return false;
      }
      const pending = pendingByDraftId[tab.target.draftId];
      return pending?.serverId === serverId && pending.lifecycle === "active";
    });

    reconcileTabs(
      key,
      buildWorkspaceTabSnapshot({
        agentVisibility,
        agentsHydrated,
        terminalsHydrated,
        terminalsSettled: hasSettled,
        knownTerminalIds,
        standaloneTerminalIds: [...standaloneTerminalIds].filter(allowsAutoOpenTerminal),
        hasActivePendingTerminalCreate: isTerminalCreateActive,
        hasActivePendingDraftCreate,
      }),
    );
  }, [
    agentsHydrated,
    ready,
    allowsAutoOpenTerminal,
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
  ]);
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
