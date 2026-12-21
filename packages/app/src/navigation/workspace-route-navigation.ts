import type {
  NavigationAction,
  NavigationContainerRef,
  NavigationContainerRefWithCurrent,
} from "expo-router/react-navigation";
import { router, type Href } from "expo-router";
import { deriveRouteLocationFromRootState, type RouteLocation } from "@/navigation/route-location";
import {
  decodeHostRouteSegment,
  decodeWorkspaceIdFromPathSegment,
  encodeWorkspaceIdForPathSegment,
  getHostWorkspaceOpenParamFromPathname,
  parseHostWorkspaceRouteFromPathname,
} from "@/utils/host-routes";

const ROOT_HOST_ROUTE_NAME = "h/[serverId]";
const HOST_WORKSPACE_ROUTE_NAME = "workspace/[workspaceId]/index";

interface NavigateToHostWorkspaceRouteDeps {
  dismissTo(route: string): void;
}

const defaultNavigateToHostWorkspaceRouteDeps: NavigateToHostWorkspaceRouteDeps = {
  dismissTo: (route) => router.dismissTo(route as Href),
};

let rootNavigationRef: NavigationContainerRefWithCurrent<ReactNavigation.RootParamList> | null =
  null;
let pendingIntent: { route: string; deps: NavigateToHostWorkspaceRouteDeps } | null = null;

export function registerWorkspaceRouteNavigationRef(
  ref: NavigationContainerRefWithCurrent<ReactNavigation.RootParamList>,
): () => void {
  rootNavigationRef = ref;
  const unsubscribe = ref.addListener("ready", flushPendingIntent);
  flushPendingIntent();
  return () => {
    unsubscribe();
    if (rootNavigationRef === ref) {
      rootNavigationRef = null;
    }
  };
}

/**
 * Synchronous imperative reader for the current route location from the root navigation container.
 * Never subscribes React components.
 */
export function getCurrentRouteLocation(): RouteLocation {
  const nav = rootNavigationRef?.current;
  if (!nav) {
    return deriveRouteLocationFromRootState(undefined);
  }
  const rootState = nav.getRootState() ?? nav.getState();
  return deriveRouteLocationFromRootState(rootState);
}

/**
 * The workspace on screen right now, read from the focused route, or null on any other screen
 * (Settings, New workspace, ...). Unlike a component's last render, it stays correct for work that
 * finishes after the screen that started it is gone.
 */
export function getFocusedWorkspaceSelection(): { serverId: string; workspaceId: string } | null {
  // Typed routes narrow the container's route to `never`; this only reads name and params.
  const route = rootNavigationRef?.current?.getCurrentRoute() as
    | { name: string; params?: { serverId?: unknown; workspaceId?: unknown } }
    | undefined;
  if (route?.name !== HOST_WORKSPACE_ROUTE_NAME) {
    return null;
  }
  const params = route.params;
  if (typeof params?.serverId !== "string" || typeof params.workspaceId !== "string") {
    return null;
  }
  const serverId = decodeHostRouteSegment(params.serverId).trim();
  const workspaceId = decodeWorkspaceIdFromPathSegment(params.workspaceId);
  return serverId && workspaceId ? { serverId, workspaceId } : null;
}

interface MountedRouteStack {
  key: string;
  focusedRouteName: string | null;
}

interface NavigationStateCandidate {
  index?: unknown;
  key?: unknown;
  routes?: unknown;
}

interface NavigationRouteCandidate {
  key?: unknown;
  name?: unknown;
  params?: unknown;
  state?: unknown;
}

function getFocusedRouteInState(state: unknown): {
  stackKey: string | null;
  route: NavigationRouteCandidate;
} | null {
  if (!state || typeof state !== "object") {
    return null;
  }
  const candidate = state as NavigationStateCandidate;
  if (!Array.isArray(candidate.routes) || candidate.routes.length === 0) {
    return null;
  }
  const focusedIndex =
    typeof candidate.index === "number" &&
    Number.isInteger(candidate.index) &&
    candidate.index >= 0 &&
    candidate.index < candidate.routes.length
      ? candidate.index
      : candidate.routes.length - 1;
  const route = candidate.routes[focusedIndex];
  if (!route || typeof route !== "object") {
    return null;
  }
  return {
    stackKey: typeof candidate.key === "string" ? candidate.key : null,
    route: route as NavigationRouteCandidate,
  };
}

