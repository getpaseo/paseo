import { afterEach, describe, expect, it } from "vitest";
import { selectSettingsSidebarWorkspace } from "./model";
import { settingsPresentation } from "./session";
import {
  resolveSettingsSidebarGesturesEnabled,
  resolveSettingsSidebarPresentation,
  resolveSettingsSidebarWorkspace,
} from "./sidebar-workspace";

describe("settings sidebar presentation", () => {
  afterEach(() => {
    settingsPresentation.enterRoute({ key: "reset", pathname: "/open-project" }, null);
    settingsPresentation.clearSidebarReturn();
  });

  it("suspends the compact sidebar and exposes its origin only on Settings routes during a sidebar visit", () => {
    const origin = { serverId: "host-a", workspaceId: "ws-origin" };

    expect(
      resolveSettingsSidebarPresentation({
        presentation: "overlay",
        hasSidebarVisit: false,
        pathname: "/settings",
        isCompact: true,
      }),
    ).toBe("overlay");
    expect(
      resolveSettingsSidebarWorkspace({
        workspace: null,
        pathname: "/settings",
        isCompact: true,
      }),
    ).toBeNull();

    for (const pathname of ["/settings", "/settings/appearance"]) {
      expect(
        resolveSettingsSidebarPresentation({
          presentation: "overlay",
          hasSidebarVisit: true,
          pathname,
          isCompact: true,
        }),
      ).toBe("suspended");
      expect(
        resolveSettingsSidebarWorkspace({
          workspace: origin,
          pathname,
          isCompact: true,
        }),
      ).toEqual(origin);
    }

    // Wide layouts preserve caller presentation and drop the mobile Settings origin.
    expect(
      resolveSettingsSidebarPresentation({
        presentation: "dock",
        hasSidebarVisit: true,
        pathname: "/settings",
        isCompact: false,
      }),
    ).toBe("dock");
    expect(
      resolveSettingsSidebarWorkspace({
        workspace: origin,
        pathname: "/settings",
        isCompact: false,
      }),
    ).toBeNull();

    // Non-Settings routes keep their normal presentation and drop any Settings origin.
    expect(
      resolveSettingsSidebarPresentation({
        presentation: "overlay",
        hasSidebarVisit: true,
        pathname: "/new",
        isCompact: true,
      }),
    ).toBe("overlay");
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
    settingsPresentation.syncSettledPanel({ target: "agent-list", revision: 1 });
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

  it("enables the sidebar swipe-in gesture on Settings root only when suspended by a sidebar visit", () => {
    expect(
      resolveSettingsSidebarGesturesEnabled({
        presentation: "overlay",
        pathname: "/h/host/workspace/ws",
      }),
    ).toBe(true);
    expect(
      resolveSettingsSidebarGesturesEnabled({ presentation: "suspended", pathname: "/settings" }),
    ).toBe(true);
    expect(
      resolveSettingsSidebarGesturesEnabled({
        presentation: "suspended",
        pathname: "/settings/appearance",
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
