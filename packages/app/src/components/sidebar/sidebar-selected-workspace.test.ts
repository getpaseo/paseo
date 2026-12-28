import { describe, expect, it } from "vitest";
import {
  resolveSidebarSelectedWorkspace,
  resolveSidebarWorkspaceHighlightEnabled,
} from "./sidebar-selected-workspace";

describe("sidebar selected workspace", () => {
  const routeWorkspace = { serverId: "host-a", workspaceId: "ws-route" };
  const settingsOrigin = { serverId: "host-a", workspaceId: "ws-origin" };

  it("prefers the route workspace when present and falls back to the Settings origin otherwise", () => {
    expect(
      resolveSidebarSelectedWorkspace({
        routeWorkspace,
        settingsSidebarWorkspace: settingsOrigin,
      }),
    ).toBe(routeWorkspace);

    expect(
      resolveSidebarSelectedWorkspace({
        routeWorkspace: null,
        settingsSidebarWorkspace: settingsOrigin,
      }),
    ).toBe(settingsOrigin);

    expect(
      resolveSidebarSelectedWorkspace({
        routeWorkspace: null,
        settingsSidebarWorkspace: null,
      }),
    ).toBeNull();
  });

  it("enables row highlighting on host workspace routes or active Settings sidebar origins", () => {
    expect(
      resolveSidebarWorkspaceHighlightEnabled({
        isWorkspaceRoute: true,
        settingsSidebarWorkspace: null,
      }),
    ).toBe(true);

    expect(
      resolveSidebarWorkspaceHighlightEnabled({
        isWorkspaceRoute: false,
        settingsSidebarWorkspace: settingsOrigin,
      }),
    ).toBe(true);

    expect(
      resolveSidebarWorkspaceHighlightEnabled({
        isWorkspaceRoute: false,
        settingsSidebarWorkspace: null,
      }),
    ).toBe(false);
  });
});
