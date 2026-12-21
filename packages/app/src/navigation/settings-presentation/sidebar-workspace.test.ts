import { afterEach, describe, expect, it } from "vitest";
import { selectSettingsSidebarWorkspace } from "./model";
import { settingsPresentation } from "./session";
import {
  resolveSettingsSidebarGesturesEnabled,
  resolveSettingsSidebarWorkspace,
} from "./sidebar-workspace";

describe("settings sidebar presentation", () => {
  afterEach(() => {
    settingsPresentation.enterRoute({ key: "reset", pathname: "/new" }, null);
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
        isSettingsRoute: false,
        isSettingsRoot: false,
      }),
    ).toBe(true);
    expect(
      resolveSettingsSidebarGesturesEnabled({
        presentation: "overlay",
        isSettingsRoute: true,
        isSettingsRoot: true,
      }),
    ).toBe(true);
    expect(
      resolveSettingsSidebarGesturesEnabled({
        presentation: "overlay",
        isSettingsRoute: true,
        isSettingsRoot: false,
      }),
    ).toBe(false);
    expect(
      resolveSettingsSidebarGesturesEnabled({
        presentation: "hidden",
        isSettingsRoute: true,
        isSettingsRoot: true,
      }),
    ).toBe(false);
    expect(
      resolveSettingsSidebarGesturesEnabled({
        presentation: "dock",
        isSettingsRoute: true,
        isSettingsRoot: true,
      }),
    ).toBe(false);
  });
});
