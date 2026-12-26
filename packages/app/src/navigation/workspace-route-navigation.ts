import type {
  NavigationAction,
  NavigationContainerRef,
  NavigationContainerRefWithCurrent,
} from "expo-router/react-navigation";
import { router, type Href } from "expo-router";
import {
  applyPendingSameHostWorkspace,
  cancelPendingSameHostWorkspace,
  consumePendingSameHostWorkspace,
  deriveRouteLocationFromRootState,
  findFocusedHostStack,
  findFocusedHostWorkspaceRoute,
  getFocusedRouteFromNavigationState,
  getPendingSameHostWorkspace,
  HOST_WORKSPACE_ROUTE_NAME,
  isNavigationStateLike,
  ROOT_HOST_ROUTE_NAME,
  setPendingSameHostWorkspace,
  type PendingSameHostWorkspace,
  type RouteLocation,
} from "@/navigation/route-location";
import {
  buildHostWorkspaceRoute,
  encodeWorkspaceIdForPathSegment,
  getHostWorkspaceOpenParamFromPathname,
  parseHostWorkspaceRouteFromPathname,
} from "@/utils/host-routes";

// Every action-dispatching method on React Navigation's container object (CommonActions methods in
// BaseNavigationContainer close over the local `dispatch`, so wrapping `dispatch` alone is not
// enough to catch `navigation.navigate(...)`, `navigation.goBack()`, etc.).
const BARRIER_METHODS = [
  "dispatch",
  "resetRoot",
  "navigate",
  "goBack",
  "reset",
  "setParams",
  "replaceParams",
  "preload",
  "popTo",
] as const;

interface NavigateToHostWorkspaceRouteDeps {
  dismissTo(route: string): void;
}

const defaultNavigateToHostWorkspaceRouteDeps: NavigateToHostWorkspaceRouteDeps = {
  dismissTo: (route) => router.dismissTo(route as Href),
};

interface DispatchBarrier {
  readonly nav: NavigationContainerRef<ReactNavigation.RootParamList>;
  readonly originalDispatch: (action: NavigationAction) => void;
  flushing: boolean;
  restore(): void;
}

let rootNavigationRef: NavigationContainerRefWithCurrent<ReactNavigation.RootParamList> | null =
  null;
let pendingIntent: { route: string; deps: NavigateToHostWorkspaceRouteDeps } | null = null;
const barrierByNav = new WeakMap<object, DispatchBarrier>();

function buildReplaceParamsAction(pending: PendingSameHostWorkspace): NavigationAction {
  return {
    type: "REPLACE_PARAMS",
    target: pending.hostStackKey,
    source: pending.routeKey,
    payload: { params: pending.params },
  } as NavigationAction;
}

function flushPendingSameHostReplaceParams(
  navigation: NavigationContainerRef<ReactNavigation.RootParamList>,
): void {
  const pending = consumePendingSameHostWorkspace(navigation);
  if (!pending) return;

  const rootState = navigation.getRootState?.() ?? navigation.getState?.();
  const base = deriveRouteLocationFromRootState(rootState);
  if (applyPendingSameHostWorkspace(rootState, base, pending).stale) {
    return;
  }

  const barrier = barrierByNav.get(navigation);
  const dispatchAction = barrier
    ? barrier.originalDispatch
    : (action: NavigationAction) => navigation.dispatch(action);
  if (barrier) {
    barrier.flushing = true;
  }
  try {
    dispatchAction(buildReplaceParamsAction(pending));
  } finally {
    if (barrier) {
      barrier.flushing = false;
    }
  }
}

