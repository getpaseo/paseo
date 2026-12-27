import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { WorkspaceRef } from "@/workspace/ref";
import {
  deriveRouteLocationFromPathname,
  deriveRouteLocationFromRootState,
  EMPTY_ROUTE_LOCATION,
  type RouteLocation,
} from "./derive-route-location";
import {
  applyPendingSameHostWorkspace,
  getPendingSameHostWorkspace,
  readLiveRouteLocation,
  reconcilePendingSameHostWorkspace,
  resolveNavigationContainerKey,
  subscribeCommittedSameHostWorkspace,
  subscribePendingSameHostWorkspace,
} from "./pending-same-host";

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
  /**
   * Non-subscribing read of an optimistic Case-1 same-host workspace override whose deferred
   * `REPLACE_PARAMS` has not yet committed in React Navigation, or `null` when RN is in sync.
   */
  getPendingSameHostWorkspace(): WorkspaceRef | null;
  subscribe(listener: () => void): () => void;
  subscribeCommitted(listener: () => void): () => void;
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
  getCommittedActiveWorkspace: () => null,
  getPendingSameHostWorkspace: () => null,
  subscribe: () => () => {},
  subscribeCommitted: () => () => {},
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
  source: NavigationStateSource | null | undefined,
): ConnectedRouteLocationStore {
  function readLive(): RouteLocation {
    return readLiveRouteLocation(source, readRawNavigationState(source));
  }

  let snapshot = stabilizeRouteLocation(EMPTY_ROUTE_LOCATION, readLive());
  let committedWorkspace: ActiveWorkspaceSelection | null = deriveRouteLocationFromRootState(
    readRawNavigationState(source),
  ).activeWorkspace;
  const listeners = new Set<() => void>();
  const committedListeners = new Set<() => void>();

  function emitLive(nextRaw: RouteLocation): void {
    const next = stabilizeRouteLocation(snapshot, nextRaw);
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

  function syncLive(): void {
    emitLive(readLive());
  }

  function reconcileAndSync(): void {
    const rawState = readRawNavigationState(source);
    reconcilePendingSameHostWorkspace(source, rawState);
    const base = deriveRouteLocationFromRootState(rawState);
    const live = applyPendingSameHostWorkspace(
      rawState,
      base,
      getPendingSameHostWorkspace(source),
    ).location;
    emitLive(live);
    emitCommitted(base.activeWorkspace);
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
    getPendingSameHostWorkspace() {
      const pending = getPendingSameHostWorkspace(source);
      if (!pending) return null;
      const rawState = readRawNavigationState(source);
      const base = deriveRouteLocationFromRootState(rawState);
      const { location, stale } = applyPendingSameHostWorkspace(rawState, base, pending);
      if (stale) return null;
      return stabilizeRouteLocation(snapshot, location).activeWorkspaceRef;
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
    connect() {
      if (!source) return () => {};
      let boundContainer = resolveNavigationContainerKey(source);
      const onFlushedCommitted = (selection: {
        readonly serverId: string;
        readonly workspaceId: string;
      }) => {
        emitCommitted({ serverId: selection.serverId, workspaceId: selection.workspaceId });
      };
      let unsubscribePending = subscribePendingSameHostWorkspace(source, syncLive);
      let unsubscribeFlushed = subscribeCommittedSameHostWorkspace(source, onFlushedCommitted);
      const rebindPendingIfNeeded = () => {
        const nextContainer = resolveNavigationContainerKey(source);
        if (nextContainer !== boundContainer) {
          unsubscribePending();
          unsubscribeFlushed();
          boundContainer = nextContainer;
          unsubscribePending = subscribePendingSameHostWorkspace(source, syncLive);
          unsubscribeFlushed = subscribeCommittedSameHostWorkspace(source, onFlushedCommitted);
        }
      };
      const handleReady = () => {
        rebindPendingIfNeeded();
        reconcileAndSync();
      };
      const unsubscribeState = source.addListener("state", reconcileAndSync);
      const unsubscribeReady = source.addListener("ready", handleReady);
      reconcileAndSync();
      return () => {
        unsubscribeState();
        unsubscribeReady();
        unsubscribePending();
        unsubscribeFlushed();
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
    getPendingSameHostWorkspace: () => null,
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
