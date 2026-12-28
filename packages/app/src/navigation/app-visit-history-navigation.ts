import { router } from "expo-router";
import { useLayoutEffect, type RefObject } from "react";
import { confirmRouteLeaveIfDirty } from "./route-leave-guard";
import { pluginRegistry } from "@/plugins/registry";
import { parsePluginSurfaceRoute } from "@/plugins/routes";
import { resolvePluginSurfaceContribution } from "@/plugins/surface-contribution";
import {
  hasWorkspacePanelAgent,
  parseRegisteredPluginPanelParams,
  resolvePluginWorkspacePanel,
} from "@/plugins/workspace-panels/resolution";
import type { WorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import {
  navigateToWorkspace,
  type ActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceLayoutStore, type WorkspaceLayout } from "@/stores/workspace-layout-store";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import { canRestoreWorkspaceAgentTab } from "@/workspace-tabs/agent-visibility";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import {
  appVisitHistory,
  type ActiveVisitRoute,
  type AppVisit,
  type AppVisitDirection,
  type AppVisitReplay,
  type WorkspaceVisit,
} from "./app-visit-history";

type TerminalVisitAvailability = "available" | "closed" | "unavailable";

let currentPathname: string | undefined;
let pendingReplayBeforeNavigation: AppVisitReplay | undefined;

export function observeAppVisitHistoryPathname(
  pathname: string,
  activeWorkspace: ActiveWorkspaceSelection | null,
): void {
  if (currentPathname === pathname) return;
  currentPathname = pathname;
  if (pendingReplayBeforeNavigation) {
    appVisitHistory.cancelReplay(pendingReplayBeforeNavigation);
    pendingReplayBeforeNavigation = undefined;
  }
  appVisitHistory.observeRouteChange(activeWorkspace ?? parsePluginSurfaceRoute(pathname));
}

export function navigateAppVisitHistory(
  direction: AppVisitDirection,
  pathname: string,
  activeWorkspace: ActiveWorkspaceSelection | null,
): void {
  observeAppVisitHistoryPathname(pathname, activeWorkspace);
  appVisitHistory.enqueue(direction);
  replayNextVisit(activeWorkspace ?? parsePluginSurfaceRoute(pathname));
}

export function recordAppVisit(visit: AppVisit, selectedByReconciliation = false): void {
  if (appVisitHistory.record(visit, { selectedByReconciliation })) {
    // Screen observers run in layout effects. Apply the next shortcut after that commit.
    queueMicrotask(() => replayNextVisit(visit));
  }
}

export function useRecordWorkspaceVisit({
  serverId,
  workspaceId,
  pane,
  workspaceKey,
  layout,
  automaticSelectionLayout,
  routeFocused,
  workspaceExists,
  layoutHydrated,
  hasPendingOpen,
}: ActiveWorkspaceSelection & {
  pane: Pick<WorkspacePaneState, "activeTabId">;
  workspaceKey: string;
  layout: WorkspaceLayout | null;
  automaticSelectionLayout: RefObject<WorkspaceLayout | undefined>;
  routeFocused: boolean;
  workspaceExists: boolean;
  layoutHydrated: boolean;
  hasPendingOpen: boolean;
}): void {
  const tabId = pane.activeTabId;
  useLayoutEffect(() => {
    if (routeFocused && workspaceExists && layoutHydrated && !hasPendingOpen) {
      // Reconciliation runs in an earlier layout effect and may have selected a tab.
      const reconciledLayout = useWorkspaceLayoutStore.getState().layoutByWorkspace[workspaceKey];
      if ((reconciledLayout ?? null) !== layout) return;
      const automaticSelection = layout === automaticSelectionLayout.current;
      if (automaticSelection) automaticSelectionLayout.current = undefined;
      recordAppVisit({ kind: "workspace", serverId, workspaceId, tabId }, automaticSelection);
    }
  }, [
    routeFocused,
    workspaceExists,
    layoutHydrated,
    hasPendingOpen,
    serverId,
    workspaceId,
    tabId,
    workspaceKey,
    layout,
    automaticSelectionLayout,
  ]);
}

function isMainPaneTab(
  layout: ReturnType<typeof useWorkspaceLayoutStore.getState>,
  workspaceKey: string,
  tabId: string,
): boolean {
  // The history observer follows the focused workspace pane. Explorer selection is independent.
  const destination = layout.getTabDestination(workspaceKey, tabId);
  return destination?.kind === "pane" && destination.host === "main";
}

function replayNextVisit(activeRoute: ActiveVisitRoute, skippedVisits = new Set<AppVisit>()): void {
  const sessions = useSessionStore.getState().sessions;
  const layout = useWorkspaceLayoutStore.getState();
  const replay = appVisitHistory.takeNext(activeRoute, (candidate) => {
    if (skippedVisits.has(candidate)) return false;
    if (candidate.kind === "plugin") {
      const plugin = pluginRegistry
        .getSnapshot()
        .find(({ serverId, id }) => serverId === candidate.serverId && id === candidate.pluginId);
      return Boolean(resolvePluginSurfaceContribution(plugin ?? null, candidate.identity).surface);
    }

    const session = sessions[candidate.serverId];
    if (!session) return false;
    const workspace = resolveWorkspaceMapKeyByIdentity({
      workspaces: session.workspaces,
      workspaceId: candidate.workspaceId,
    });
    const key = buildWorkspaceTabPersistenceKey(candidate);
    if (!workspace || !key) return false;
    if (!candidate.tabId) {
      return !layout.getWorkspaceTabs(key).some(({ tabId }) => isMainPaneTab(layout, key, tabId));
    }

    if (!isMainPaneTab(layout, key, candidate.tabId)) return false;

    const target = layout
      .getWorkspaceTabs(key)
      .find((tab) => tab.tabId === candidate.tabId)?.target;
    if (target?.kind === "plugin") {
      if (
        target.context === "agent" &&
        !hasWorkspacePanelAgent(session, target.agentId, candidate.workspaceId)
      ) {
        return false;
      }
      const plugin = pluginRegistry
        .getSnapshot()
        .find(({ serverId, id }) => serverId === candidate.serverId && id === target.pluginId);
      const panel = resolvePluginWorkspacePanel(plugin ?? null, target);
      return panel !== null && parseRegisteredPluginPanelParams(panel, target).ok;
    }
    if (!target) return false;
    if (target.kind !== "agent") return true;
    return canRestoreWorkspaceAgentTab({
      workspaceId: candidate.workspaceId,
      directoryAgent: session.agents.get(target.agentId),
      agentDetail: session.agentDetails.get(target.agentId),
      agentsHydrated: session.hasHydratedAgents,
      pinned: layout.pinnedAgentIdsByWorkspace[key]?.has(target.agentId) ?? false,
    });
  });
  if (!replay) return;

  const confirmation = replay.visit.kind === "workspace" && confirmTerminalVisit(replay.visit);
  if (!confirmation) {
    applyReplay(replay);
    return;
  }
  pendingReplayBeforeNavigation = replay;
  void finishTerminalReplay(replay, confirmation, activeRoute, skippedVisits);
}

async function finishTerminalReplay(
  replay: AppVisitReplay,
  confirmation: Promise<TerminalVisitAvailability>,
  activeRoute: ActiveVisitRoute,
  skippedVisits: Set<AppVisit>,
): Promise<void> {
  const availability = await confirmation;
  if (pendingReplayBeforeNavigation !== replay) return;
  pendingReplayBeforeNavigation = undefined;

  if (availability === "available") {
    if (appVisitHistory.isCurrentReplay(replay)) applyReplay(replay);
  } else if (appVisitHistory.retryReplay(replay, { discardVisit: availability === "closed" })) {
    if (availability === "unavailable") skippedVisits.add(replay.visit);
    replayNextVisit(activeRoute, skippedVisits);
  }
}

function confirmTerminalVisit(visit: WorkspaceVisit): Promise<TerminalVisitAvailability> | null {
  const key = buildWorkspaceTabPersistenceKey(visit);
  const { tabId } = visit;
  if (!key || !tabId) return null;
  const target = useWorkspaceLayoutStore
    .getState()
    .getWorkspaceTabs(key)
    .find((tab) => tab.tabId === tabId)?.target;
  if (target?.kind !== "terminal") return null;

  // Hidden workspaces stop observing the terminal list, so a retained tab can outlive its PTY.
  const session = useSessionStore.getState().sessions[visit.serverId];
  const workspaceKey = resolveWorkspaceMapKeyByIdentity({
    workspaces: session?.workspaces,
    workspaceId: visit.workspaceId,
  });
  const directory = workspaceKey ? session?.workspaces.get(workspaceKey)?.workspaceDirectory : null;
  if (!session?.client || !directory) return Promise.resolve("unavailable");
  return session.client
    .listTerminals(directory, undefined, { workspaceId: visit.workspaceId })
    .then<TerminalVisitAvailability, TerminalVisitAvailability>(
      ({ terminals, complete }) => {
        // COMPAT(terminal-list-complete): older daemons omit the marker even on a successful list.
        if (!terminals.some(({ id }) => id === target.terminalId)) {
          return complete ? "closed" : "unavailable";
        }
        return isMainPaneTab(useWorkspaceLayoutStore.getState(), key, tabId)
          ? "available"
          : "unavailable";
      },
      () => "unavailable",
    );
}

function applyReplay(replay: AppVisitReplay): void {
  const approval = replay.navigateRoute ? confirmRouteLeaveIfDirty() : undefined;
  if (!approval) {
    dispatchReplay(replay);
    return;
  }
  pendingReplayBeforeNavigation = replay;
  void finishRouteApproval(replay, approval);
}

async function finishRouteApproval(
  replay: AppVisitReplay,
  approval: Promise<boolean>,
): Promise<void> {
  const approved = await approval.catch(() => false);
  if (pendingReplayBeforeNavigation !== replay) return;
  pendingReplayBeforeNavigation = undefined;
  if (!approved) {
    appVisitHistory.cancelReplay(replay);
  } else if (appVisitHistory.isCurrentReplay(replay)) {
    dispatchReplay(replay);
  }
}

function dispatchReplay(replay: AppVisitReplay): void {
  const { visit, navigateRoute } = replay;
  if (visit.kind === "plugin") {
    usePanelStore.getState().showMobileAgent();
    router.dismissTo(visit.href);
    return;
  }
  if (navigateRoute) {
    navigateToWorkspace({ serverId: visit.serverId, workspaceId: visit.workspaceId });
  }
  const key = buildWorkspaceTabPersistenceKey(visit);
  if (key) revealWorkspaceTab(key, visit.tabId);
}
