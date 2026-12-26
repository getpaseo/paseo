import {
  unstable_cancelCallback as cancelTask,
  unstable_LowPriority as LowPriority,
  unstable_scheduleCallback as scheduleTask,
  type CallbackNode,
} from "scheduler";
import { decodeHostRouteSegment } from "@/utils/host-routes";
import {
  deriveRouteLocationFromPathname,
  getFocusedRouteFromNavigationState,
  isNavigationStateLike,
  type RouteLocation,
} from "./derive-route-location";

export const ROOT_HOST_ROUTE_NAME = "h/[serverId]";
export const HOST_WORKSPACE_ROUTE_NAME = "workspace/[workspaceId]/index";

export interface FocusedHostStack {
  readonly serverId: string;
  readonly hostStackKey: string;
  readonly hostState: unknown;
}

export interface FocusedHostWorkspaceRoute {
  readonly hostServerId: string;
  readonly hostStackKey: string;
  readonly routeKey: string;
  readonly encodedWorkspaceId: string | null;
  readonly open: string | undefined;
}

export interface PendingSameHostWorkspace {
  readonly serverId: string;
  readonly workspaceId: string;
  readonly encodedWorkspaceId: string;
  readonly hostStackKey: string;
  readonly routeKey: string;
  readonly pathname: string;
  readonly params: {
    readonly serverId: string;
    readonly workspaceId: string;
  };
}

interface ContainerPendingState {
  pending: PendingSameHostWorkspace | null;
  flushTask: CallbackNode | null;
  flushGeneration: number;
  onFlush: (() => void) | null;
  readonly listeners: Set<() => void>;
}

const stateByContainer = new WeakMap<object, ContainerPendingState>();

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

/**
 * Unwraps a `NavigationContainerRefWithCurrent` (`{ current: nav }`) to its underlying container
 * instance so `RouteLocationProvider` and `registerWorkspaceRouteNavigationRef` share isolated
 * per-container state without leaking across independent trees.
 */
export function resolveNavigationContainerKey(source: unknown): object | null {
  if (!source || typeof source !== "object") return null;
  if ("current" in source) {
    const current = (source as { current?: unknown }).current;
    if (current && typeof current === "object") return current;
  }
  return source;
}

function getOrCreateState(container: object): ContainerPendingState {
  let state = stateByContainer.get(container);
  if (!state) {
    state = {
      pending: null,
      flushTask: null,
      flushGeneration: 0,
      onFlush: null,
      listeners: new Set(),
    };
    stateByContainer.set(container, state);
  }
  return state;
}

function cancelScheduledFlush(state: ContainerPendingState): void {
  state.flushGeneration += 1;
  if (state.flushTask !== null) {
    cancelTask(state.flushTask);
    state.flushTask = null;
  }
  state.onFlush = null;
}

function notifyListeners(state: ContainerPendingState): void {
  for (const listener of Array.from(state.listeners)) listener();
}

export function getPendingSameHostWorkspace(source: unknown): PendingSameHostWorkspace | null {
  const container = resolveNavigationContainerKey(source);
  return container ? (stateByContainer.get(container)?.pending ?? null) : null;
}

export function subscribePendingSameHostWorkspace(
  source: unknown,
  listener: () => void,
): () => void {
  const container = resolveNavigationContainerKey(source);
  if (!container) return () => {};
  const state = getOrCreateState(container);
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

/**
 * Records an optimistic Case-1 same-host workspace override on `source`, notifies
 * `RouteLocationStore` synchronously, and schedules `onFlush` behind a two-stage `LowPriority`
 * barrier so React Navigation's `SyncLane` `REPLACE_PARAMS` cannot coalesce into the destination
 * workspace's `DefaultLane` commit or passive effects.
 */
export function setPendingSameHostWorkspace(
  source: unknown,
  next: PendingSameHostWorkspace,
  onFlush: () => void,
): void {
  const container = resolveNavigationContainerKey(source);
  if (!container) {
    onFlush();
    return;
  }
  const state = getOrCreateState(container);
  cancelScheduledFlush(state);
  state.pending = next;
  state.onFlush = onFlush;
  const generation = state.flushGeneration;
  // Stage 1 runs after useDeckWorkspace's UserBlockingPriority task queues React's microtask;
  // deferring Stage 2 via queueMicrotask guarantees React schedules DefaultLane render first.
  state.flushTask = scheduleTask(LowPriority, () => {
    state.flushTask = null;
    if (state.flushGeneration !== generation) return;
    queueMicrotask(() => {
      if (state.flushGeneration !== generation) return;
      state.flushTask = scheduleTask(LowPriority, () => {
        state.flushTask = null;
        if (state.flushGeneration !== generation) return;
        const flush = state.onFlush;
        state.onFlush = null;
        flush?.();
      });
    });
  });
  notifyListeners(state);
}

export function consumePendingSameHostWorkspace(source: unknown): PendingSameHostWorkspace | null {
  const container = resolveNavigationContainerKey(source);
  const state = container ? stateByContainer.get(container) : undefined;
  if (!state || state.pending === null) return null;
  const pending = state.pending;
  state.pending = null;
  cancelScheduledFlush(state);
  return pending;
}

export function cancelPendingSameHostWorkspace(source: unknown, notify = true): boolean {
  const container = resolveNavigationContainerKey(source);
  const state = container ? stateByContainer.get(container) : undefined;
  if (!state || state.pending === null) return false;
  state.pending = null;
  cancelScheduledFlush(state);
  if (notify) notifyListeners(state);
  return true;
}

export function applyPendingSameHostWorkspace(
  rootState: unknown,
  derived: RouteLocation,
  pending: PendingSameHostWorkspace | null,
): { readonly location: RouteLocation; readonly stale: boolean } {
  if (!pending) return { location: derived, stale: false };
  const focused = findFocusedHostWorkspaceRoute(rootState);
  const isStale =
    !focused ||
    focused.hostServerId !== pending.serverId ||
    focused.hostStackKey !== pending.hostStackKey ||
    focused.routeKey !== pending.routeKey ||
    (focused.encodedWorkspaceId === pending.encodedWorkspaceId && focused.open === undefined);
  if (isStale) return { location: derived, stale: true };
  return {
    location: deriveRouteLocationFromPathname(pending.pathname, {
      rootRouteKey: derived.rootRouteKey,
      focusedRouteName: derived.focusedRouteName,
      focusedParams: pending.params,
    }),
    stale: false,
  };
}
