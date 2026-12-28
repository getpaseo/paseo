import Plus from "lucide-react-native/icons/plus";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import {
  createNativePointerCapabilitiesSource,
  PointerCapabilitiesProvider,
  type PointerCapabilities,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";
import { CompactViewportContext } from "@/shell-layout/viewport-context";
import { lightTheme } from "@/styles/theme";
import { FloatingButton } from "./floating-action-button";
import { FLOATING_CAPSULE_PITCH, FLOATING_CONTROL_SIZE, FLOATING_GAP } from "./floating-control";
import { ToolbarButton } from "./pane-content-toolbar";
import { ToolbarCapsule, ToolbarChrome, ToolbarPill, ToolbarPillGroup } from "./toolbar-chrome";

function createControllablePointerSource(initialTouchPrimary: boolean) {
  let touchPrimary = initialTouchPrimary;
  let snapshot: PointerCapabilities = {
    finePointer: !initialTouchPrimary,
    touchScreen: initialTouchPrimary,
  };
  const listeners = new Set<() => void>();
  const source: PointerCapabilitiesSource = {
    getSnapshot: () => snapshot,
    hasTouchPrimaryPointer: () => touchPrimary,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  return {
    source,
    setTouchPrimaryPointer(next: boolean) {
      touchPrimary = next;
      snapshot = { finePointer: !next, touchScreen: next };
      for (const fn of listeners) fn();
    },
  };
}

const NO_KEYS: [] = [];
const noop = () => {};
const TOUCH_SOURCE = createNativePointerCapabilitiesSource();
let root: Root;
let host: HTMLDivElement;

const byTestId = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
const btn = (label: string, testID: string) => (
  <ToolbarButton label={label} onPress={noop} testID={testID}>
    <Text>{label[0]}</Text>
  </ToolbarButton>
);

function renderToolbar(source: PointerCapabilitiesSource, compact: boolean, children: ReactNode) {
  act(() =>
    root.render(
      <CoreRegistriesProvider>
        <PointerCapabilitiesProvider value={source}>
          <CompactViewportContext.Provider value={compact}>
            <ToolbarChrome>{children}</ToolbarChrome>
          </CompactViewportContext.Provider>
        </PointerCapabilitiesProvider>
      </CoreRegistriesProvider>,
    ),
  );
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  UnistylesRuntime.setTheme("light");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  UnistylesRuntime.setTheme("light");
  vi.unstubAllGlobals();
});

describe("ToolbarChrome", () => {
  it("renders 48pt pills, 40pt capsule pitch, and 12pt group gap when touchPrimaryPointer is true", () => {
    renderToolbar(
      TOUCH_SOURCE,
      true,
      <ToolbarPillGroup testID="toolbar-group">
        <ToolbarPill testID="toolbar-single-pill">
          <HeaderToggleButton
            onPress={noop}
            accessibilityRole="button"
            accessibilityLabel="Menu"
            tooltipLabel="Menu"
            tooltipKeys={NO_KEYS}
            tooltipSide="bottom"
            testID="menu-trigger"
          >
            <Text>M</Text>
          </HeaderToggleButton>
        </ToolbarPill>
        <ToolbarCapsule testID="toolbar-capsule">
          {btn("Search", "search-trigger")}
          {btn("Settings", "settings-trigger")}
        </ToolbarCapsule>
        <FloatingButton
          icon={Plus}
          accessibilityLabel="New workspace"
          onPress={noop}
          testID="floating-plus"
        />
      </ToolbarPillGroup>,
    );

    expect(getComputedStyle(byTestId("toolbar-group")).gap).toBe(`${FLOATING_GAP}px`);
    const single = byTestId("toolbar-single-pill").getBoundingClientRect();
    expect([Math.round(single.width), Math.round(single.height)]).toEqual([48, 48]);
    expect(getComputedStyle(byTestId("toolbar-single-pill")).borderTopWidth).toBe("1px");

    const capsule = byTestId("toolbar-capsule").getBoundingClientRect();
    expect([Math.round(capsule.width), Math.round(capsule.height)]).toEqual([88, 48]);
    const search = byTestId("search-trigger").getBoundingClientRect();
    const settings = byTestId("settings-trigger").getBoundingClientRect();
    expect(Math.round(byTestId("menu-trigger").getBoundingClientRect().width)).toBe(40);
    expect(Math.round(search.width)).toBe(FLOATING_CAPSULE_PITCH);
    expect(getComputedStyle(byTestId("search-trigger")).borderRadius).toBe(
      `${lightTheme.borderRadius.full}px`,
    );
    expect(Math.round(settings.left + settings.width / 2 - (search.left + search.width / 2))).toBe(
      FLOATING_CAPSULE_PITCH,
    );

    const plus = byTestId("floating-plus").getBoundingClientRect();
    expect(Math.round(plus.left + plus.width / 2 - capsule.right)).toBe(
      FLOATING_GAP + FLOATING_CONTROL_SIZE / 2,
    );
  });

  it("keeps bare icons on pointer-primary desktop even inside a narrow (< 600pt) compact viewport", () => {
    const { source } = createControllablePointerSource(false);
    renderToolbar(
      source,
      true,
      <ToolbarPillGroup testID="desktop-group">
        <ToolbarPill testID="desktop-pill">{btn("Menu", "desktop-menu")}</ToolbarPill>
        <ToolbarCapsule testID="desktop-capsule">{btn("Search", "desktop-search")}</ToolbarCapsule>
      </ToolbarPillGroup>,
    );

    expect(getComputedStyle(byTestId("desktop-pill")).borderTopWidth).toBe("0px");
    expect(getComputedStyle(byTestId("desktop-capsule")).borderTopWidth).toBe("0px");
    expect(Math.round(byTestId("desktop-capsule").getBoundingClientRect().height)).not.toBe(48);
    expect(getComputedStyle(byTestId("desktop-search")).borderRadius).not.toBe(
      `${lightTheme.borderRadius.full}px`,
    );
  });

  it("reacts live to pointer switches, omits empty capsules, and supports vertical orientation", () => {
    const pointer = createControllablePointerSource(false);
    renderToolbar(
      pointer.source,
      false,
      <>
        <ToolbarCapsule orientation="vertical" testID="live-capsule">
          {btn("Search", "v-search")}
          {btn("Settings", "v-settings")}
        </ToolbarCapsule>
        <ToolbarCapsule testID="empty-capsule">
          {false}
          {null}
        </ToolbarCapsule>
        <ToolbarCapsule testID="empty-nested-capsule">{[null, [false, undefined]]}</ToolbarCapsule>
      </>,
    );

    expect(host.querySelector('[data-testid="empty-capsule"]')).toBeNull();
    expect(host.querySelector('[data-testid="empty-nested-capsule"]')).toBeNull();
    expect(getComputedStyle(byTestId("live-capsule")).borderTopWidth).toBe("0px");
    act(() => pointer.setTouchPrimaryPointer(true));

    const rect = byTestId("live-capsule").getBoundingClientRect();
    expect(getComputedStyle(byTestId("live-capsule")).borderTopWidth).toBe("1px");
    expect([Math.round(rect.width), Math.round(rect.height)]).toEqual([48, 88]);
    const first = byTestId("v-search").getBoundingClientRect();
    const second = byTestId("v-settings").getBoundingClientRect();
    expect(Math.round(second.top + second.height / 2 - (first.top + first.height / 2))).toBe(
      FLOATING_CAPSULE_PITCH,
    );
  });
});
