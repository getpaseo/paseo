import { afterEach, describe, expect, it } from "vitest";
import { selectSettingsSidebarWorkspace } from "./model";
import { settingsPresentation } from "./session";
import {
  resolveSettingsSidebarGesturesEnabled,
  resolveSettingsSidebarWorkspace,
} from "./sidebar-workspace";

describe("settings sidebar presentation", () => {
  afterEach(() => {
    settingsPresentation.enterRoute({ key: "reset", pathname: "/open-project" }, null);
    settingsPresentation.clearSidebarVisit();
  });

  it("exposes its originating workspace only on compact Settings routes", () => {
    const origin = { serverId: "host-a", workspaceId: "ws-origin" };

    expect(
      resolveSettingsSidebarWorkspace({
        workspace: null,
        pathname: "/settings",
        isCompact: true,
      }),
    ).toBeNull();

    for (const pathname of ["/settings", "/settings/appearance"]) {
      expect(
        resolveSettingsSidebarWorkspace({
          workspace: origin,
          pathname,
          isCompact: true,
        }),
      ).toEqual(origin);
    }

    // Wide layouts and non-Settings routes drop the mobile Settings origin.
    expect(
      resolveSettingsSidebarWorkspace({
        workspace: origin,
        pathname: "/settings",
        isCompact: false,
      }),
    ).toBeNull();

    expect(
      resolveSettingsSidebarWorkspace({
        workspace: origin,
        pathname: "/new",
        isCompact: true,
      }),
    ).toBeNull();
  });

  it("tracks sidebar visit selection across Settings routes until leaving", () => {
    const origin = { serverId: "host-a", workspaceId: "ws-origin" };
    settingsPresentation.beginSidebarVisit(origin);
    settingsPresentation.enterRoute({ key: "settings-root", pathname: "/settings" }, "host-a");

    expect(selectSettingsSidebarWorkspace(settingsPresentation.store.getState())).toEqual(origin);

    settingsPresentation.enterRoute(
      { key: "settings-appearance", pathname: "/settings/appearance" },
      "host-a",
    );
    expect(selectSettingsSidebarWorkspace(settingsPresentation.store.getState())).toEqual(origin);

    settingsPresentation.enterRoute({ key: "new-workspace", pathname: "/new" }, null);
    expect(selectSettingsSidebarWorkspace(settingsPresentation.store.getState())).toBeNull();
  });

  it("enables the sidebar swipe-in gesture on Settings root only when overlay is active", () => {
    expect(
      resolveSettingsSidebarGesturesEnabled({
        presentation: "overlay",
        pathname: "/h/host/workspace/ws",
      }),
    ).toBe(true);
    expect(
      resolveSettingsSidebarGesturesEnabled({ presentation: "overlay", pathname: "/settings" }),
    ).toBe(true);
    expect(
      resolveSettingsSidebarGesturesEnabled({
        presentation: "overlay",
        pathname: "/settings/appearance",
      }),
    ).toBe(false);
    expect(
      resolveSettingsSidebarGesturesEnabled({
        presentation: "overlay",
        pathname: "/settings/hosts/host-a/daemon",
      }),
    ).toBe(false);
    expect(
      resolveSettingsSidebarGesturesEnabled({ presentation: "hidden", pathname: "/settings" }),
    ).toBe(false);
    expect(
      resolveSettingsSidebarGesturesEnabled({ presentation: "dock", pathname: "/settings" }),
    ).toBe(false);
  });
});
