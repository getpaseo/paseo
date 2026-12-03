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
type ActiveVisitRoute = ActiveWorkspaceSelection | PluginScreenRoute | null;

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

export function createAppVisitHistory() {
  const visits: AppVisit[] = [];
  let cursor = -1;
  let observed: AppVisit | undefined;
  let replaying: { visit: AppVisit; index: number } | undefined;
  const queuedDirections: AppVisitDirection[] = [];

  return {
    record(visit: AppVisit) {
      const previous = observed;
      observed = visit;
      if (replaying && sameVisit(replaying.visit, visit)) {
        cursor = replaying.index;
        replaying = undefined;
        return queuedDirections.length > 0;
      }
      if (sameVisit(previous, visit)) return false;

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

    takeNext(
      activeRoute: ActiveVisitRoute,
      canRestore: (visit: AppVisit) => boolean,
    ): { visit: AppVisit; navigateRoute: boolean } | null {
      const current = visits[cursor];
      if (replaying && canRestore(replaying.visit)) return null;
      replaying = undefined;
      if (!current) {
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

          replaying = { visit, index };
          const sameActiveWorkspace =
            visit.kind === "workspace" && visitMatchesActiveRoute(visit, activeRoute);
          return { visit, navigateRoute: !sameActiveWorkspace };
        }
      }
      return null;
    },
  };
}

export const appVisitHistory = createAppVisitHistory();
