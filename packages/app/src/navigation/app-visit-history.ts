import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { buildPluginSurfaceRoute } from "@/plugins/routes";
import type { PluginSurfaceContributionIdentity } from "@/plugins/surface-contribution";

export interface WorkspaceVisit extends ActiveWorkspaceSelection {
  kind: "workspace";
  tabId: string | null;
}

interface PluginScreenRoute {
  serverId: string;
  pluginId: string;
  identity: PluginSurfaceContributionIdentity;
}

interface PluginScreenVisit extends PluginScreenRoute {
  kind: "plugin";
  href: ReturnType<typeof buildPluginSurfaceRoute>;
}

export type AppVisit = WorkspaceVisit | PluginScreenVisit;
export type AppVisitDirection = -1 | 1;
export type ActiveVisitRoute = ActiveWorkspaceSelection | PluginScreenRoute | null;
export interface AppVisitReplay {
  visit: AppVisit;
  navigateRoute: boolean;
}

const MAX_VISITS = 100;

function sameWorkspace(a: ActiveWorkspaceSelection | undefined, b: ActiveWorkspaceSelection) {
  return a?.serverId === b.serverId && a.workspaceId === b.workspaceId;
}

function visitMatchesActiveRoute(visit: AppVisit | undefined, route: ActiveVisitRoute): boolean {
  if (!visit || !route) return false;
  if (visit.kind === "workspace") return "workspaceId" in route && sameWorkspace(route, visit);
  return (
    "pluginId" in route &&
    route.serverId === visit.serverId &&
    route.pluginId === visit.pluginId &&
    route.identity.kind === visit.identity.kind &&
    route.identity.id === visit.identity.id
  );
}

function sameVisitRoute(a: AppVisit | undefined, b: AppVisit) {
  if (b.kind === "plugin") return a?.kind === "plugin" && a.href === b.href;
  return a?.kind === "workspace" && sameWorkspace(a, b);
}

function sameVisit(a: AppVisit | undefined, b: AppVisit) {
  if (!sameVisitRoute(a, b)) return false;
  return b.kind === "plugin" || (a?.kind === "workspace" && a.tabId === b.tabId);
}

function acknowledgesReplay(replay: AppVisitReplay, visit: AppVisit): boolean {
  const target = replay.visit;
  if (replay.navigateRoute && target.kind === "workspace" && target.tabId === null) {
    return sameVisitRoute(visit, target);
  }
  return sameVisit(target, visit);
}

export function createAppVisitHistory() {
  const visits: AppVisit[] = [];
  let cursor = -1;
  let observed: AppVisit | undefined;
  let replaying:
    | { replay: AppVisitReplay; index: number; direction: AppVisitDirection }
    | undefined;
  const queuedDirections: AppVisitDirection[] = [];

  function cancelReplay(replay: AppVisitReplay): void {
    if (replaying?.replay !== replay) return;
    replaying = undefined;
    queuedDirections.length = 0;
  }

  return {
    record(visit: AppVisit, { selectedByReconciliation = false } = {}) {
      const previous = observed;
      observed = visit;
      if (replaying && acknowledgesReplay(replaying.replay, visit)) {
        cursor = replaying.index;
        visits[cursor] = visit;
        replaying = undefined;
        return queuedDirections.length > 0;
      }
      if (sameVisit(previous, visit)) return false;

      if (
        selectedByReconciliation &&
        previous?.kind === "workspace" &&
        sameVisit(visits[cursor], previous) &&
        sameVisitRoute(visit, previous)
      ) {
        visits[cursor] = visit;
        return false;
      }

      replaying = undefined;
      queuedDirections.length = 0;
      visits.splice(cursor + 1, visits.length, visit);
      if (visits.length > MAX_VISITS) visits.shift();
      cursor = visits.length - 1;
      return false;
    },

    enqueue(direction: AppVisitDirection) {
      queuedDirections.push(direction);
    },

    isCurrentReplay(replay: AppVisitReplay): boolean {
      return replaying?.replay === replay;
    },

    cancelReplay,

    observeRouteChange(route: ActiveVisitRoute): void {
      // A detour can unmount a scheduled workspace before its layout effect records the visit.
      if (replaying && !visitMatchesActiveRoute(replaying.replay.visit, route)) {
        cancelReplay(replaying.replay);
      }
    },

    retryReplay(replay: AppVisitReplay, { discardVisit = false } = {}): boolean {
      if (replaying?.replay !== replay) return false;
      queuedDirections.unshift(replaying.direction);
      replaying = undefined;
      if (discardVisit) {
        for (let index = visits.length - 1; index >= 0; index -= 1) {
          if (!sameVisit(visits[index], replay.visit)) continue;
          visits.splice(index, 1);
          if (index <= cursor) cursor -= 1;
        }
      }
      return true;
    },

    takeNext(
      activeRoute: ActiveVisitRoute,
      canRestore: (visit: AppVisit) => boolean,
    ): AppVisitReplay | null {
      const current = visits[cursor];
      if (replaying && canRestore(replaying.replay.visit)) return null;
      replaying = undefined;
      if (visits.length === 0) {
        queuedDirections.length = 0;
        return null;
      }

      const onObservedRoute = visitMatchesActiveRoute(observed, activeRoute);
      // Dispatch one replay at a time so a reversal cannot share a route commit with its source.
      for (
        let direction = queuedDirections.shift();
        direction;
        direction = queuedDirections.shift()
      ) {
        const returningFromDetour = direction === -1 && !onObservedRoute;
        const start = returningFromDetour ? cursor : cursor + direction;
        for (let index = start; index >= 0 && index < visits.length; index += direction) {
          const visit = visits[index];
          if ((!returningFromDetour && sameVisit(current, visit)) || !canRestore(visit)) continue;

          const sameActiveWorkspace =
            visit.kind === "workspace" && visitMatchesActiveRoute(visit, activeRoute);
          const replay = { visit, navigateRoute: !sameActiveWorkspace };
          replaying = { replay, index, direction };
          return replay;
        }
      }
      return null;
    },
  };
}

export const appVisitHistory = createAppVisitHistory();
