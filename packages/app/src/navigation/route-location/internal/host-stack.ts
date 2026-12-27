import { decodeHostRouteSegment, encodeWorkspaceIdForPathSegment } from "@/utils/host-routes";
import type { WorkspaceRef } from "@/workspace/ref";
import {
  getFocusedRouteFromNavigationState,
  isNavigationStateLike,
  type NavigationRouteLike,
} from "./derive-route-location";

export const ROOT_HOST_ROUTE_NAME = "h/[serverId]";
export const HOST_WORKSPACE_ROUTE_NAME = "workspace/[workspaceId]/index";

/** The params of a host's workspace route. `workspaceId` is encoded as a path segment. */
export interface HostWorkspaceRouteParams {
  readonly serverId: string;
  readonly workspaceId: string;
  readonly open?: string;
}

export function hostWorkspaceRouteParams(
  workspace: WorkspaceRef,
  openIntent?: string,
): HostWorkspaceRouteParams {
  return {
    serverId: workspace.serverId,
    workspaceId: encodeWorkspaceIdForPathSegment(workspace.workspaceId),
    ...(openIntent ? { open: openIntent } : {}),
  };
}

interface FocusedHostStack {
  readonly serverId: string;
  readonly hostStackKey: string;
  readonly hostState: unknown;
}

interface FocusedHostWorkspaceRoute {
  readonly hostServerId: string;
  readonly hostStackKey: string;
  readonly routeKey: string;
  readonly encodedWorkspaceId: string | null;
  readonly open: string | undefined;
}

function getStringParam(params: unknown, key: string): string | null {
  if (!params || typeof params !== "object") return null;
  const value = (params as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function findFocusedHostStack(rootState: unknown): FocusedHostStack | null {
  let current: unknown = rootState;
  while (current) {
    const focusedRoute = getFocusedRouteFromNavigationState(current);
    if (!focusedRoute) return null;
    if (focusedRoute.name === ROOT_HOST_ROUTE_NAME) {
      const rawServerId = getStringParam(focusedRoute.params, "serverId");
      const serverId = rawServerId ? decodeHostRouteSegment(rawServerId).trim() : null;
      const hostState = focusedRoute.state;
      const hostStackKey =
        isNavigationStateLike(hostState) && typeof hostState.key === "string"
          ? hostState.key
          : null;
      return serverId && hostStackKey ? { serverId, hostStackKey, hostState } : null;
    }
    current = focusedRoute.state;
  }
  return null;
}

export function findFocusedHostWorkspaceRoute(
  rootState: unknown,
): FocusedHostWorkspaceRoute | null {
  const focusedHost = findFocusedHostStack(rootState);
  if (!focusedHost) return null;
  const focusedLeaf = getFocusedRouteFromNavigationState(focusedHost.hostState);
  if (
    !focusedLeaf ||
    focusedLeaf.name !== HOST_WORKSPACE_ROUTE_NAME ||
    typeof focusedLeaf.key !== "string"
  ) {
    return null;
  }
  return {
    hostServerId: focusedHost.serverId,
    hostStackKey: focusedHost.hostStackKey,
    routeKey: focusedLeaf.key,
    encodedWorkspaceId: getStringParam(focusedLeaf.params, "workspaceId"),
    open: getStringParam(focusedLeaf.params, "open") ?? undefined,
  };
}

/** The key of the outermost mounted stack with a matching route, focused or covered. */
export function findStackKeyWithRoute(
  state: unknown,
  matches: (route: NavigationRouteLike) => boolean,
): string | null {
  if (!isNavigationStateLike(state)) return null;
  const routes = (state.routes as readonly (NavigationRouteLike | null | undefined)[]).filter(
    (route) => !!route && typeof route === "object",
  ) as NavigationRouteLike[];
  if (typeof state.key === "string" && routes.some(matches)) return state.key;
  for (const route of routes) {
    const nested = findStackKeyWithRoute(route.state, matches);
    if (nested) return nested;
  }
  return null;
}
