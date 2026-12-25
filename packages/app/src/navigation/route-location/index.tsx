import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactElement,
  type ReactNode,
} from "react";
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
  createMemoryRouteLocationStore,
  createNavigationRouteLocationStore,
  EMPTY_ROUTE_LOCATION_STORE,
  type MemoryRouteLocationStore,
  type NavigationStateSource,
  type RouteLocationStore,
} from "./internal/store";

export {
  createMemoryRouteLocationStore,
  deriveRouteLocationFromPathname,
  deriveRouteLocationFromRootState,
  EMPTY_ROUTE_LOCATION,
  getFocusedRouteFromNavigationState,
  isNavigationStateLike,
};
export type {
  MemoryRouteLocationStore,
  NavigationRouteLike,
  NavigationStateLike,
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
  const activeWorkspace = useActiveWorkspaceSelection();
  const callbackRef = useRef(onCommitActiveWorkspace);
  callbackRef.current = onCommitActiveWorkspace;
  const serverId = activeWorkspace?.serverId ?? null;
  const workspaceId = activeWorkspace?.workspaceId ?? null;

  useEffect(() => {
    if (!serverId || !workspaceId) return;
    callbackRef.current({ serverId, workspaceId });
  }, [serverId, workspaceId]);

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

export function useActiveWorkspaceRef(): WorkspaceRef | null {
  return useRouteLocationSelector(selectActiveWorkspaceRef);
}
