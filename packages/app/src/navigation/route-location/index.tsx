import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  unstable_cancelCallback as cancelTask,
  unstable_NormalPriority as NormalPriority,
  unstable_scheduleCallback as scheduleTask,
  type CallbackNode,
} from "scheduler";
import { NavigationContainerRefContext } from "expo-router/react-navigation";
import { useNavigationContainerRef } from "expo-router";
import { useSyncExternalStoreWithSelector } from "use-sync-external-store/shim/with-selector";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { WorkspaceRef } from "@/workspace/ref";
import {
  deriveRouteLocationFromPathname,
  deriveRouteLocationFromRootState,
  EMPTY_ROUTE_LOCATION,
  getFocusedRouteFromNavigationState,
  isNavigationStateLike,
  type NavigationRouteLike,
  type NavigationStateLike,
  type RouteLocation,
} from "./internal/derive-route-location";
import {
  applyPendingSameHostWorkspace,
  buildPendingReplaceParamsAction,
  cancelPendingSameHostWorkspace,
  consumePendingSameHostWorkspace,
  findFocusedHostStack,
  findFocusedHostWorkspaceRoute,
  getPendingSameHostWorkspace,
  HOST_WORKSPACE_ROUTE_NAME,
  notifyCommittedSameHostWorkspace,
  readLiveRouteLocation,
  ROOT_HOST_ROUTE_NAME,
  setPendingSameHostWorkspace,
  type PendingSameHostDestination,
  type PendingSameHostWorkspace,
} from "./internal/pending-same-host";
import {
  createMemoryRouteLocationStore,
  createNavigationRouteLocationStore,
  EMPTY_ROUTE_LOCATION_STORE,
  type MemoryRouteLocationStore,
  type NavigationStateSource,
  type RouteLocationStore,
} from "./internal/store";

export {
  applyPendingSameHostWorkspace,
  buildPendingReplaceParamsAction,
  cancelPendingSameHostWorkspace,
  consumePendingSameHostWorkspace,
  createMemoryRouteLocationStore,
  deriveRouteLocationFromPathname,
  deriveRouteLocationFromRootState,
  EMPTY_ROUTE_LOCATION,
  findFocusedHostStack,
  findFocusedHostWorkspaceRoute,
  getFocusedRouteFromNavigationState,
  getPendingSameHostWorkspace,
  HOST_WORKSPACE_ROUTE_NAME,
  isNavigationStateLike,
  notifyCommittedSameHostWorkspace,
  readLiveRouteLocation,
  ROOT_HOST_ROUTE_NAME,
  setPendingSameHostWorkspace,
};
export type {
  MemoryRouteLocationStore,
  NavigationRouteLike,
  NavigationStateLike,
  PendingSameHostDestination,
  PendingSameHostWorkspace,
  RouteLocation,
  RouteLocationStore,
};

const RouteLocationContext = createContext<RouteLocationStore>(EMPTY_ROUTE_LOCATION_STORE);

export interface AppChromeRouteSlice {
  readonly routeServerId: string | null;
  /** A screen for every host, such as New workspace, Schedules or Plugins. */
  readonly isAppWide: boolean;
  readonly isSettings: boolean;
}

function areAppChromeRouteSlicesEqual(a: AppChromeRouteSlice, b: AppChromeRouteSlice): boolean {
  return (
    a.routeServerId === b.routeServerId &&
    a.isAppWide === b.isAppWide &&
    a.isSettings === b.isSettings
  );
}

function selectAppChromeRouteSlice(location: RouteLocation): AppChromeRouteSlice {
  return {
    routeServerId: location.routeServerId,
    isAppWide: location.isNewWorkspaceRoute || location.isSchedulesRoute || location.isPluginsRoute,
    isSettings: location.isSettingsRoute,
  };
}

function selectIsWorkspaceRoute(location: RouteLocation): boolean {
  return location.isWorkspaceRoute;
}

function selectIsSettingsRoute(location: RouteLocation): boolean {
  return location.isSettingsRoute;
}

function selectIsSettingsRootRoute(location: RouteLocation): boolean {
  return location.isSettingsRoot;
}

