import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NavigationContainerRefWithCurrent } from "expo-router/react-navigation";
import { encodeWorkspaceIdForPathSegment } from "@/utils/host-routes";
import {
  getCurrentRouteLocation,
  getFocusedWorkspaceSelection,
  navigateToHostWorkspaceRoute,
  registerWorkspaceRouteNavigationRef,
} from "./workspace-route-navigation";

function createNavigationRef(
  rootState: unknown,
  options: {
    ready?: boolean;
    state?: unknown;
    currentRoute?: { name: string; params?: object };
  } = {},
) {
  const dispatch = vi.fn();
  let ready = options.ready ?? true;
  const readyListeners = new Set<() => void>();
  const navigation = {
    isReady: () => ready,
    getRootState: () => rootState,
    getState: () => options.state,
    getCurrentRoute: () => options.currentRoute,
    dispatch,
    addListener: (event: string, listener: () => void) => {
      if (event === "ready") readyListeners.add(listener);
      return () => readyListeners.delete(listener);
    },
  };
  const navigationRef = {
    ...navigation,
    current: navigation,
  } as unknown as NavigationContainerRefWithCurrent<ReactNavigation.RootParamList>;

  return {
    navigationRef,
    dispatch,
    becomeReady() {
      ready = true;
      for (const listener of readyListeners) listener();
    },
  };
}