function installDispatchBarrier(
  nav: NavigationContainerRef<ReactNavigation.RootParamList>,
): DispatchBarrier {
  const existing = barrierByNav.get(nav);
  if (existing) {
    return existing;
  }

  const navRecord = nav as unknown as Record<string, unknown>;
  const savedMethods = new Map<string, (...args: unknown[]) => unknown>();
  const rawDispatch = navRecord.dispatch as ((action: NavigationAction) => void) | undefined;
  const originalDispatch = rawDispatch ? rawDispatch.bind(nav) : () => {};

  const barrier: DispatchBarrier = {
    nav,
    originalDispatch,
    flushing: false,
    restore() {
      for (const [name, fn] of savedMethods) {
        navRecord[name] = fn;
      }
      savedMethods.clear();
      unsubscribeAction();
      barrierByNav.delete(nav);
    },
  };

  for (const name of BARRIER_METHODS) {
    const candidate = navRecord[name];
    if (typeof candidate !== "function") continue;
    const original = candidate as (...args: unknown[]) => unknown;
    savedMethods.set(name, original);
    navRecord[name] = (...args: unknown[]) => {
      if (!barrier.flushing) {
        flushPendingSameHostReplaceParams(nav);
      }
      return original.apply(nav, args);
    };
  }

  // Safety net for actions dispatched via a nested screen's `useNavigation()` directly (bypassing
  // the root container ref). If a pending same-host override is still queued, either drop it when
  // the incoming action already replaced that route's params, or flush it in a microtask so the
  // underlying host stack entry still records the active workspace.
  const unsubscribeAction = nav.addListener("__unsafe_action__", (event) => {
    if (barrier.flushing) return;
    const pending = getPendingSameHostWorkspace(nav);
    if (!pending) return;
    const action = (event as { data?: { action?: NavigationAction } })?.data?.action;
    if (
      action &&
      action.type === "REPLACE_PARAMS" &&
      action.target === pending.hostStackKey &&
      action.source === pending.routeKey
    ) {
      cancelPendingSameHostWorkspace(nav, false);
      return;
    }
    queueMicrotask(() => {
      const stillPending = consumePendingSameHostWorkspace(nav);
      if (!stillPending) return;
      const rootState = nav.getRootState?.() ?? nav.getState?.();
      if (!hasMountedHostWorkspaceRoute(rootState, stillPending)) return;
      barrier.flushing = true;
      try {
        originalDispatch(buildReplaceParamsAction(stillPending));
      } finally {
        barrier.flushing = false;
      }
    });
  });

  barrierByNav.set(nav, barrier);
  return barrier;
}

function hasMountedHostWorkspaceRoute(state: unknown, pending: PendingSameHostWorkspace): boolean {
  if (!isNavigationStateLike(state)) return false;
  const routes = state.routes as readonly unknown[];
  if (state.key === pending.hostStackKey) {
    return routes.some(
      (route) =>
        !!route &&
        typeof route === "object" &&
        (route as { key?: unknown; name?: unknown }).key === pending.routeKey &&
        (route as { name?: unknown }).name === HOST_WORKSPACE_ROUTE_NAME,
    );
  }
  for (const route of routes) {
    if (route && typeof route === "object") {
      if (hasMountedHostWorkspaceRoute((route as { state?: unknown }).state, pending)) {
        return true;
      }
    }
  }
  return false;
}