function getStringParam(params: unknown, key: string): string | null {
  if (!params || typeof params !== "object") return null;
  const value = (params as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

interface FocusedHostStack {
  serverId: string;
  hostStackKey: string;
  hostState: unknown;
}

function findFocusedHostStack(rootState: unknown): FocusedHostStack | null {
  let current: unknown = rootState;
  while (current) {
    const focused = getFocusedRouteInState(current);
    if (!focused) return null;
    if (focused.route.name === ROOT_HOST_ROUTE_NAME) {
      const rawServerId = getStringParam(focused.route.params, "serverId");
      const serverId = rawServerId ? decodeHostRouteSegment(rawServerId).trim() : null;
      const hostState = focused.route.state;
      const hostStackKey =
        hostState &&
        typeof hostState === "object" &&
        typeof (hostState as NavigationStateCandidate).key === "string"
          ? ((hostState as NavigationStateCandidate).key as string)
          : null;
      if (!serverId || !hostStackKey) {
        return null;
      }
      return { serverId, hostStackKey, hostState };
    }
    current = focused.route.state;
  }
  return null;
}

interface FocusedHostWorkspaceRoute {
  hostServerId: string;
  hostStackKey: string;
  routeKey: string;
  encodedWorkspaceId: string | null;
  open: string | undefined;
}

function findFocusedHostWorkspaceRoute(rootState: unknown): FocusedHostWorkspaceRoute | null {
  const focusedHost = findFocusedHostStack(rootState);
  if (!focusedHost) return null;
  const focusedLeaf = getFocusedRouteInState(focusedHost.hostState);
  if (!focusedLeaf || focusedLeaf.route.name !== HOST_WORKSPACE_ROUTE_NAME) {
    return null;
  }
  if (typeof focusedLeaf.route.key !== "string") {
    return null;
  }
  const rawWorkspaceId = getStringParam(focusedLeaf.route.params, "workspaceId");
  const open = getStringParam(focusedLeaf.route.params, "open") ?? undefined;
  return {
    hostServerId: focusedHost.serverId,
    hostStackKey: focusedHost.hostStackKey,
    routeKey: focusedLeaf.route.key,
    encodedWorkspaceId: rawWorkspaceId,
    open,
  };
}

function findStackWithMountedRouteName(
  state: unknown,
  routeName: string,
): MountedRouteStack | null {
  if (!state || typeof state !== "object") {
    return null;
  }

  const candidate = state as NavigationStateCandidate;

  if (!Array.isArray(candidate.routes)) {
    return null;
  }

  if (
    typeof candidate.key === "string" &&
    candidate.routes.some(
      (route) =>
        !!route && typeof route === "object" && (route as { name?: unknown }).name === routeName,
    )
  ) {
    const focused = getFocusedRouteInState(candidate);
    const focusedRouteName =
      focused && typeof focused.route.name === "string" ? focused.route.name : null;
    return {
      key: candidate.key,
      focusedRouteName,
    };
  }

  for (const route of candidate.routes) {
    if (!route || typeof route !== "object") {
      continue;
    }
    const childStack = findStackWithMountedRouteName(
      (route as { state?: unknown }).state,
      routeName,
    );
    if (childStack) {
      return childStack;
    }
  }

  return null;
}

function dispatchHostWorkspaceNavigation(
  route: string,
  navigation: NavigationContainerRef<ReactNavigation.RootParamList>,
): boolean {
  const selection = parseHostWorkspaceRouteFromPathname(route);
  if (!selection) {
    return false;
  }

  const rootState = navigation.getRootState() ?? navigation.getState();
  const hostStack = findStackWithMountedRouteName(rootState, ROOT_HOST_ROUTE_NAME);
  if (!hostStack) {
    return false;
  }

  const encodedWorkspaceId = encodeWorkspaceIdForPathSegment(selection.workspaceId);
  const open = getHostWorkspaceOpenParamFromPathname(route);
  const leafParams = {
    serverId: selection.serverId,
    workspaceId: encodedWorkspaceId,
    ...(open ? { open } : {}),
  };

  // Case 1: Same-host and already focused on workspace/[workspaceId]/index -> direct REPLACE_PARAMS.
  // Bypasses Expo Router's routingQueue root render, lets StaticContainer skip RootLayout and
  // HostRouteLayout, and replaces params wholesale so stale query keys cannot linger.
  const focusedWorkspace = findFocusedHostWorkspaceRoute(rootState);
  if (focusedWorkspace && focusedWorkspace.hostServerId === selection.serverId) {
    if (
      focusedWorkspace.encodedWorkspaceId === encodedWorkspaceId &&
      focusedWorkspace.open === (open ?? undefined)
    ) {
      return true;
    }
    navigation.dispatch({
      type: "REPLACE_PARAMS",
      target: focusedWorkspace.hostStackKey,
      source: focusedWorkspace.routeKey,
      payload: { params: leafParams },
    } as NavigationAction);
    return true;
  }

  // Case 2: Same-host focused on another host leaf (e.g. plugin/agent/index) -> POP_TO inside hostStack.
  if (focusedWorkspace === null) {
    const focusedHost = findFocusedHostStack(rootState);
    if (focusedHost && focusedHost.serverId === selection.serverId) {
      navigation.dispatch({
        type: "POP_TO",
        target: focusedHost.hostStackKey,
        payload: {
          name: HOST_WORKSPACE_ROUTE_NAME,
          params: leafParams,
        },
      } as NavigationAction);
      return true;
    }
  }

  // Case 3 & 4: Cross-host switch OR returning from an app-wide route (/settings, /new, /schedules).
  // Dispatches POP_TO on rootStack targeting h/[serverId] so HostRouteLayout's unknown-host guard,
  // HostRouteProvider, and usePreventRemove on Settings/New all run normally.
  const action: NavigationAction = {
    type: "POP_TO",
    target: hostStack.key,
    payload: {
      name: ROOT_HOST_ROUTE_NAME,
      params: {
        serverId: selection.serverId,
        screen: HOST_WORKSPACE_ROUTE_NAME,
        params: leafParams,
        // React Navigation consumes this nested hint when resolving the host child screen.
        // The browser-route canonicalizer strips the resulting ?pop=true URL artifact.
        // Removing it lets repeated /new -> workspace hops append hidden deck entries.
        pop: true,
      },
    },
  };
  navigation.dispatch(action);
  return true;
}

export function navigateToHostWorkspaceRoute(
  route: string,
  deps: NavigateToHostWorkspaceRouteDeps = defaultNavigateToHostWorkspaceRouteDeps,
): void {
  pendingIntent = { route, deps };
  flushPendingIntent();
}

function flushPendingIntent(): void {
  const navigation = rootNavigationRef?.current;
  if (!pendingIntent || !navigation?.isReady()) return;

  const { route, deps } = pendingIntent;
  pendingIntent = null;
  if (!dispatchHostWorkspaceNavigation(route, navigation)) deps.dismissTo(route);
}