describe("navigateToHostWorkspaceRoute", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registerWorkspaceRouteNavigationRef(createNavigationRef({}).navigationRef)();
  });

  it("falls back to route navigation when no host route is mounted yet", () => {
    const { navigationRef, dispatch } = createNavigationRef({
      key: "root-stack",
      routeNames: ["index", "settings/[section]", "h/[serverId]"],
      routes: [{ key: "settings-general", name: "settings/[section]" }],
    });
    registerWorkspaceRouteNavigationRef(navigationRef);
    const dismissTo = vi.fn();

    navigateToHostWorkspaceRoute("/h/server-1/workspace/workspace-a", { dismissTo });

    expect(dispatch).not.toHaveBeenCalled();
    expect(dismissTo).toHaveBeenCalledWith("/h/server-1/workspace/workspace-a");
  });

  it("dispatches direct REPLACE_PARAMS on same-host workspace-to-workspace switches", () => {
    const { navigationRef, dispatch } = createNavigationRef({
      key: "root-stack",
      index: 0,
      routes: [
        {
          key: "host-server-1",
          name: "h/[serverId]",
          params: { serverId: "server-1" },
          state: {
            key: "host-stack-1",
            index: 0,
            routes: [
              {
                key: "ws-route-1",
                name: "workspace/[workspaceId]/index",
                params: {
                  serverId: "server-1",
                  workspaceId: "workspace-a",
                  open: "agent:stale",
                },
              },
            ],
          },
        },
      ],
    });
    registerWorkspaceRouteNavigationRef(navigationRef);
    const dismissTo = vi.fn();

    navigateToHostWorkspaceRoute("/h/server-1/workspace/workspace-b", { dismissTo });

    expect(dismissTo).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledWith({
      type: "REPLACE_PARAMS",
      target: "host-stack-1",
      source: "ws-route-1",
      payload: {
        params: {
          serverId: "server-1",
          workspaceId: "workspace-b",
        },
      },
    });
  });

  it("skips redundant REPLACE_PARAMS when already at the exact same workspace and open param", () => {
    const { navigationRef, dispatch } = createNavigationRef({
      key: "root-stack",
      index: 0,
      routes: [
        {
          key: "host-server-1",
          name: "h/[serverId]",
          params: { serverId: "server-1" },
          state: {
            key: "host-stack-1",
            index: 0,
            routes: [
              {
                key: "ws-route-1",
                name: "workspace/[workspaceId]/index",
                params: {
                  serverId: "server-1",
                  workspaceId: "workspace-a",
                },
              },
            ],
          },
        },
      ],
    });
    registerWorkspaceRouteNavigationRef(navigationRef);
    const dismissTo = vi.fn();

    navigateToHostWorkspaceRoute("/h/server-1/workspace/workspace-a", { dismissTo });

    expect(dispatch).not.toHaveBeenCalled();
    expect(dismissTo).not.toHaveBeenCalled();
  });

  it("encodes opaque workspace IDs when dispatching REPLACE_PARAMS", () => {
    const encoded = encodeWorkspaceIdForPathSegment("/repo/space dir");
    const { navigationRef, dispatch } = createNavigationRef({
      key: "root-stack",
      index: 0,
      routes: [
        {
          key: "host-server-1",
          name: "h/[serverId]",
          params: { serverId: "server-1" },
          state: {
            key: "host-stack-1",
            index: 0,
            routes: [
              {
                key: "ws-route-1",
                name: "workspace/[workspaceId]/index",
                params: { serverId: "server-1", workspaceId: "workspace-a" },
              },
            ],
          },
        },
      ],
    });
    registerWorkspaceRouteNavigationRef(navigationRef);

    navigateToHostWorkspaceRoute(`/h/server-1/workspace/${encoded}`);

    expect(dispatch).toHaveBeenCalledWith({
      type: "REPLACE_PARAMS",
      target: "host-stack-1",
      source: "ws-route-1",
      payload: {
        params: {
          serverId: "server-1",
          workspaceId: encoded,
        },
      },
    });
  });

  it("dispatches POP_TO inside hostStack when focused on another same-host leaf", () => {
    const { navigationRef, dispatch } = createNavigationRef({
      key: "root-stack",
      index: 0,
      routes: [
        {
          key: "host-server-1",
          name: "h/[serverId]",
          params: { serverId: "server-1" },
          state: {
            key: "host-stack-1",
            index: 1,
            routes: [
              {
                key: "ws-route-1",
                name: "workspace/[workspaceId]/index",
                params: { serverId: "server-1", workspaceId: "workspace-a" },
              },
              {
                key: "plugin-route-1",
                name: "plugin/[pluginId]/[contributionKind]/[contributionId]",
                params: {
                  serverId: "server-1",
                  pluginId: "git",
                  contributionKind: "surface",
                  contributionId: "status",
                },
              },
            ],
          },
        },
      ],
    });
    registerWorkspaceRouteNavigationRef(navigationRef);
    const dismissTo = vi.fn();

    navigateToHostWorkspaceRoute("/h/server-1/workspace/workspace-b", { dismissTo });

    expect(dismissTo).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledWith({
      type: "POP_TO",
      target: "host-stack-1",
      payload: {
        name: "workspace/[workspaceId]/index",
        params: {
          serverId: "server-1",
          workspaceId: "workspace-b",
        },
      },
    });
  });

  it("dispatches POP_TO on rootStack for cross-host switches so HostRouteLayout updates first", () => {
    const { navigationRef, dispatch } = createNavigationRef({
      key: "root-stack",
      index: 0,
      routes: [
        {
          key: "host-server-1",
          name: "h/[serverId]",
          params: { serverId: "server-1" },
          state: {
            key: "host-stack-1",
            index: 0,
            routes: [
              {
                key: "ws-route-1",
                name: "workspace/[workspaceId]/index",
                params: { serverId: "server-1", workspaceId: "workspace-a" },
              },
            ],
          },
        },
      ],
    });
    registerWorkspaceRouteNavigationRef(navigationRef);
    const dismissTo = vi.fn();

    navigateToHostWorkspaceRoute("/h/server-2/workspace/workspace-b", { dismissTo });

    expect(dismissTo).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledWith({
      type: "POP_TO",
      target: "root-stack",
      payload: {
        name: "h/[serverId]",
        params: {
          serverId: "server-2",
          screen: "workspace/[workspaceId]/index",
          params: {
            serverId: "server-2",
            workspaceId: "workspace-b",
          },
          pop: true,
        },
      },
    });
  });

  it("pops to the mounted host route when returning from an app-wide route", () => {
    const { navigationRef, dispatch } = createNavigationRef({
      key: "root-stack",
      index: 1,
      routeNames: ["index", "settings/[section]", "h/[serverId]"],
      routes: [
        {
          key: "host-server-1",
          name: "h/[serverId]",
          params: { serverId: "server-1" },
        },
        { key: "settings-general", name: "settings/[section]" },
      ],
    });
    registerWorkspaceRouteNavigationRef(navigationRef);
    const dismissTo = vi.fn();

    navigateToHostWorkspaceRoute("/h/server-1/workspace/workspace-a", { dismissTo });

    expect(dismissTo).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledWith({
      type: "POP_TO",
      target: "root-stack",
      payload: {
        name: "h/[serverId]",
        params: {
          serverId: "server-1",
          screen: "workspace/[workspaceId]/index",
          params: {
            serverId: "server-1",
            workspaceId: "workspace-a",
          },
          pop: true,
        },
      },
    });
  });

  it("preserves a workspace open intent in the POP_TO target", () => {
    const { navigationRef, dispatch } = createNavigationRef({
      key: "root-stack",
      index: 1,
      routes: [
        { key: "host-server-1", name: "h/[serverId]" },
        { key: "new", name: "new" },
      ],
    });
    registerWorkspaceRouteNavigationRef(navigationRef);

    navigateToHostWorkspaceRoute("/h/server-1/workspace/workspace-a?open=agent%3Aagent-1");

    expect(dispatch).toHaveBeenCalledWith({
      type: "POP_TO",
      target: "root-stack",
      payload: {
        name: "h/[serverId]",
        params: {
          serverId: "server-1",
          screen: "workspace/[workspaceId]/index",
          params: {
            serverId: "server-1",
            workspaceId: "workspace-a",
            open: "agent:agent-1",
          },
          pop: true,
        },
      },
    });
  });

  it("waits for the root navigator before applying a route intent", () => {
    const { navigationRef, becomeReady } = createNavigationRef(
      {
        key: "root-stack",
        routes: [{ key: "launcher", name: "index" }],
      },
      { ready: false },
    );
    registerWorkspaceRouteNavigationRef(navigationRef);
    const dismissTo = vi.fn();

    navigateToHostWorkspaceRoute("/h/server-1/workspace/workspace-a", { dismissTo });
    expect(dismissTo).not.toHaveBeenCalled();

    becomeReady();
    expect(dismissTo).toHaveBeenCalledWith("/h/server-1/workspace/workspace-a");
    becomeReady();
    expect(dismissTo).toHaveBeenCalledTimes(1);
  });

  it("retains an intent submitted before the root ref registers", () => {
    const dismissTo = vi.fn();
    navigateToHostWorkspaceRoute("/h/server-1/workspace/workspace-a", { dismissTo });
    expect(dismissTo).not.toHaveBeenCalled();

    const root = createNavigationRef({}, { ready: false });
    const unregister = registerWorkspaceRouteNavigationRef(root.navigationRef);
    expect(dismissTo).not.toHaveBeenCalled();
    root.becomeReady();
    expect(dismissTo).toHaveBeenCalledExactlyOnceWith("/h/server-1/workspace/workspace-a");
    unregister();
  });

  it("keeps only the latest route intent while the root navigator is unavailable", () => {
    const { navigationRef, becomeReady } = createNavigationRef({}, { ready: false });
    registerWorkspaceRouteNavigationRef(navigationRef);
    const firstDismissTo = vi.fn();
    const latestDismissTo = vi.fn();

    navigateToHostWorkspaceRoute("/h/server-1/workspace/workspace-a", {
      dismissTo: firstDismissTo,
    });
    navigateToHostWorkspaceRoute("/h/server-1/workspace/workspace-b", {
      dismissTo: latestDismissTo,
    });
    becomeReady();

    expect(firstDismissTo).not.toHaveBeenCalled();
    expect(latestDismissTo).toHaveBeenCalledWith("/h/server-1/workspace/workspace-b");
  });

  it("preserves a pending route intent across root navigator re-registration", () => {
    const first = createNavigationRef({}, { ready: false });
    const unregisterFirst = registerWorkspaceRouteNavigationRef(first.navigationRef);
    const dismissTo = vi.fn();
    navigateToHostWorkspaceRoute("/h/server-1/workspace/workspace-a", { dismissTo });

    unregisterFirst();
    first.becomeReady();
    expect(dismissTo).not.toHaveBeenCalled();

    const replacement = createNavigationRef({
      key: "root-stack",
      routes: [{ key: "launcher", name: "index" }],
    });
    registerWorkspaceRouteNavigationRef(replacement.navigationRef);

    expect(dismissTo).toHaveBeenCalledWith("/h/server-1/workspace/workspace-a");
  });
});

