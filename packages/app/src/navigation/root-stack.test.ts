import { createElement } from "react";
import { View } from "react-native";
import { describe, expect, it } from "vitest";
import { AppearanceStyleBoundary } from "@/components/appearance-style-boundary";
import { CenterSlot, resolveCenterSlotPinnedWidth } from "@/shell-layout/region-slot";
import {
  COMPACT_SETTINGS_DETAIL_OPTIONS,
  PROTECTED_ROOT_SCREENS,
  ROOT_STACK_SCREEN_OPTIONS,
  UNPROTECTED_ROOT_SCREENS,
  resolveRootStackScreenOptions,
} from "./root-stack";
import { renderThemedStackScreenLayout } from "./themed-stack";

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

describe("ThemedStack leaf CenterSlot pinning", () => {
  it("wraps ordinary leaf screens in CenterSlot > AppearanceStyleBoundary inside Screen", () => {
    const leaf = createElement(View, { testID: "schedules-leaf" });
    const rendered = renderThemedStackScreenLayout({
      routeName: "schedules",
      content: leaf,
      nestedNavigatorScreens: ["h/[serverId]"],
      screenOwnedAppearance: ["settings/[section]"],
    });

    expect(rendered.type).toBe(CenterSlot);
    const inner = (rendered.props as { children: { type: unknown; props: { children: unknown } } })
      .children;
    expect(inner.type).toBe(AppearanceStyleBoundary);
    expect(inner.props.children).toBe(leaf);
  });

  it("wraps screenOwnedAppearance leaves directly in CenterSlot without AppearanceStyleBoundary", () => {
    const workspaceDeck = createElement(View, { testID: "workspace-deck" });
    const rendered = renderThemedStackScreenLayout({
      routeName: "workspace/[workspaceId]/index",
      content: workspaceDeck,
      screenOwnedAppearance: ["workspace/[workspaceId]/index"],
    });

    expect(rendered.type).toBe(CenterSlot);
    expect((rendered.props as { children: unknown }).children).toBe(workspaceDeck);
  });

  it("leaves nestedNavigatorScreens unwrapped so the inner ThemedStack owns leaf CenterSlot", () => {
    const hostNavigator = createElement(View, { testID: "host-stack" });
    const rendered = renderThemedStackScreenLayout({
      routeName: "h/[serverId]",
      content: hostNavigator,
      nestedNavigatorScreens: ["h/[serverId]"],
      screenOwnedAppearance: ["settings/[section]"],
    });

    expect(rendered).toBe(hostNavigator);
  });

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
