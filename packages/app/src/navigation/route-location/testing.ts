import { act } from "@testing-library/react";
import type {
  NavigationAction,
  NavigationContainerRefWithCurrent,
} from "expo-router/react-navigation";
import { registerWorkspaceRouteNavigationRef } from "@/navigation/workspace-route-navigation";
import type { MemoryRouteLocationStore } from "./index";

interface MemoryHostStackState {
  key: string;
  index: number;
  routes: Array<{
    key: string;
    name: string;
    params?: Record<string, unknown>;
  }>;
}

interface MemoryRootStackState {
  key: string;
  index: number;
  routes: Array<{
    key: string;
    name: string;
    params?: Record<string, unknown>;
    state?: MemoryHostStackState;
  }>;
}

function buildRootStateFromStore(store: MemoryRouteLocationStore): MemoryRootStackState {
  const location = store.getSnapshot();
  if (location.activeWorkspace) {
    const { serverId, workspaceId } = location.activeWorkspace;
    return {
      key: "memory-root-stack",
      index: 0,
      routes: [
        {
          key: "memory-host-route",
          name: "h/[serverId]",
          params: { serverId },
          state: {
            key: "memory-host-stack",
            index: 0,
            routes: [
              {
                key: "memory-workspace-route",
                name: "workspace/[workspaceId]/index",
                params: { serverId, workspaceId },
              },
            ],
          },
        },
      ],
    };
  }
  return {
    key: "memory-root-stack",
    index: 1,
    routes: [
      {
        key: "memory-host-route",
        name: "h/[serverId]",
        params: {},
      },
      {
        key: "memory-other-route",
        name: location.pathname === "/" ? "index" : location.pathname.slice(1),
      },
    ],
  };
}

function applyWorkspaceNavigationAction(
  current: MemoryRootStackState,
  action: NavigationAction,
): MemoryRootStackState | null {
  const payload = (action as { payload?: Record<string, unknown> }).payload;
  if (action.type === "REPLACE_PARAMS" && payload && typeof payload.params === "object") {
    const hostRoute = current.routes[current.index];
    const hostState = hostRoute?.state;
    if (!hostRoute || !hostState) return null;
    const targetParams = payload.params as Record<string, unknown>;
    const nextLeaves = hostState.routes.map((leaf) => {
      if (leaf.key !== action.source) return leaf;
      return Object.assign({}, leaf, { params: targetParams });
    });
    const nextRoutes = current.routes.map((route, idx) => {
      if (idx !== current.index) return route;
      return Object.assign({}, route, {
        state: Object.assign({}, hostState, { routes: nextLeaves }),
      });
    });
    return Object.assign({}, current, { routes: nextRoutes });
  }
  if (action.type === "POP_TO" && payload && typeof payload.name === "string") {
    const params = (payload.params ?? {}) as Record<string, unknown>;
    if (payload.name === "h/[serverId]") {
      const serverId = typeof params.serverId === "string" ? params.serverId : undefined;
      const screen =
        typeof params.screen === "string" ? params.screen : "workspace/[workspaceId]/index";
      const leafParams =
        params.params && typeof params.params === "object"
          ? (params.params as Record<string, unknown>)
          : {};
      return {
        key: current.key,
        index: 0,
        routes: [
          {
            key: "memory-host-route",
            name: "h/[serverId]",
            params: serverId ? { serverId } : {},
            state: {
              key: "memory-host-stack",
              index: 0,
              routes: [
                {
                  key: "memory-workspace-route",
                  name: screen,
                  params: leafParams,
                },
              ],
            },
          },
        ],
      };
    }
  }
  return null;
}

/**
 * Registers a test navigation ref that drives a `MemoryRouteLocationStore` through real
 * `REPLACE_PARAMS` and `POP_TO` dispatch actions (rather than forcing fallback `router.dismissTo`).
 */
export function bindMemoryWorkspaceRouteNavigation(store: MemoryRouteLocationStore): () => void {
  let rootState: MemoryRootStackState = buildRootStateFromStore(store);

  const unsubscribeStore = store.subscribe(() => {
    const nextPathname = store.getSnapshot().pathname;
    if (nextPathname !== rootState.routes[rootState.index]?.name) {
      rootState = buildRootStateFromStore(store);
    }
  });

  const navigation = {
    isReady: () => true,
    getRootState: () => rootState,
    getState: () => rootState,
    getCurrentRoute: () => {
      const top = rootState.routes[rootState.index];
      const nested = top?.state;
      return nested ? nested.routes[nested.index] : top;
    },
    dispatch: (action: NavigationAction) => {
      const next = applyWorkspaceNavigationAction(rootState, action);
      if (!next) return;
      rootState = next;
      act(() => {
        store.setRootState(rootState);
      });
    },
    addListener: () => () => {},
  };

  const unregister = registerWorkspaceRouteNavigationRef({
    ...navigation,
    current: navigation,
  } as unknown as NavigationContainerRefWithCurrent<ReactNavigation.RootParamList>);

  return () => {
    unsubscribeStore();
    unregister();
  };
}
