import { router } from "expo-router";
import { useLayoutEffect } from "react";
import { pluginRegistry } from "@/plugins/registry";
import { parsePluginSurfaceRoute } from "@/plugins/routes";
import { resolvePluginSurfaceContribution } from "@/plugins/surface-contribution";
import {
  navigateToWorkspace,
  type ActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import {
  appVisitHistory,
  type AppVisit,
  type AppVisitDirection,
  type WorkspaceVisit,
} from "./app-visit-history";

export function navigateAppVisitHistory(
  direction: AppVisitDirection,
  pathname: string,
  activeWorkspace: ActiveWorkspaceSelection | null,
): void {
  appVisitHistory.enqueue(direction);
  replayNextVisit(activeWorkspace ?? parsePluginSurfaceRoute(pathname));
}

export function recordAppVisit(visit: AppVisit): void {
  if (appVisitHistory.record(visit)) {
    // Screen observers run in layout effects. Apply the next shortcut after that commit.
    queueMicrotask(() => replayNextVisit(visit));
  }
}

export function useRecordWorkspaceVisit({
  serverId,
  workspaceId,
  tabId,
  routeFocused,
  workspaceExists,
  layoutHydrated,
  hasPendingOpen,
}: Omit<WorkspaceVisit, "kind"> & {
  routeFocused: boolean;
  workspaceExists: boolean;
  layoutHydrated: boolean;
  hasPendingOpen: boolean;
}): void {
  useLayoutEffect(() => {
    if (routeFocused && workspaceExists && layoutHydrated && !hasPendingOpen) {
      recordAppVisit({ kind: "workspace", serverId, workspaceId, tabId });
    }
  }, [routeFocused, workspaceExists, layoutHydrated, hasPendingOpen, serverId, workspaceId, tabId]);
}

function replayNextVisit(activeRoute: Parameters<typeof appVisitHistory.takeNext>[0]): void {
  const sessions = useSessionStore.getState().sessions;
  const layout = useWorkspaceLayoutStore.getState();
  const replay = appVisitHistory.takeNext(activeRoute, (candidate) => {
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
    const tabs = layout.getWorkspaceTabs(key);
    if (!candidate.tabId) return tabs.length === 0;
    const target = tabs.find((tab) => tab.tabId === candidate.tabId)?.target;
    if (target?.kind === "agent") {
      const directoryAgent = session.agents.get(target.agentId);
      const agent = directoryAgent ?? session.agentDetails.get(target.agentId);
      const pinned = layout.pinnedAgentIdsByWorkspace[key]?.has(target.agentId);
      // An archived agent can disappear from the active directory before reconciliation.
      if (agent?.archivedAt || (session.hasHydratedAgents && !directoryAgent && !pinned)) {
        return false;
      }
    }
    return layout.getTabDestination(key, candidate.tabId)?.kind === "pane";
  });
  if (!replay) return;

  const { visit, navigateRoute } = replay;
  if (visit.kind === "plugin") {
    router.dismissTo(visit.href);
    return;
  }
  if (navigateRoute) {
    navigateToWorkspace({ serverId: visit.serverId, workspaceId: visit.workspaceId });
  }
  const key = buildWorkspaceTabPersistenceKey(visit);
  if (key) revealWorkspaceTab(key, visit.tabId);
}
