import {
  unstable_LowPriority as LowPriority,
  unstable_scheduleCallback as scheduleTask,
} from "scheduler";
import type {
  NavigationAction,
  NavigationContainerRef,
  NavigationContainerRefWithCurrent,
} from "expo-router/react-navigation";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import type { WorkspaceRef } from "@/workspace/ref";
import {
  deriveRouteLocationFromPathname,
  deriveRouteLocationFromRootState,
  type RouteLocation,
} from "./derive-route-location";
import { findFocusedHostWorkspaceRoute, findStackKeyWithRoute } from "./host-stack";

type NavigationContainer = NavigationContainerRef<ReactNavigation.RootParamList>;
export type NavigationSource =
  | NavigationContainer
  | NavigationContainerRefWithCurrent<ReactNavigation.RootParamList>;

/** The params of a host's workspace route. `workspaceId` is encoded as a path segment. */
export interface HostWorkspaceRouteParams {
  readonly serverId: string;
  readonly workspaceId: string;
  readonly open?: string;
}

interface PendingSwitch {
  readonly workspace: WorkspaceRef;
  readonly hostStackKey: string;
  readonly routeKey: string;
  readonly params: HostWorkspaceRouteParams;
}

interface SameHostNavigationListener {
  /** `read()` may return a new location. */
  onChange(): void;
  /** React Navigation took the switch. Its "state" event follows, unless it moves on first. */
  onRecorded(workspace: WorkspaceRef): void;
}

/**
 * Switches between two workspaces of one host.
 *
 * Recording a switch in React Navigation re-renders every screen, so it waits until the
 * destination is on screen. Until then the switch is pending: `read()` already names the
 * destination, and any other navigation records it first, so Back and history stay right.
 */
export interface SameHostNavigation {
  /** False when the focused screen is not a workspace of that host, which needs a real navigation. */
  open(workspace: WorkspaceRef, params: HostWorkspaceRouteParams): boolean;
  /** Drops a pending switch without recording it. */
  cancel(): void;
  read(): RouteLocation;
  /** Call from an effect of the commit that put `workspace` on screen. */
  reportPresented(workspace: WorkspaceRef | null): void;
  subscribe(listener: SameHostNavigationListener): () => void;
}

// Each container method closes over its own dispatch, so wrapping `dispatch` alone would miss
// `navigate(...)`, `goBack()` and the rest.
const DISPATCHING_METHODS = [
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

const ownerByContainer = new WeakMap<NavigationContainer, SameHostNavigation>();

/** The one owner for a container, or null while `source` is a ref with no container yet. */
export function sameHostNavigation(
  source: NavigationSource | null | undefined,
): SameHostNavigation | null {
  const container = source && "current" in source ? source.current : source;
  if (!container) return null;
  let owner = ownerByContainer.get(container);
  if (!owner) {
    owner = createSameHostNavigation(container);
    ownerByContainer.set(container, owner);
  }
  return owner;
}

function replaceParams(input: Omit<PendingSwitch, "workspace">): NavigationAction {
  return {
    type: "REPLACE_PARAMS",
    target: input.hostStackKey,
    source: input.routeKey,
    payload: { params: input.params },
  } as NavigationAction;
}

/** Whether the pending switch still applies to the focused route. */
function isFocusedOn(rootState: unknown, pending: PendingSwitch): boolean {
  const focused = findFocusedHostWorkspaceRoute(rootState);
  if (
    focused?.hostServerId !== pending.workspace.serverId ||
    focused.hostStackKey !== pending.hostStackKey ||
    focused.routeKey !== pending.routeKey
  ) {
    return false;
  }
  const isRecorded =
    focused.encodedWorkspaceId === pending.params.workspaceId && focused.open === undefined;
  return !isRecorded;
}

function createSameHostNavigation(container: NavigationContainer): SameHostNavigation {
  const listeners = new Set<SameHostNavigationListener>();
  let pending: PendingSwitch | null = null;
  let presented: WorkspaceRef | null = null;
  let isGuarded = false;

  function readRootState(): unknown {
    return container.getRootState?.() ?? container.getState?.();
  }

  function flush(): void {
    const recording = pending;
    if (!recording) return;
    // Cleared first, so the dispatch below passes the guards.
    pending = null;
    const mountedStackKey = findStackKeyWithRoute(
      readRootState(),
      (route) => route.key === recording.routeKey,
    );
    if (mountedStackKey !== recording.hostStackKey) return;
    container.dispatch(replaceParams(recording));
    for (const listener of Array.from(listeners)) listener.onRecorded(recording.workspace);
  }

  function isPendingPresented(): boolean {
    return pending !== null && pending.workspace === presented;
  }

  function flushAfterPresented(): void {
    if (!isPendingPresented()) return;
    // The destination has committed, so this cannot join its commit. Its effects run first.
    scheduleTask(LowPriority, () => {
      if (isPendingPresented()) flush();
    });
  }

  function cancel(): void {
    if (!pending) return;
    pending = null;
    for (const listener of Array.from(listeners)) listener.onChange();
  }

  /** Records a pending switch ahead of any other navigation. Installed once per container. */
  function guard(): void {
    if (isGuarded) return;
    isGuarded = true;
    const methods = container as unknown as Record<string, unknown>;
    for (const name of DISPATCHING_METHODS) {
      const original = methods[name];
      if (typeof original !== "function") continue;
      methods[name] = (...args: unknown[]) => {
        flush();
        return original.apply(container, args);
      };
    }
    // A nested screen's own navigation object skips those methods. Its action is already being
    // applied here, so the switch is recorded right after it, if this route is still focused.
    container.addListener("__unsafe_action__", ({ data: { action } }) => {
      if (!pending) return;
      if (
        action.type === "REPLACE_PARAMS" &&
        action.target === pending.hostStackKey &&
        action.source === pending.routeKey
      ) {
        pending = null;
        return;
      }
      queueMicrotask(flush);
    });
    container.addListener("state", () => {
      if (pending && !isFocusedOn(readRootState(), pending)) pending = null;
    });
  }

  return {
    open(workspace, params) {
      const focused = findFocusedHostWorkspaceRoute(readRootState());
      if (focused?.hostServerId !== workspace.serverId) return false;
      if (focused.encodedWorkspaceId === params.workspaceId && focused.open === params.open) {
        cancel();
        return true;
      }
      const { hostStackKey, routeKey } = focused;
      if (params.open !== undefined || focused.open !== undefined) {
        // The route itself consumes `?open=`, so it cannot wait.
        pending = null;
        container.dispatch(replaceParams({ hostStackKey, routeKey, params }));
        return true;
      }
      guard();
      pending = { workspace, hostStackKey, routeKey, params };
      for (const listener of Array.from(listeners)) listener.onChange();
      // A quick there-and-back leaves the destination on screen, with no commit to report it.
      flushAfterPresented();
      return true;
    },
    cancel,
    read() {
      const rootState = readRootState();
      const recorded = deriveRouteLocationFromRootState(rootState);
      if (!pending || !isFocusedOn(rootState, pending)) return recorded;
      const { serverId, workspaceId } = pending.workspace;
      return deriveRouteLocationFromPathname(buildHostWorkspaceRoute(serverId, workspaceId), {
        rootRouteKey: recorded.rootRouteKey,
        focusedRouteName: recorded.focusedRouteName,
        focusedParams: { ...pending.params },
      });
    },
    reportPresented(workspace) {
      presented = workspace;
      flushAfterPresented();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