function selectIsSchedulesRoute(location: RouteLocation): boolean {
  return location.isSchedulesRoute;
}

function selectIsPluginsRoute(location: RouteLocation): boolean {
  return location.isPluginsRoute;
}

function selectRouteServerId(location: RouteLocation): string | null {
  return location.routeServerId;
}

function selectIsStartupIndexRoute(location: RouteLocation): boolean {
  return location.atStartupIndex;
}

function selectActiveWorkspaceSelection(location: RouteLocation): ActiveWorkspaceSelection | null {
  return location.activeWorkspace;
}

function selectActiveWorkspaceRef(location: RouteLocation): WorkspaceRef | null {
  return location.activeWorkspaceRef;
}

function ActiveWorkspaceCommitObserver({
  onCommitActiveWorkspace,
}: {
  onCommitActiveWorkspace: (selection: ActiveWorkspaceSelection) => void;
}): null {
  const store = useContext(RouteLocationContext);
  const callbackRef = useRef(onCommitActiveWorkspace);
  callbackRef.current = onCommitActiveWorkspace;
  const lastCommittedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const report = () => {
      const activeWorkspace = store.getCommittedActiveWorkspace();
      const serverId = activeWorkspace?.serverId ?? null;
      const workspaceId = activeWorkspace?.workspaceId ?? null;
      if (!serverId || !workspaceId) {
        lastCommittedKeyRef.current = null;
        return;
      }
      const nextKey = `${serverId}\0${workspaceId}`;
      if (lastCommittedKeyRef.current === nextKey) return;
      lastCommittedKeyRef.current = nextKey;
      callbackRef.current({ serverId, workspaceId });
    };
    report();
    return store.subscribeCommitted(report);
  }, [store]);

  return null;
}

function NavigationRouteLocationProvider({
  onCommitActiveWorkspace,
  children,
}: {
  onCommitActiveWorkspace?: (selection: ActiveWorkspaceSelection) => void;
  children: ReactNode;
}): ReactElement {
  const containerNavigation = useContext(NavigationContainerRefContext);
  const fallbackNavigationRef = useNavigationContainerRef();
  const source = (containerNavigation ?? fallbackNavigationRef) as NavigationStateSource | null;

  const store = useMemo(() => createNavigationRouteLocationStore(source), [source]);

  useLayoutEffect(() => store.connect(), [store]);

  return (
    <RouteLocationContext.Provider value={store}>
      {onCommitActiveWorkspace ? (
        <ActiveWorkspaceCommitObserver onCommitActiveWorkspace={onCommitActiveWorkspace} />
      ) : null}
      {children}
    </RouteLocationContext.Provider>
  );
}

/**
 * Per-tree read-only projection of React Navigation state.
 *
 * Mount once near the root inside `NavigationContainer` (or pass `store` in isolated tests).
 * Narrow selectors built on `useSyncExternalStoreWithSelector` keep shell, sidebar, and overlay
 * consumers at 0 re-renders on same-host workspace switches.
 */
export function RouteLocationProvider({
  store,
  onCommitActiveWorkspace,
  children,
}: {
  store?: RouteLocationStore;
  onCommitActiveWorkspace?: (selection: ActiveWorkspaceSelection) => void;
  children: ReactNode;
}): ReactElement {
  if (store) {
    return (
      <RouteLocationContext.Provider value={store}>
        {onCommitActiveWorkspace ? (
          <ActiveWorkspaceCommitObserver onCommitActiveWorkspace={onCommitActiveWorkspace} />
        ) : null}
        {children}
      </RouteLocationContext.Provider>
    );
  }
  return (
    <NavigationRouteLocationProvider onCommitActiveWorkspace={onCommitActiveWorkspace}>
      {children}
    </NavigationRouteLocationProvider>
  );
}

export function useRouteLocationStore(): RouteLocationStore {
  return useContext(RouteLocationContext);
}

export function useRouteLocationSelector<T>(
  selector: (location: RouteLocation) => T,
  isEqual?: (a: T, b: T) => boolean,
): T {
  const store = useContext(RouteLocationContext);
  return useSyncExternalStoreWithSelector(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
    selector,
    isEqual,
  );
}

