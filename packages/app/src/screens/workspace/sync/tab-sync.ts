import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import type { useWorkspaceTerminals } from "@/screens/workspace/terminals/use-workspace-terminals";
import {
  useAgentsHydratedForTabs,
  useWorkspaceAgentVisibility,
  useWorkspaceLayoutTabs,
} from "@/screens/workspace/workspace-selectors";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspace } from "@/stores/session-store-hooks";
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
import { buildWorkspaceTabSnapshot } from "@/workspace-tabs/agent-visibility";
import { useClosingWorkspaceTabIds } from "@/workspace-tabs/close";
import { normalizeWorkspaceTabTarget } from "@/workspace-tabs/identity";
import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import { useWorkspaceScreenModel } from "@/workspace/context";
import type { WorkspaceRef } from "@/workspace/ref";

/** The terminal list facts tabs are reconciled against. */
export type WorkspaceTabTerminals = Pick<
  ReturnType<typeof useWorkspaceTerminals>,
  "hasSettled" | "knownTerminalIds" | "standaloneTerminalIds" | "query"
>;

export function useOpenPendingWorkspaceTab({ serverId, workspaceId, key }: WorkspaceRef): void {
  const descriptor = useWorkspace(serverId, workspaceId);
  const hasHydratedWorkspaces = useSessionStore(
    (state) => state.sessions[serverId]?.hasHydratedWorkspaces ?? false,
  );
  useConsumePendingWorkspaceOpen({
    onOpened: revealWorkspaceTab,
    workspaceKey: key,
    hasHydratedWorkspaces,
    workspaceExists: descriptor !== null,
  });
}

export function useLabelOpenAgentTabs({ serverId, workspaceId, key }: WorkspaceRef): void {
  const { uiTabs } = useWorkspaceLayoutTabs(key);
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
  input: { isFocused: boolean; terminals: WorkspaceTabTerminals },
): void {
  const { serverId, key } = workspace;
  const { isFocused, terminals } = input;
  const { hasSettled, knownTerminalIds, standaloneTerminalIds } = terminals;
  const terminalsHydrated = terminals.query.isSuccess;
  const model = useWorkspaceScreenModel();
  const terminalCreate = useSyncExternalStore(
    model.terminals.subscribe,
    model.terminals.getSnapshot,
  );
  const isTerminalCreateActive = terminalCreate.tag !== "idle";
  const agentVisibility = useWorkspaceAgentVisibility(workspace);
  const agentsHydrated = useAgentsHydratedForTabs(workspace);
  const hasHydratedLayoutStore = useWorkspaceLayoutStoreHydrated();
  const pendingByDraftId = useCreateFlowStore((state) => state.pendingByDraftId);
  const reconcileTabs = useWorkspaceLayoutStore((state) => state.reconcileTabs);
  const { uiTabs } = useWorkspaceLayoutTabs(key);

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
  ]);
}

/** Puts a failed setup's tab in the workspace once, without taking focus. */
export function useSeedSetupTab(
  { serverId, workspaceId, key }: WorkspaceRef,
  isFocused: boolean,
): void {
  const { commands } = useWorkspaceScreenModel();
  const setupStatus = useWorkspace(serverId, workspaceId)?.setupStatus ?? null;
  const claimFailedSetupSurface = useWorkspaceSetupStore((state) => state.claimFailedSetupSurface);
  const { uiTabs } = useWorkspaceLayoutTabs(key);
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