export function registerWorkspaceRouteNavigationRef(
  ref: NavigationContainerRefWithCurrent<ReactNavigation.RootParamList>,
): () => void {
  rootNavigationRef = ref;
  let activeBarrier: DispatchBarrier | null = null;
  const ensureBarrier = () => {
    const nav = ref.current;
    if (!nav) return;
    if (activeBarrier && activeBarrier.nav !== nav) {
      activeBarrier.restore();
      activeBarrier = null;
    }
    if (!activeBarrier) {
      activeBarrier = installDispatchBarrier(nav);
    }
  };
  const onReady = () => {
    ensureBarrier();
    flushPendingIntent();
  };
  const unsubscribe = ref.addListener("ready", onReady);
  onReady();
  return () => {
    unsubscribe();
    const nav = activeBarrier?.nav ?? ref.current;
    if (nav) {
      cancelPendingSameHostWorkspace(nav, false);
    }
    activeBarrier?.restore();
    activeBarrier = null;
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
  const rootState = nav.getRootState?.() ?? nav.getState?.();
  const base = deriveRouteLocationFromRootState(rootState);
  const pending = getPendingSameHostWorkspace(nav);
  const { location, stale } = applyPendingSameHostWorkspace(rootState, base, pending);
  if (stale) {
    consumePendingSameHostWorkspace(nav);
  }
  return location;
}

/**
 * The workspace on screen right now, read from the focused route, or null on any other screen
 * (Settings, New workspace, ...). Unlike a component's last render, it stays correct for work that
 * finishes after the screen that started it is gone.
 */
export function getFocusedWorkspaceSelection(): { serverId: string; workspaceId: string } | null {
  return getCurrentRouteLocation().activeWorkspace;
}

interface MountedRouteStack {
  key: string;
  focusedRouteName: string | null;
}

function findStackWithMountedRouteName(
  state: unknown,
  routeName: string,
): MountedRouteStack | null {
  if (!isNavigationStateLike(state)) {
    return null;
  }
  const routes = state.routes as readonly unknown[];

  if (
    typeof state.key === "string" &&
    routes.some(
      (route) =>
        !!route && typeof route === "object" && (route as { name?: unknown }).name === routeName,
    )
  ) {
    const focusedRoute = getFocusedRouteFromNavigationState(state);
    const focusedRouteName =
      focusedRoute && typeof focusedRoute.name === "string" ? focusedRoute.name : null;
    return {
      key: state.key,
      focusedRouteName,
    };
  }

  for (const route of routes) {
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

function dispatchSameHostWorkspaceSwitch(input: {
  navigation: NavigationContainerRef<ReactNavigation.RootParamList>;
  focusedWorkspace: NonNullable<ReturnType<typeof findFocusedHostWorkspaceRoute>>;
  selection: { serverId: string; workspaceId: string };
  encodedWorkspaceId: string;
  open: string | undefined;
  leafParams: { serverId: string; workspaceId: string; open?: string };
}): void {
  const { navigation, focusedWorkspace, selection, encodedWorkspaceId, open, leafParams } = input;
  if (open === undefined && focusedWorkspace.open === undefined) {
    if (focusedWorkspace.encodedWorkspaceId === encodedWorkspaceId) {
      cancelPendingSameHostWorkspace(navigation);
      return;
    }
    const pending = getPendingSameHostWorkspace(navigation);
    if (
      pending &&
      pending.hostStackKey === focusedWorkspace.hostStackKey &&
      pending.routeKey === focusedWorkspace.routeKey &&
      pending.encodedWorkspaceId === encodedWorkspaceId
    ) {
      return;
    }
    setPendingSameHostWorkspace(
      navigation,
      {
        serverId: selection.serverId,
        workspaceId: selection.workspaceId,
        encodedWorkspaceId,
        hostStackKey: focusedWorkspace.hostStackKey,
        routeKey: focusedWorkspace.routeKey,
        pathname: buildHostWorkspaceRoute(selection.serverId, selection.workspaceId),
        params: {
          serverId: selection.serverId,
          workspaceId: encodedWorkspaceId,
        },
      },
      () => flushPendingSameHostReplaceParams(navigation),
    );
    return;
  }

  if (
    focusedWorkspace.encodedWorkspaceId === encodedWorkspaceId &&
    focusedWorkspace.open === open
  ) {
    cancelPendingSameHostWorkspace(navigation);
    return;
  }
  cancelPendingSameHostWorkspace(navigation, false);
  navigation.dispatch({
    type: "REPLACE_PARAMS",
    target: focusedWorkspace.hostStackKey,
    source: focusedWorkspace.routeKey,
    payload: { params: leafParams },
  } as NavigationAction);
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
  const open = getHostWorkspaceOpenParamFromPathname(route) ?? undefined;
  const leafParams = {
    serverId: selection.serverId,
    workspaceId: encodedWorkspaceId,
    ...(open ? { open } : {}),
  };

  // Case 1: Same-host and already focused on workspace/[workspaceId]/index -> REPLACE_PARAMS.
  // For standard switches without `?open=`, update RouteLocationStore optimistically at t=0 and
  // defer the 77-component RN-nav REPLACE_PARAMS commit past the destination workspace render.
  // Any non-Case-1 dispatch or Back action flushes the pending REPLACE_PARAMS synchronously first.
  const focusedWorkspace = findFocusedHostWorkspaceRoute(rootState);
  if (focusedWorkspace && focusedWorkspace.hostServerId === selection.serverId) {
    dispatchSameHostWorkspaceSwitch({
      navigation,
      focusedWorkspace,
      selection,
      encodedWorkspaceId,
      open,
      leafParams,
    });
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
  if (!dispatchHostWorkspaceNavigation(route, navigation)) {
    flushPendingSameHostReplaceParams(navigation);
    deps.dismissTo(route);
  }
}
