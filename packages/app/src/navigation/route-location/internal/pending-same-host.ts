import {
  unstable_cancelCallback as cancelTask,
  unstable_LowPriority as LowPriority,
  unstable_scheduleCallback as scheduleTask,
  type CallbackNode,
} from "scheduler";
import type { NavigationAction } from "expo-router/react-navigation";
import {
  buildHostWorkspaceRoute,
  decodeHostRouteSegment,
  encodeWorkspaceIdForPathSegment,
} from "@/utils/host-routes";
import {
  deriveRouteLocationFromPathname,
  deriveRouteLocationFromRootState,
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

export interface PendingSameHostDestination {
  readonly serverId: string;
  readonly workspaceId: string;
  readonly hostStackKey: string;
  readonly routeKey: string;
}

export interface PendingSameHostWorkspace extends PendingSameHostDestination {
  readonly encodedWorkspaceId: string;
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
  readonly committedListeners: Set<
    (selection: { readonly serverId: string; readonly workspaceId: string }) => void
  >;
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
      committedListeners: new Set(),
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

export function buildPendingReplaceParamsAction(
  pending: PendingSameHostWorkspace,
): NavigationAction {
  return {
    type: "REPLACE_PARAMS",
    target: pending.hostStackKey,
    source: pending.routeKey,
    payload: { params: pending.params },
  } as NavigationAction;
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

export function subscribeCommittedSameHostWorkspace(
  source: unknown,
  listener: (selection: { readonly serverId: string; readonly workspaceId: string }) => void,
): () => void {
  const container = resolveNavigationContainerKey(source);
  if (!container) return () => {};
  const state = getOrCreateState(container);
  state.committedListeners.add(listener);
  return () => {
    state.committedListeners.delete(listener);
  };
}

export function notifyCommittedSameHostWorkspace(
  source: unknown,
  selection: { readonly serverId: string; readonly workspaceId: string },
): void {
  const container = resolveNavigationContainerKey(source);
  const state = container ? stateByContainer.get(container) : undefined;
  if (!state) return;
  for (const listener of Array.from(state.committedListeners)) {
    listener(selection);
  }
}

/**
 * Records an optimistic Case-1 same-host workspace override on `source` from a single canonical
 * destination, notifies live `RouteLocationStore` subscribers synchronously, and schedules
 * `onFlush` behind a two-stage `LowPriority` barrier so React Navigation's `SyncLane`
 * `REPLACE_PARAMS` cannot coalesce into the destination workspace's `DefaultLane` commit.
 */
export function setPendingSameHostWorkspace(
  source: unknown,
  destination: PendingSameHostDestination,
  onFlush: () => void,
): void {
  const container = resolveNavigationContainerKey(source);
  if (!container) {
    onFlush();
    return;
  }
  const encodedWorkspaceId = encodeWorkspaceIdForPathSegment(destination.workspaceId);
  const next: PendingSameHostWorkspace = {
    serverId: destination.serverId,
    workspaceId: destination.workspaceId,
    hostStackKey: destination.hostStackKey,
    routeKey: destination.routeKey,
    encodedWorkspaceId,
    pathname: buildHostWorkspaceRoute(destination.serverId, destination.workspaceId),
    params: {
      serverId: destination.serverId,
      workspaceId: encodedWorkspaceId,
    },
  };
  const state = getOrCreateState(container);
  cancelScheduledFlush(state);
  state.pending = next;
  state.onFlush = onFlush;
  const generation = state.flushGeneration;
  // Stage 1 runs after PresentedWorkspaceProvider's UserBlockingPriority task queues React's
  // microtask; deferring Stage 2 via queueMicrotask guarantees React schedules DefaultLane render
  // first.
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

/**
 * Pure single-owner read of the live route location for `source`, overlaying any active non-stale
 * pending same-host override without mutating or cancelling pending navigation state.
 */
export function readLiveRouteLocation(source: unknown, rawState: unknown): RouteLocation {
  const base = deriveRouteLocationFromRootState(rawState);
  const pending = getPendingSameHostWorkspace(source);
  return applyPendingSameHostWorkspace(rawState, base, pending).location;
}

/**
 * Navigation-event reconciliation: clears a pending same-host override only when committed
 * navigation state has moved past or caught up to it.
 */
export function reconcilePendingSameHostWorkspace(source: unknown, rawState: unknown): void {
  const pending = getPendingSameHostWorkspace(source);
  if (!pending) return;
  const base = deriveRouteLocationFromRootState(rawState);
  if (applyPendingSameHostWorkspace(rawState, base, pending).stale) {
    consumePendingSameHostWorkspace(source);
  }
}
