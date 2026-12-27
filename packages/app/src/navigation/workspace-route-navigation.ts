import type {
  NavigationAction,
  NavigationContainerRef,
  NavigationContainerRefWithCurrent,
} from "expo-router/react-navigation";
import { router, type Href } from "expo-router";
import {
  EMPTY_ROUTE_LOCATION,
  findFocusedHostStack,
  findStackKeyWithRoute,
  HOST_WORKSPACE_ROUTE_NAME,
  ROOT_HOST_ROUTE_NAME,
  sameHostNavigation,
  type RouteLocation,
} from "@/navigation/route-location";
import {
  encodeWorkspaceIdForPathSegment,
  getHostWorkspaceOpenParamFromPathname,
  parseHostWorkspaceRouteFromPathname,
} from "@/utils/host-routes";
import { workspaceRef } from "@/workspace/ref";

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
    sameHostNavigation(ref)?.cancel();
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
  return sameHostNavigation(rootNavigationRef)?.read() ?? EMPTY_ROUTE_LOCATION;
}

/**
 * The workspace on screen right now, read from the focused route, or null on any other screen
 * (Settings, New workspace, ...). Unlike a component's last render, it stays correct for work that
 * finishes after the screen that started it is gone.
 */
export function getFocusedWorkspaceSelection(): { serverId: string; workspaceId: string } | null {
  return getCurrentRouteLocation().activeWorkspace;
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
  const rootStackKey = findStackKeyWithRoute(
    rootState,
    ({ name }) => name === ROOT_HOST_ROUTE_NAME,
  );
  if (!rootStackKey) {
    return false;
  }

  const encodedWorkspaceId = encodeWorkspaceIdForPathSegment(selection.workspaceId);
  const open = getHostWorkspaceOpenParamFromPathname(route) ?? undefined;
  const leafParams = {
    serverId: selection.serverId,
    workspaceId: encodedWorkspaceId,
    ...(open ? { open } : {}),
  };

  // Case 1: Same-host and already focused on workspace/[workspaceId]/index -> REPLACE_PARAMS.
  const { serverId, workspaceId } = selection;
  if (sameHostNavigation(navigation)?.open(workspaceRef(serverId, workspaceId), leafParams)) {
    return true;
  }

  // Case 2: Same-host focused on another host leaf (e.g. plugin/agent/index) -> POP_TO inside hostStack.
  const focusedHost = findFocusedHostStack(rootState);
  if (focusedHost?.serverId === selection.serverId) {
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

  // Case 3 & 4: Cross-host switch OR returning from an app-wide route (/settings, /new, /schedules).
  // Dispatches POP_TO on rootStack targeting h/[serverId] so HostRouteLayout's unknown-host guard,
  // HostRouteProvider, and usePreventRemove on Settings/New all run normally.
  const action: NavigationAction = {
    type: "POP_TO",
    target: rootStackKey,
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
  if (!dispatchHostWorkspaceNavigation(route, navigation)) {
    deps.dismissTo(route);
  }
}