describe("getFocusedWorkspaceSelection", () => {
  function focusRootState(rootState: unknown) {
    registerWorkspaceRouteNavigationRef(createNavigationRef(rootState).navigationRef);
  }

  it("returns the workspace on screen from rootState", () => {
    focusRootState({
      key: "root-stack",
      index: 0,
      routes: [
        {
          key: "host-1",
          name: "h/[serverId]",
          params: { serverId: "server-1" },
          state: {
            key: "host-stack-1",
            index: 0,
            routes: [
              {
                key: "ws-1",
                name: "workspace/[workspaceId]/index",
                params: { serverId: "server-1", workspaceId: "workspace-a" },
              },
            ],
          },
        },
      ],
    });

    expect(getFocusedWorkspaceSelection()).toEqual({
      serverId: "server-1",
      workspaceId: "workspace-a",
    });
  });

  it("agrees with deriveRouteLocationFromRootState when index is omitted on multi-route state", () => {
    const rootState = {
      key: "root-stack",
      routes: [
        {
          key: "host-1",
          name: "h/[serverId]",
          params: { serverId: "server-1" },
          state: {
            key: "host-stack-1",
            routes: [
              {
                key: "ws-1",
                name: "workspace/[workspaceId]/index",
                params: { serverId: "server-1", workspaceId: "workspace-first" },
              },
              {
                key: "ws-2",
                name: "workspace/[workspaceId]/index",
                params: { serverId: "server-1", workspaceId: "workspace-second" },
              },
            ],
          },
        },
        { key: "settings-general", name: "settings/[section]", params: { section: "general" } },
      ],
    };
    const { navigationRef, dispatch } = createNavigationRef(rootState);
    registerWorkspaceRouteNavigationRef(navigationRef);

    expect(getFocusedWorkspaceSelection()).toEqual({
      serverId: "server-1",
      workspaceId: "workspace-first",
    });

    navigateToHostWorkspaceRoute("/h/server-1/workspace/workspace-next");
    expect(dispatch).toHaveBeenCalledWith({
      type: "REPLACE_PARAMS",
      target: "host-stack-1",
      source: "ws-1",
      payload: {
        params: {
          serverId: "server-1",
          workspaceId: "workspace-next",
        },
      },
    });
  });

  it("returns null when a non-workspace screen is focused", () => {
    focusRootState({
      key: "root-stack",
      index: 1,
      routes: [
        {
          key: "host-1",
          name: "h/[serverId]",
          params: { serverId: "server-1" },
          state: {
            key: "host-stack-1",
            index: 0,
            routes: [
              {
                key: "ws-1",
                name: "workspace/[workspaceId]/index",
                params: { serverId: "server-1", workspaceId: "workspace-a" },
              },
            ],
          },
        },
        { key: "settings-general", name: "settings/[section]", params: { section: "general" } },
      ],
    });

    expect(getFocusedWorkspaceSelection()).toBeNull();
  });
});

describe("getCurrentRouteLocation", () => {
  it("falls back to navigation.getState() when getRootState() is undefined", () => {
    const { navigationRef } = createNavigationRef(undefined, {
      state: {
        index: 0,
        routes: [
          {
            key: "host-1",
            name: "h/[serverId]",
            params: {
              serverId: "server-1",
              screen: "workspace/[workspaceId]/index",
              params: { serverId: "server-1", workspaceId: "workspace-a" },
            },
          },
        ],
      },
    });
    const unregister = registerWorkspaceRouteNavigationRef(navigationRef);

    expect(getCurrentRouteLocation()).toMatchObject({
      pathname: "/h/server-1/workspace/workspace-a",
      activeWorkspace: { serverId: "server-1", workspaceId: "workspace-a" },
      isWorkspaceRoute: true,
    });

    unregister();
  });
});
