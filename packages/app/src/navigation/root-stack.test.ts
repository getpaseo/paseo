import { describe, expect, it } from "vitest";
import {
  COMPACT_SETTINGS_DETAIL_OPTIONS,
  PROTECTED_ROOT_SCREENS,
  ROOT_STACK_SCREEN_OPTIONS,
  UNPROTECTED_ROOT_SCREENS,
  resolveRootStackScreenOptions,
} from "./root-stack";

const SETTINGS_DETAIL_SCREENS = new Set([
  "settings/[section]",
  "settings/hosts/index",
  "settings/device-hosts/[serverId]",
  "settings/hosts/[serverId]/index",
  "settings/hosts/[serverId]/[hostSection]",
  "settings/hosts/[serverId]/plugins/[pluginId]/index",
  "settings/hosts/[serverId]/plugins/[pluginId]/[screenId]",
  "settings/hosts/[serverId]/plugin-directory/[owner]/[slug]",
  "settings/hosts/[serverId]/projects/index",
  "settings/hosts/[serverId]/projects/[projectId]",
  "settings/hosts/[serverId]/providers/[providerId]",
]);

describe("root stack settings transitions", () => {
  it("uses platform default animations on compact Settings drill-down screens only", () => {
    expect(ROOT_STACK_SCREEN_OPTIONS).toEqual({
      headerShown: false,
      animation: "none",
    });

    const allScreens = ["index", ...PROTECTED_ROOT_SCREENS, ...UNPROTECTED_ROOT_SCREENS];
    for (const screenName of allScreens) {
      if (SETTINGS_DETAIL_SCREENS.has(screenName)) {
        expect(resolveRootStackScreenOptions(screenName, true), screenName).toEqual(
          COMPACT_SETTINGS_DETAIL_OPTIONS,
        );
        expect(COMPACT_SETTINGS_DETAIL_OPTIONS).toEqual({ animation: "default" });
      } else {
        expect(resolveRootStackScreenOptions(screenName, true), screenName).toBeUndefined();
      }
    }
  });

  it("disables the platform pop gesture on compact Settings root only during a sidebar visit", () => {
    expect(resolveRootStackScreenOptions("settings/index", true, true)).toEqual({
      gestureEnabled: false,
    });
    expect(resolveRootStackScreenOptions("settings/index", true, false)).toBeUndefined();
    expect(resolveRootStackScreenOptions("settings/index", false, true)).toBeUndefined();

    // Detail screens still keep platform push/pop animations (and swipe-back) during sidebar visits.
    expect(resolveRootStackScreenOptions("settings/[section]", true, true)).toEqual({
      animation: "default",
    });
  });

  it("keeps every root screen un-animated on wide layouts", () => {
    const allScreens = ["index", ...PROTECTED_ROOT_SCREENS, ...UNPROTECTED_ROOT_SCREENS];
    for (const screenName of allScreens) {
      expect(resolveRootStackScreenOptions(screenName, false), screenName).toBeUndefined();
      expect(resolveRootStackScreenOptions(screenName, false, true), screenName).toBeUndefined();
    }
  });
});
