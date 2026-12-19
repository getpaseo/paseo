import { useRouter, type Href } from "expo-router";
import { useCallback, useMemo } from "react";
import { useArchivedWorkspace, type ArchivedWorkspaceLookup } from "@/archived-workspaces";
import { supportsDesktopPaneSplits, useIsCompactFormFactor } from "@/constants/layout";
import { getHostRuntimeStore, useHostRuntimeSnapshot, useHosts } from "@/runtime/host-runtime";
import type { PostUnarchiveRevealHolds } from "@/screens/workspace/post-unarchive-reveal-holds";
import {
  canSyncVisibleAgents,
  usePostUnarchiveWorkspaceRouteState,
} from "@/screens/workspace/use-post-unarchive-handoff";
import { useVisibleAgentIds } from "@/screens/workspace/visible-agent-ids";
import type { WorkspaceRouteStateActions } from "@/screens/workspace/workspace-route-state-views";
import {
  resolveWorkspaceRouteState,
  selectGatedRouteState,
  type GatedWorkspaceRouteState,
  type WorkspaceRouteState,
} from "@/screens/workspace/workspace-route-state";
import {
  useHasHydratedAgents,
  type WorkspaceLayoutTabs,
} from "@/screens/workspace/workspace-selectors";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { useHasHydratedWorkspaces, useWorkspace } from "@/stores/session-store-hooks";
import {
  selectExplorerSidebarPaneId,
  selectPaneFocusSuspended,
  usePendingWorkspaceOpenTarget,
  useWorkspaceLayoutStore,
  useWorkspaceLayoutStoreHydrated,
} from "@/stores/workspace-layout-store";
import { buildHostRootRoute, buildSettingsHostRoute } from "@/utils/host-routes";
import { useWorkspaceRecovery } from "@/workspace-recovery/use-workspace-recovery";
import type { WorkspaceRecoveryModel } from "@/workspace-recovery/model";
import type { WorkspaceAgentVisibility } from "@/workspace-tabs/agent-visibility";
import { useIsExplorerSidebarOpen } from "@/workspace-tabs/explorer-sidebar";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import type { WorkspaceRef } from "@/workspace/ref";

const EMPTY_AGENT_IDS = new Set<string>();

/** What covers the workspace, and whether its content is mounted underneath. */
export interface WorkspaceGateCover {
  /** The route state shown over the workspace, or null when nothing covers it. */
  cover: GatedWorkspaceRouteState | null;
  /** The workspace content is mounted, possibly hidden behind the cover. */
  isContentMounted: boolean;
  /** The content is mounted behind the unarchiving gate, waiting to be revealed. */
  isHoldingHandoff: boolean;
}

export function coverWorkspace(input: {
  /** The route state to show. It stays `archived` while a post-unarchive handoff settles. */
  routeState: WorkspaceRouteState;
  isHoldingHandoff: boolean;
}): WorkspaceGateCover {
  const cover = selectGatedRouteState(input.routeState);
  return {
    cover,
    isContentMounted: cover === null || input.isHoldingHandoff,
    isHoldingHandoff: input.isHoldingHandoff,
  };
}

/** Whether a workspace can be shown, and what of it is on screen while the answer changes. */
export interface WorkspaceGateState extends WorkspaceGateCover {
  revealHolds: PostUnarchiveRevealHolds;
  /** The screen is focused and its panes are not hidden behind the gate. */
  isPaneRouteFocused: boolean;
  paneFocusSuspended: boolean;
  /** Agents whose timelines are on screen. The post-unarchive reveal waits for them. */
  visibleAgentIds: readonly string[];
  actions: WorkspaceRouteStateActions;
}

function useWorkspaceHostName(serverId: string): string {
  const hosts = useHosts();
  const host = useMemo(
    () => hosts.find((entry) => entry.serverId === serverId) ?? null,
    [hosts, serverId],
  );
  return host?.label?.trim() || serverId;
}

function useResolvedWorkspaceRouteState(input: {
  serverId: string;
  hostName: string;
  workspace: WorkspaceDescriptor | null;
  hasHydratedWorkspaces: boolean;
  recovery: WorkspaceRecoveryModel;
  isLookingUpArchive: boolean;
}): WorkspaceRouteState {
  const hostSnapshot = useHostRuntimeSnapshot(input.serverId);
  const hasRestoredCachedDirectory = useSessionStore(
    (state) => state.sessions[input.serverId]?.hasRestoredCachedDirectory ?? false,
  );
  return useMemo(
    () =>
      resolveWorkspaceRouteState({
        hostName: input.hostName,
        connectionStatus: hostSnapshot?.connectionStatus ?? "connecting",
        lastError: hostSnapshot?.lastError ?? null,
        helloRejection: hostSnapshot?.helloRejection ?? null,
        workspace: input.workspace,
        hasHydratedWorkspaces: input.hasHydratedWorkspaces,
        hasRestoredCachedDirectory,
        recovery: input.recovery,
        isLookingUpArchive: input.isLookingUpArchive,
      }),
    [
      input.hostName,
      hostSnapshot?.connectionStatus,
      hostSnapshot?.lastError,
      hostSnapshot?.helloRejection,
      input.workspace,
      input.hasHydratedWorkspaces,
      hasRestoredCachedDirectory,
      input.recovery,
      input.isLookingUpArchive,
    ],
  );
}