/**
 * Returns a stable, non-subscribing imperative reader for the current `RouteLocation` in this
 * provider tree. Intended for event callbacks (clicks, shortcuts, handlers) that need the latest
 * route without re-rendering on route changes.
 */
export function useGetCurrentRouteLocation(): () => RouteLocation {
  const store = useContext(RouteLocationContext);
  const storeRef = useRef(store);
  storeRef.current = store;
  return useCallback(() => storeRef.current.getCurrentLocation(), []);
}

/**
 * Subscribes a non-rendering listener to committed `RouteLocation` updates in this provider tree.
 */
export function useSubscribeRouteLocation(listener: (location: RouteLocation) => void): void {
  const store = useContext(RouteLocationContext);
  const listenerRef = useRef(listener);
  listenerRef.current = listener;

  useEffect(
    () =>
      store.subscribe(() => {
        listenerRef.current(store.getSnapshot());
      }),
    [store],
  );
}

export function useIsWorkspaceRoute(): boolean {
  return useRouteLocationSelector(selectIsWorkspaceRoute);
}

export function useIsSettingsRoute(): boolean {
  return useRouteLocationSelector(selectIsSettingsRoute);
}

export function useIsSettingsRootRoute(): boolean {
  return useRouteLocationSelector(selectIsSettingsRootRoute);
}

export function useIsSchedulesRoute(): boolean {
  return useRouteLocationSelector(selectIsSchedulesRoute);
}

/** The Plugins screen or any plugin's page. */
export function useIsPluginsRoute(): boolean {
  return useRouteLocationSelector(selectIsPluginsRoute);
}

export function useRouteHostId(): string | null {
  return useRouteLocationSelector(selectRouteServerId);
}

export function useIsStartupIndexRoute(): boolean {
  return useRouteLocationSelector(selectIsStartupIndexRoute);
}

export function useAppChromeRouteSlice(): AppChromeRouteSlice {
  return useRouteLocationSelector(selectAppChromeRouteSlice, areAppChromeRouteSlicesEqual);
}

export function useActiveWorkspaceSelection(): ActiveWorkspaceSelection | null {
  return useRouteLocationSelector(selectActiveWorkspaceSelection);
}

function areActiveSelectionsEqual(
  a: ActiveWorkspaceSelection | null,
  b: ActiveWorkspaceSelection | null,
): boolean {
  return (
    a === b ||
    (a !== null && b !== null && a.serverId === b.serverId && a.workspaceId === b.workspaceId)
  );
}

/**
 * Follows the active workspace selection in a `NormalPriority` task rather than synchronously
 * inside React Navigation's route-commit passive effects. Use for background chrome hosts
 * (Command Center registrations, sidebar callouts, archive holds) that must not force a second
 * synchronous commit ahead of the destination workspace render.
 */
export function useDeferredActiveWorkspaceSelection(): ActiveWorkspaceSelection | null {
  const store = useContext(RouteLocationContext);
  const [selection, setSelection] = useState<ActiveWorkspaceSelection | null>(
    () => store.getSnapshot().activeWorkspace,
  );
  // Tracks the latest selection either rendered or already handed to `setSelection`, so a bounce
  // back (A -> B -> A) after `setSelection(B)` was queued but before React renders B still
  // schedules the corrective update back to A.
  const latestTargetRef = useRef(selection);

  useEffect(() => {
    let pendingTask: CallbackNode | null = null;
    const sync = () => {
      const next = store.getSnapshot().activeWorkspace;
      if (pendingTask) {
        cancelTask(pendingTask);
        pendingTask = null;
      }
      if (areActiveSelectionsEqual(latestTargetRef.current, next)) {
        return;
      }
      pendingTask = scheduleTask(NormalPriority, () => {
        pendingTask = null;
        latestTargetRef.current = next;
        setSelection(next);
      });
    };
    sync();
    const unsubscribe = store.subscribe(sync);
    return () => {
      unsubscribe();
      if (pendingTask) {
        cancelTask(pendingTask);
      }
    };
  }, [store]);

  return selection;
}

export function useActiveWorkspaceRef(): WorkspaceRef | null {
  return useRouteLocationSelector(selectActiveWorkspaceRef);
}
