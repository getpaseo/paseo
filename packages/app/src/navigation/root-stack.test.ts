import React, { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { resolveCenterSlotPinnedWidth } from "@/shell-layout/region-slot";
import {
  AppRootStack,
  COMPACT_DETAIL_OPTIONS,
  PROTECTED_ROOT_SCREENS,
  ROOT_STACK_SCREEN_OPTIONS,
  UNPROTECTED_ROOT_SCREENS,
  resolveRootStackScreenOptions,
} from "./root-stack";

const DETAIL_SCREENS = new Set([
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
  "settings/hosts/[serverId]/agent-profiles/[profileId]",
  "settings/hosts/[serverId]/new-agent-profile",
  "plugins/hosts/[serverId]/[pluginId]/index",
  "plugins/hosts/[serverId]/[pluginId]/[screenId]",
  "plugins/directory/[owner]/[slug]",
]);

describe("root stack transitions", () => {
  it("uses platform default animations on compact drill-down screens only", () => {
    expect(ROOT_STACK_SCREEN_OPTIONS).toEqual({
      headerShown: false,
      animation: "none",
    });

    const allScreens = ["index", ...PROTECTED_ROOT_SCREENS, ...UNPROTECTED_ROOT_SCREENS];
    for (const screenName of allScreens) {
      if (DETAIL_SCREENS.has(screenName)) {
        expect(resolveRootStackScreenOptions(screenName, true), screenName).toEqual(
          COMPACT_DETAIL_OPTIONS,
        );
        expect(COMPACT_DETAIL_OPTIONS).toEqual({ animation: "default" });
      } else {
        expect(resolveRootStackScreenOptions(screenName, true), screenName).toBeUndefined();
      }
    }
  });

  it("disables the platform pop gesture on compact Settings root when hosts exist", () => {
    expect(resolveRootStackScreenOptions("settings/index", true, true)).toEqual({
      gestureEnabled: false,
    });
    expect(resolveRootStackScreenOptions("settings/index", true, false)).toBeUndefined();
    expect(resolveRootStackScreenOptions("settings/index", false, true)).toBeUndefined();

    // Detail screens still keep platform push/pop animations (and swipe-back).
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

  it("keeps every Settings route registered outside Stack.Protected while storeReady is false", () => {
    expect(PROTECTED_ROOT_SCREENS.filter((name) => name.startsWith("settings/"))).toEqual([]);
    expect(UNPROTECTED_ROOT_SCREENS).toContain("settings/index");
    expect(UNPROTECTED_ROOT_SCREENS).toContain("settings/[section]");
    expect(UNPROTECTED_ROOT_SCREENS).toContain("settings/hosts/index");

    const registeredWhileBooting: string[] = [];
    const TestStack = ({ children }: { children?: ReactNode }) =>
      React.createElement(React.Fragment, null, children);
    const TestProtected = ({ guard, children }: { guard: boolean; children?: ReactNode }) =>
      guard ? React.createElement(React.Fragment, null, children) : null;
    const TestScreen = ({ name }: { name: string }) => {
      registeredWhileBooting.push(name);
      return null;
    };

    renderToStaticMarkup(
      React.createElement(AppRootStack, {
        storeReady: false,
        StackComponent: TestStack as never,
        ScreenComponent: TestScreen,
        ProtectedComponent: TestProtected,
      }),
    );

    expect(registeredWhileBooting).toContain("settings/index");
    expect(registeredWhileBooting).toContain("settings/[section]");
    expect(registeredWhileBooting).toContain("settings/hosts/index");
  });
});

describe("CenterSlot native idle width pinning", () => {
  it("pins native idle width once and skips pinning for nested CenterSlots, drags, and web", () => {
    expect(
      resolveCenterSlotPinnedWidth({
        alreadyPinned: false,
        nativePlatform: true,
        isLeadingResizing: false,
        containerWidth: 480,
      }),
    ).toBe(480);

    // Nested ThemedStack inside an already-pinned screen must not over-pin a narrower sub-pane.
    expect(
      resolveCenterSlotPinnedWidth({
        alreadyPinned: true,
        nativePlatform: true,
        isLeadingResizing: false,
        containerWidth: 480,
      }),
    ).toBeNull();

    // Release to flex: 1 during active leading-sidebar drag, on web, or with non-positive width.
    expect(
      resolveCenterSlotPinnedWidth({
        alreadyPinned: false,
        nativePlatform: true,
        isLeadingResizing: true,
        containerWidth: 480,
      }),
    ).toBeNull();
    expect(
      resolveCenterSlotPinnedWidth({
        alreadyPinned: false,
        nativePlatform: false,
        isLeadingResizing: false,
        containerWidth: 480,
      }),
    ).toBeNull();
    expect(
      resolveCenterSlotPinnedWidth({
        alreadyPinned: false,
        nativePlatform: true,
        isLeadingResizing: false,
        containerWidth: 0,
      }),
    ).toBeNull();
  });
});
