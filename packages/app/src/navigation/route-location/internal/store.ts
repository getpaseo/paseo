import {
  deriveRouteLocationFromPathname,
  deriveRouteLocationFromRootState,
  EMPTY_ROUTE_LOCATION,
  type RouteLocation,
} from "./derive-route-location";

export interface RouteLocationStore {
  /** Cached snapshot for `useSyncExternalStore` (referentially stable between updates). */
  getSnapshot(): RouteLocation;
  /** Synchronous live read for event callbacks (reads directly from navigation state when live). */
  getCurrentLocation(): RouteLocation;
  subscribe(listener: () => void): () => void;
}

export interface NavigationStateSource {
  getRootState(): unknown;
  getState?: () => unknown;
  addListener(event: "state" | "ready", listener: () => void): () => void;
}

export interface MemoryRouteLocationStore extends RouteLocationStore {
  setPathname(
    pathname: string,
    options?: {
      rootRouteKey?: string | null;
      focusedRouteName?: string | null;
      focusedParams?: Readonly<Record<string, unknown>>;
    },
  ): void;
  setRootState(rootState: unknown): void;
}

function areShallowParamsEqual(
  a: Readonly<Record<string, unknown>>,
  b: Readonly<Record<string, unknown>>,
): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.is(a[key], b[key])) return false;
  }
  return true;
}

export function areRouteLocationsEqual(a: RouteLocation, b: RouteLocation): boolean {
  if (a === b) return true;
  return (
    a.pathname === b.pathname &&
    a.rootRouteKey === b.rootRouteKey &&
    a.focusedRouteName === b.focusedRouteName &&
    a.routeServerId === b.routeServerId &&
    a.activeWorkspace?.serverId === b.activeWorkspace?.serverId &&
    a.activeWorkspace?.workspaceId === b.activeWorkspace?.workspaceId &&
    a.isWorkspaceRoute === b.isWorkspaceRoute &&
    a.isSettingsRoute === b.isSettingsRoute &&
    a.isSettingsRoot === b.isSettingsRoot &&
    a.isNewWorkspaceRoute === b.isNewWorkspaceRoute &&
    a.isSchedulesRoute === b.isSchedulesRoute &&
    a.isPluginsRoute === b.isPluginsRoute &&
    a.atStartupIndex === b.atStartupIndex &&
    areShallowParamsEqual(a.focusedParams, b.focusedParams)
  );
}

/**
 * Reuses object references for unchanged workspace selections & params across transitions so
 * narrow selectors (`useActiveWorkspaceSelection`, `useActiveWorkspaceRef`) stay stable.
 */
function stabilizeRouteLocation(prev: RouteLocation, next: RouteLocation): RouteLocation {
  if (areRouteLocationsEqual(prev, next)) {
    return prev;
  }
  const sameWorkspace =
    prev.activeWorkspace !== null &&
    next.activeWorkspace !== null &&
    prev.activeWorkspace.serverId === next.activeWorkspace.serverId &&
    prev.activeWorkspace.workspaceId === next.activeWorkspace.workspaceId;
  const sameParams = areShallowParamsEqual(prev.focusedParams, next.focusedParams);
  if (!sameWorkspace && !sameParams) {
    return next;
  }
  return {
    ...next,
    activeWorkspace: sameWorkspace ? prev.activeWorkspace : next.activeWorkspace,
    activeWorkspaceRef: sameWorkspace ? prev.activeWorkspaceRef : next.activeWorkspaceRef,
    focusedParams: sameParams ? prev.focusedParams : next.focusedParams,
  };
}

function readRawNavigationState(source: NavigationStateSource | null | undefined): unknown {
  if (!source) return undefined;
  try {
    const rootState = source.getRootState();
    if (rootState !== undefined) {
      return rootState;
    }
  } catch {
    // Container ref may not be attached yet; fall back to container state.
  }
  try {
    return source.getState?.();
  } catch {
    return undefined;
  }
}

export const EMPTY_ROUTE_LOCATION_STORE: RouteLocationStore = {
  getSnapshot: () => EMPTY_ROUTE_LOCATION,
  getCurrentLocation: () => EMPTY_ROUTE_LOCATION,
  subscribe: () => () => {},
};

export interface ConnectedRouteLocationStore extends RouteLocationStore {
  connect(): () => void;
}

export function createNavigationRouteLocationStore(
  source: NavigationStateSource | null | undefined,
): ConnectedRouteLocationStore {
  let snapshot = stabilizeRouteLocation(
    EMPTY_ROUTE_LOCATION,
    deriveRouteLocationFromRootState(readRawNavigationState(source)),
  );
  const listeners = new Set<() => void>();

  function sync(): void {
    const next = stabilizeRouteLocation(
      snapshot,
      deriveRouteLocationFromRootState(readRawNavigationState(source)),
    );
    if (next === snapshot) {
      return;
    }
    snapshot = next;
    for (const listener of Array.from(listeners)) {
      listener();
    }
  }

  return {
    getSnapshot() {
      return snapshot;
    },
    getCurrentLocation() {
      return stabilizeRouteLocation(
        snapshot,
        deriveRouteLocationFromRootState(readRawNavigationState(source)),
      );
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    connect() {
      if (!source) return () => {};
      const unsubscribeState = source.addListener("state", sync);
      const unsubscribeReady = source.addListener("ready", sync);
      sync();
      return () => {
        unsubscribeState();
        unsubscribeReady();
      };
    },
  };
}

export function createMemoryRouteLocationStore(
  initialPathname = "/",
  options?: {
    rootRouteKey?: string | null;
    focusedRouteName?: string | null;
    focusedParams?: Readonly<Record<string, unknown>>;
  },
): MemoryRouteLocationStore {
  let snapshot = deriveRouteLocationFromPathname(initialPathname, {
    rootRouteKey: options?.rootRouteKey ?? "memory-root",
    focusedRouteName: options?.focusedRouteName ?? null,
    focusedParams: options?.focusedParams,
  });
  const listeners = new Set<() => void>();

  function publish(nextRaw: RouteLocation): void {
    const next = stabilizeRouteLocation(snapshot, nextRaw);
    if (next === snapshot) return;
    snapshot = next;
    for (const listener of Array.from(listeners)) {
      listener();
    }
  }

  return {
    getSnapshot: () => snapshot,
    getCurrentLocation: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setPathname(pathname, nextOptions) {
      publish(
        deriveRouteLocationFromPathname(pathname, {
          rootRouteKey:
            nextOptions?.rootRouteKey !== undefined
              ? nextOptions.rootRouteKey
              : snapshot.rootRouteKey,
          focusedRouteName: nextOptions?.focusedRouteName ?? null,
          focusedParams: nextOptions?.focusedParams,
        }),
      );
    },
    setRootState(rootState) {
      publish(deriveRouteLocationFromRootState(rootState));
    },
  };
}
