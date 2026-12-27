import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { WorkspaceRef } from "@/workspace/ref";
import {
  deriveRouteLocationFromPathname,
  deriveRouteLocationFromRootState,
  EMPTY_ROUTE_LOCATION,
  type RouteLocation,
} from "./derive-route-location";
import { sameHostNavigation, type NavigationSource } from "./same-host-navigation";

export interface RouteLocationStore {
  /** Cached snapshot for `useSyncExternalStore` (referentially stable between updates). */
  getSnapshot(): RouteLocation;
  /** Synchronous live read for event callbacks (reads directly from navigation state when live). */
  getCurrentLocation(): RouteLocation;
  /**
   * Committed active workspace selection backed by React Navigation state (never optimistic
   * pre-flush overrides, so skipped/cancelled switches never pollute recent visit history).
   */
  getCommittedActiveWorkspace(): ActiveWorkspaceSelection | null;
  subscribe(listener: () => void): () => void;
  subscribeCommitted(listener: () => void): () => void;
  /** Call from an effect of the commit that put `workspace` on screen. */
  reportPresentedWorkspace(workspace: WorkspaceRef | null): void;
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

function readRecordedWorkspace(
  source: NavigationSource | null | undefined,
): ActiveWorkspaceSelection | null {
  const rootState = source?.getRootState() ?? source?.getState();
  return deriveRouteLocationFromRootState(rootState).activeWorkspace;
}

export const EMPTY_ROUTE_LOCATION_STORE: RouteLocationStore = {
  getSnapshot: () => EMPTY_ROUTE_LOCATION,
  getCurrentLocation: () => EMPTY_ROUTE_LOCATION,
  getCommittedActiveWorkspace: () => null,
  subscribe: () => () => {},
  subscribeCommitted: () => () => {},
  reportPresentedWorkspace: () => {},
};

export interface ConnectedRouteLocationStore extends RouteLocationStore {
  connect(): () => void;
}

function areActiveSelectionsEqual(
  a: ActiveWorkspaceSelection | null,
  b: ActiveWorkspaceSelection | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.serverId === b.serverId && a.workspaceId === b.workspaceId;
}

export function createNavigationRouteLocationStore(
  source: NavigationSource | null | undefined,
): ConnectedRouteLocationStore {
  function readLive(): RouteLocation {
    return sameHostNavigation(source)?.read() ?? EMPTY_ROUTE_LOCATION;
  }

  let snapshot = stabilizeRouteLocation(EMPTY_ROUTE_LOCATION, readLive());
  let committedWorkspace = readRecordedWorkspace(source);
  const listeners = new Set<() => void>();
  const committedListeners = new Set<() => void>();

  function emitLive(): void {
    const next = stabilizeRouteLocation(snapshot, readLive());
    if (next === snapshot) {
      return;
    }
    snapshot = next;
    for (const listener of Array.from(listeners)) {
      listener();
    }
  }

  function emitCommitted(next: ActiveWorkspaceSelection | null): void {
    if (areActiveSelectionsEqual(committedWorkspace, next)) {
      return;
    }
    committedWorkspace = next;
    for (const listener of Array.from(committedListeners)) {
      listener();
    }
  }

  function sync(): void {
    emitLive();
    emitCommitted(readRecordedWorkspace(source));
  }

  function followSameHostSwitches(): () => void {
    const unsubscribe = sameHostNavigation(source)?.subscribe({
      onChange: emitLive,
      onRecorded: ({ serverId, workspaceId }) => emitCommitted({ serverId, workspaceId }),
    });
    return unsubscribe ?? (() => {});
  }

  return {
    getSnapshot() {
      return snapshot;
    },
    getCurrentLocation() {
      return stabilizeRouteLocation(snapshot, readLive());
    },
    getCommittedActiveWorkspace() {
      return committedWorkspace;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeCommitted(listener) {
      committedListeners.add(listener);
      return () => {
        committedListeners.delete(listener);
      };
    },
    reportPresentedWorkspace(workspace) {
      sameHostNavigation(source)?.reportPresented(workspace);
    },
    connect() {
      if (!source) return () => {};
      let unfollow = followSameHostSwitches();
      const unsubscribeState = source.addListener("state", sync);
      const unsubscribeReady = source.addListener("ready", () => {
        // A ref may only now have its container.
        unfollow();
        unfollow = followSameHostSwitches();
        sync();
      });
      sync();
      return () => {
        unsubscribeState();
        unsubscribeReady();
        unfollow();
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
    getCommittedActiveWorkspace: () => snapshot.activeWorkspace,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeCommitted(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reportPresentedWorkspace() {},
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
