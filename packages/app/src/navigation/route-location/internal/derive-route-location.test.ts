import { describe, expect, it } from "vitest";
import { encodeWorkspaceIdForPathSegment } from "@/utils/host-routes";
import {
  deriveRouteLocationFromPathname,
  deriveRouteLocationFromRootState,
  EMPTY_ROUTE_LOCATION,
} from "./derive-route-location";

describe("deriveRouteLocationFromRootState", () => {
  it("returns EMPTY_ROUTE_LOCATION for nullish or empty state", () => {
    expect(deriveRouteLocationFromRootState(undefined)).toBe(EMPTY_ROUTE_LOCATION);
    expect(deriveRouteLocationFromRootState(null)).toBe(EMPTY_ROUTE_LOCATION);
    expect(deriveRouteLocationFromRootState({})).toBe(EMPTY_ROUTE_LOCATION);
    expect(deriveRouteLocationFromRootState({ routes: [] })).toBe(EMPTY_ROUTE_LOCATION);
  });

  it("derives startup root / with and without __root slot wrapper", () => {
    const withWrapper = deriveRouteLocationFromRootState({
      index: 0,
      routes: [
        {
          key: "__root-1",
          name: "__root",
          state: {
            index: 0,
            routes: [{ key: "index-1", name: "index" }],
          },
        },
      ],
    });
    expect(withWrapper).toMatchObject({
      pathname: "/",
      rootRouteKey: "index-1",
      focusedRouteName: "index",
      routeServerId: null,
      activeWorkspace: null,
      activeWorkspaceRef: null,
      isWorkspaceRoute: false,
      isSettingsRoute: false,
      isSettingsRoot: false,
      isNewWorkspaceRoute: false,
      isSchedulesRoute: false,
      isPluginsRoute: false,
      atStartupIndex: true,
    });

    const withoutWrapper = deriveRouteLocationFromRootState({
      index: 0,
      routes: [{ key: "index-direct", name: "index" }],
    });
    expect(withoutWrapper.pathname).toBe("/");
    expect(withoutWrapper.rootRouteKey).toBe("index-direct");
    expect(withoutWrapper.atStartupIndex).toBe(true);
  });

  it("derives host home /h/[serverId] as startup index with routeServerId and no active workspace", () => {
    const location = deriveRouteLocationFromRootState({
      index: 0,
      routes: [
        {
          key: "__root-1",
          name: "__root",
          state: {
            index: 0,
            routes: [
              {
                key: "host-1",
                name: "h/[serverId]",
                params: { serverId: "srv-1" },
                state: {
                  index: 0,
                  routes: [{ key: "host-index", name: "index" }],
                },
              },
            ],
          },
        },
      ],
    });

    expect(location).toMatchObject({
      pathname: "/h/srv-1",
      rootRouteKey: "host-1",
      focusedRouteName: "index",
      routeServerId: "srv-1",
      activeWorkspace: null,
      activeWorkspaceRef: null,
      isWorkspaceRoute: false,
      atStartupIndex: true,
    });
  });

  it("derives host workspace routes including plain IDs, b64_ encoded IDs, and query params", () => {
    const opaqueId = "/tmp/my workspace/with spaces & #chars";
    const encodedWorkspaceId = encodeWorkspaceIdForPathSegment(opaqueId);
    expect(encodedWorkspaceId.startsWith("b64_")).toBe(true);

    const location = deriveRouteLocationFromRootState({
      index: 0,
      routes: [
        {
          key: "__root-1",
          name: "__root",
          state: {
            index: 0,
            routes: [
              {
                key: "host-1",
                name: "h/[serverId]",
                params: { serverId: "srv-1" },
                state: {
                  index: 0,
                  routes: [
                    {
                      key: "ws-1",
                      name: "workspace/[workspaceId]/index",
                      params: {
                        serverId: "srv-1",
                        workspaceId: encodedWorkspaceId,
                        open: "agent%3Aagent-42",
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      ],
    });

    expect(location).toMatchObject({
      pathname: `/h/srv-1/workspace/${encodedWorkspaceId}`,
      rootRouteKey: "host-1",
      focusedRouteName: "workspace/[workspaceId]/index",
      routeServerId: "srv-1",
      activeWorkspace: { serverId: "srv-1", workspaceId: opaqueId },
      activeWorkspaceRef: {
        serverId: "srv-1",
        workspaceId: opaqueId,
        key: `srv-1:${opaqueId}`,
      },
      isWorkspaceRoute: true,
      isSettingsRoute: false,
      atStartupIndex: false,
    });
    expect(location.focusedParams).toEqual({
      serverId: "srv-1",
      workspaceId: encodedWorkspaceId,
      open: "agent:agent-42",
    });
  });

  it("walks unhydrated nested route.params.screen and route.params.params when route.state is absent", () => {
    const location = deriveRouteLocationFromRootState({
      index: 0,
      routes: [
        {
          key: "__root-1",
          name: "__root",
          state: {
            index: 0,
            routes: [
              {
                key: "host-unhydrated",
                name: "h/[serverId]",
                params: {
                  serverId: "srv-2",
                  screen: "workspace/[workspaceId]/index",
                  params: {
                    serverId: "srv-2",
                    workspaceId: "ws-pending",
                    open: "agent:a-1",
                  },
                  pop: true,
                },
              },
            ],
          },
        },
      ],
    });

    expect(location).toMatchObject({
      pathname: "/h/srv-2/workspace/ws-pending",
      rootRouteKey: "host-unhydrated",
      focusedRouteName: "workspace/[workspaceId]/index",
      routeServerId: "srv-2",
      activeWorkspace: { serverId: "srv-2", workspaceId: "ws-pending" },
      isWorkspaceRoute: true,
      atStartupIndex: false,
    });
    expect(location.focusedParams.open).toBe("agent:a-1");
  });

  it("prefers hydrated child route.state over stale parent params after REPLACE_PARAMS", () => {
    const location = deriveRouteLocationFromRootState({
      index: 0,
      routes: [
        {
          key: "host-1",
          name: "h/[serverId]",
          params: {
            serverId: "srv-1",
            screen: "workspace/[workspaceId]/index",
            params: { serverId: "srv-1", workspaceId: "ws-stale" },
            pop: true,
          },
          state: {
            index: 0,
            routes: [
              {
                key: "ws-leaf",
                name: "workspace/[workspaceId]/index",
                params: { serverId: "srv-1", workspaceId: "ws-fresh" },
              },
            ],
          },
        },
      ],
    });

    expect(location.pathname).toBe("/h/srv-1/workspace/ws-fresh");
    expect(location.activeWorkspace).toEqual({ serverId: "srv-1", workspaceId: "ws-fresh" });
  });

  it("derives settings root, settings section, host settings, /new, and /schedules accurately", () => {
    const settingsRoot = deriveRouteLocationFromRootState({
      index: 1,
      routes: [
        { key: "host-1", name: "h/[serverId]", params: { serverId: "srv-1" } },
        { key: "settings-root", name: "settings/index" },
      ],
    });
    expect(settingsRoot).toMatchObject({
      pathname: "/settings",
      rootRouteKey: "settings-root",
      isSettingsRoute: true,
      isSettingsRoot: true,
      isWorkspaceRoute: false,
      routeServerId: null,
      activeWorkspace: null,
      atStartupIndex: false,
    });

    const settingsSection = deriveRouteLocationFromRootState({
      index: 0,
      routes: [
        {
          key: "settings-general",
          name: "settings/[section]",
          params: { section: "general" },
        },
      ],
    });
    expect(settingsSection).toMatchObject({
      pathname: "/settings/general",
      rootRouteKey: "settings-general",
      isSettingsRoute: true,
      isSettingsRoot: false,
      activeWorkspace: null,
    });

    const hostPluginSettings = deriveRouteLocationFromRootState({
      index: 0,
      routes: [
        {
          key: "settings-plugin",
          name: "settings/hosts/[serverId]/plugins/[pluginId]/[screenId]",
          params: { serverId: "srv-1", pluginId: "git", screenId: "branches" },
        },
      ],
    });
    expect(hostPluginSettings).toMatchObject({
      pathname: "/settings/hosts/srv-1/plugins/git/branches",
      isSettingsRoute: true,
      isSettingsRoot: false,
      routeServerId: null,
      activeWorkspace: null,
    });

    const newRoute = deriveRouteLocationFromRootState({
      index: 0,
      routes: [{ key: "new-1", name: "new", params: { serverId: "srv-1" } }],
    });
    expect(newRoute).toMatchObject({
      pathname: "/new",
      isNewWorkspaceRoute: true,
      isSchedulesRoute: false,
      isWorkspaceRoute: false,
      routeServerId: null,
      activeWorkspace: null,
    });

    const schedulesRoute = deriveRouteLocationFromRootState({
      index: 0,
      routes: [{ key: "sched-1", name: "schedules" }],
    });
    expect(schedulesRoute).toMatchObject({
      pathname: "/schedules",
      isSchedulesRoute: true,
      isNewWorkspaceRoute: false,
      isWorkspaceRoute: false,
    });
  });

  it("marks the Plugins screen and every plugin's page as Plugins, outside Settings", () => {
    const routes = [
      { name: "plugins/index", pathname: "/plugins" },
      {
        name: "plugins/hosts/[serverId]/[pluginId]/index",
        params: { serverId: "srv-1", pluginId: "git" },
        pathname: "/plugins/hosts/srv-1/git",
      },
      {
        name: "plugins/directory/[owner]/[slug]",
        params: { owner: "acme", slug: "notes" },
        pathname: "/plugins/directory/acme/notes",
      },
    ];
    for (const { name, params, pathname } of routes) {
      const location = deriveRouteLocationFromRootState({
        index: 0,
        routes: [{ key: "plugins-1", name, params }],
      });
      expect(location, name).toMatchObject({
        pathname,
        isPluginsRoute: true,
        isSettingsRoute: false,
        routeServerId: null,
        activeWorkspace: null,
      });
    }
  });

  it("derives host plugin routes and preserves prefixed screen params", () => {
    const location = deriveRouteLocationFromRootState({
      index: 0,
      routes: [
        {
          key: "host-1",
          name: "h/[serverId]",
          params: { serverId: "srv-1" },
          state: {
            index: 0,
            routes: [
              {
                key: "plugin-1",
                name: "plugin/[pluginId]/[contributionKind]/[contributionId]",
                params: {
                  serverId: "srv-1",
                  pluginId: "@paseo/git",
                  contributionKind: "surface",
                  contributionId: "overview",
                  "param.branch": "main",
                },
              },
            ],
          },
        },
      ],
    });

    expect(location).toMatchObject({
      pathname: "/h/srv-1/plugin/%40paseo%2Fgit/surface/overview",
      routeServerId: "srv-1",
      activeWorkspace: null,
      isWorkspaceRoute: false,
      atStartupIndex: false,
    });
    expect(location.focusedParams["param.branch"]).toBe("main");
  });

  it("caches derived locations per immutable rootState object reference", () => {
    const state = {
      index: 0,
      routes: [
        {
          key: "host-1",
          name: "h/[serverId]",
          params: { serverId: "srv-1" },
          state: {
            index: 0,
            routes: [
              {
                key: "ws-1",
                name: "workspace/[workspaceId]/index",
                params: { serverId: "srv-1", workspaceId: "ws-1" },
              },
            ],
          },
        },
      ],
    };
    const first = deriveRouteLocationFromRootState(state);
    const second = deriveRouteLocationFromRootState(state);
    expect(second).toBe(first);
  });

  it("strips search and hash when deriving from pathname", () => {
    const loc = deriveRouteLocationFromPathname("/h/srv-1/workspace/ws-1?open=agent%3Aa1#top");
    expect(loc.pathname).toBe("/h/srv-1/workspace/ws-1");
    expect(loc.activeWorkspace).toEqual({ serverId: "srv-1", workspaceId: "ws-1" });
    expect(loc.isWorkspaceRoute).toBe(true);
  });
});