function shouldInspectWorkspaceRecovery(input: {
  hasHydratedWorkspaces: boolean;
  workspace: WorkspaceDescriptor | null;
  pendingOpenTarget: WorkspaceTabTarget | null;
  archive: ArchivedWorkspaceLookup;
}): boolean {
  if (!input.hasHydratedWorkspaces || input.workspace !== null) return false;
  // A lookup the host failed leaves the question open, and inspection can ask it again.
  if (input.archive.workspace !== null || input.archive.failed) return true;
  return input.pendingOpenTarget?.kind === "agent";
}

function useVisibleWorkspaceAgentIds(input: {
  workspaceKey: string;
  layoutTabs: WorkspaceLayoutTabs;
  isRouteFocused: boolean;
  routeStateKind: WorkspaceRouteState["kind"];
  hasActiveWorkspace: boolean;
}): string[] {
  const { workspaceKey } = input;
  const { workspaceLayout, uiTabs } = input.layoutTabs;
  const isCompact = useIsCompactFormFactor();
  const isFocusModeEnabled = usePanelStore((state) => state.desktop.focusModeEnabled);
  const explorerPaneId = useWorkspaceLayoutStore((state) =>
    selectExplorerSidebarPaneId(state, workspaceKey),
  );
  const explorerVisible = useIsExplorerSidebarOpen({ isCompact, workspaceKey });
  return useVisibleAgentIds({
    layout: workspaceLayout,
    tabs: uiTabs,
    routeFocused: canSyncVisibleAgents(
      input.isRouteFocused,
      input.routeStateKind,
      input.hasActiveWorkspace,
    ),
    focusedPaneOnly: isCompact || isFocusModeEnabled || !supportsDesktopPaneSplits(),
    explorerPaneId,
    explorerVisible,
  });
}

/** The route and hydration gate of one workspace screen. Render it with `WorkspaceGate`. */
export function useWorkspaceGate(
  workspace: WorkspaceRef,
  isRouteFocused: boolean,
  /** What the screen already reads, shared with the gate. */
  screen: { layoutTabs: WorkspaceLayoutTabs; agentVisibility: WorkspaceAgentVisibility },
): WorkspaceGateState {
  const { layoutTabs, agentVisibility } = screen;
  const { serverId, workspaceId, key: workspaceKey } = workspace;
  const router = useRouter();
  const descriptor = useWorkspace(serverId, workspaceId);
  const hasHydratedWorkspaces = useHasHydratedWorkspaces(serverId);
  const pendingOpenTarget = usePendingWorkspaceOpenTarget(workspaceKey);
  const archive = useArchivedWorkspace(descriptor ? null : workspace);
  const recovery = useWorkspaceRecovery({
    serverId,
    workspaceId,
    enabled: shouldInspectWorkspaceRecovery({
      hasHydratedWorkspaces,
      workspace: descriptor,
      pendingOpenTarget,
      archive,
    }),
  });
  const routeState = useResolvedWorkspaceRouteState({
    serverId,
    hostName: useWorkspaceHostName(serverId),
    workspace: descriptor,
    hasHydratedWorkspaces,
    recovery: recovery.state,
    isLookingUpArchive: archive.pending,
  });

  const visibleAgentIds = useVisibleWorkspaceAgentIds({
    workspaceKey,
    layoutTabs,
    isRouteFocused,
    routeStateKind: routeState.kind,
    hasActiveWorkspace: descriptor !== null,
  });
  const paneFocusSuspended = useWorkspaceLayoutStore((state) =>
    selectPaneFocusSuspended(state, workspaceKey),
  );
  const handoff = usePostUnarchiveWorkspaceRouteState({
    workspace,
    hasActiveWorkspace: descriptor !== null,
    hasHydratedWorkspaceLayoutStore: useWorkspaceLayoutStoreHydrated(),
    hasHydratedAgents: useHasHydratedAgents(serverId),
    autoOpenAgentIds: agentVisibility.autoOpenAgentIds,
    hiddenAgentIds: useWorkspaceLayoutStore(
      (state) => state.hiddenAgentIdsByWorkspace[workspaceKey] ?? EMPTY_AGENT_IDS,
    ),
    uiTabs: layoutTabs.uiTabs,
    visibleAgentIds,
    routeState,
    isRouteFocused,
    paneFocusSuspended,
  });

  const onRetryHost = useCallback(() => {
    void getHostRuntimeStore().runProbeCycleNow(serverId, { clearRefusals: true });
  }, [serverId]);
  const onManageHost = useCallback(() => {
    router.push(buildSettingsHostRoute(serverId) as Href);
  }, [serverId, router]);
  const onDismissMissingWorkspace = useCallback(() => {
    if (router.canGoBack()) {
      router.back();
      return;
    }
    router.replace(buildHostRootRoute(serverId) as Href);
  }, [serverId, router]);

  return {
    ...coverWorkspace({
      routeState: handoff.displayedRouteState,
      isHoldingHandoff: handoff.isHoldingHandoff,
    }),
    revealHolds: handoff.revealHolds,
    isPaneRouteFocused: handoff.isPaneRouteFocused,
    paneFocusSuspended: handoff.effectivePaneFocusSuspended,
    visibleAgentIds,
    actions: {
      onRetryHost,
      onManageHost,
      onDismissMissingWorkspace,
      onUnarchiveWorkspace: recovery.unarchive,
      onRetryRecoveryInspection: recovery.retryInspection,
    },
  };
}
