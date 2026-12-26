import { PortalProvider } from "@gorhom/portal";
import Plus from "lucide-react-native/icons/plus";
import Search from "lucide-react-native/icons/search";
import Settings from "lucide-react-native/icons/settings";
import React, { act, useMemo, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { FloatingButton } from "@/components/ui/floating-action-button";
import { FLOATING_CONTROL_SIZE, FLOATING_GAP } from "@/components/ui/floating-control";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import {
  createNativePointerCapabilitiesSource,
  PointerCapabilitiesProvider,
} from "@/hooks/pointer-capabilities";
import { KeyboardTargetRawHeightProvider } from "@/keyboard/shift";
import { ViewportContext, type ViewportSnapshot } from "@/shell-layout";
import { WindowLayoutContext } from "./context";
import type { WindowLayout } from "./model";
import type { VerticalBarGroupSpec } from "./vertical-bar-model";
import {
  VerticalBarSlot,
  VerticalBarSlotHost,
  type VerticalBarSlotProps,
} from "./vertical-bar-slot";

const noop = () => {};
const TOUCH_SOURCE = createNativePointerCapabilitiesSource();
const MENU_NAV = (
  <ToolbarButton label="Menu" onPress={noop} testID="bar-menu">
    <Text>M</Text>
  </ToolbarButton>
);
const PORTRAIT: WindowLayout = {
  bounds: { x: 0, y: 0, width: 466, height: 678 },
  verticalBarEdge: "trailing",
  verticalBar: { x: 396, y: 174, width: 44, height: 470 },
  divisions: [],
};
const LANDSCAPE: WindowLayout = {
  bounds: { x: 0, y: 0, width: 678, height: 466 },
  verticalBarEdge: "leading",
  verticalBar: { x: 26, y: 82, width: 44, height: 350 },
  divisions: [],
};
const NO_BAR: WindowLayout = {
  bounds: { x: 0, y: 0, width: 669, height: 951 },
  verticalBarEdge: "none",
  verticalBar: null,
  divisions: [],
};

const makeTrigger = (label: string, testID: string): ReactNode => (
  <ToolbarButton label={label} onPress={noop} testID={testID}>
    <Text>{label[0]}</Text>
  </ToolbarButton>
);

function TestBarHost({
  layout,
  rawKeyboardHeight = 0,
  active,
  navigation,
  bottomGroups,
}: VerticalBarSlotProps & {
  layout: WindowLayout;
  rawKeyboardHeight?: number;
}) {
  const snapshot = useMemo<ViewportSnapshot>(
    () => ({
      width: layout.bounds.width,
      height: layout.bounds.height,
      safeArea: {
        top: 26,
        left: layout.verticalBarEdge === "leading" ? 84 : 0,
        right: layout.verticalBarEdge === "trailing" ? 84 : 0,
        bottom: 26,
      },
      topBand: null,
      divisions: layout.divisions,
      verticalBarEdge: layout.verticalBarEdge,
      verticalBar: layout.verticalBar,
      occlusions: [],
      fontScale: 1,
      windowLayout: layout,
    }),
    [layout],
  );
  return (
    <CoreRegistriesProvider>
      <PointerCapabilitiesProvider value={TOUCH_SOURCE}>
        <KeyboardTargetRawHeightProvider value={rawKeyboardHeight}>
          <PortalProvider>
            <ViewportContext.Provider value={snapshot}>
              <WindowLayoutContext.Provider value={layout}>
                <VerticalBarSlotHost />
                <VerticalBarSlot
                  active={active}
                  navigation={navigation}
                  bottomGroups={bottomGroups}
                />
              </WindowLayoutContext.Provider>
            </ViewportContext.Provider>
          </PortalProvider>
        </KeyboardTargetRawHeightProvider>
      </PointerCapabilitiesProvider>
    </CoreRegistriesProvider>
  );
}

let root: Root;
let host: HTMLDivElement;
const byTestId = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;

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

describe("VerticalBarSlot", () => {
  it("centers an unclipped >= 48pt column on trailing and leading edges with nav at top and bottomGroups at bottom", () => {
    const groups: ReactNode[][] = [
      [
        <ToolbarButton key="s" label="Search" onPress={noop} testID="bar-search">
          <Search size={18} />
        </ToolbarButton>,
        <ToolbarButton key="g" label="Settings" onPress={noop} testID="bar-settings">
          <Settings size={18} />
        </ToolbarButton>,
      ],
    ];
    for (const [layout, left, top, bottom] of [
      [PORTRAIT, 394, 174, 644],
      [LANDSCAPE, 24, 82, 432],
    ] as const) {
      act(() =>
        root.render(
          <TestBarHost layout={layout} active navigation={MENU_NAV} bottomGroups={groups} />,
        ),
      );

      const slotRect = byTestId("vertical-bar-slot").getBoundingClientRect();
      expect([
        Math.round(slotRect.left),
        Math.round(slotRect.top),
        Math.round(slotRect.width),
      ]).toEqual([left, top, FLOATING_CONTROL_SIZE]);
      expect(getComputedStyle(byTestId("vertical-bar-slot")).overflow).toBe("visible");
      expect(Math.round(byTestId("vertical-bar-navigation").getBoundingClientRect().top)).toBe(top);

      const bottomRect = byTestId("vertical-bar-bottom-groups").getBoundingClientRect();
      expect([Math.round(bottomRect.bottom), Math.round(bottomRect.height)]).toEqual([bottom, 88]);
    }
  });

  it("renders nothing without a bar and anchors standalone/capsule groups at bottom without navigation", () => {
    const emptyGroups: ReactNode[][] = [[<Text key="a">A</Text>]];
    act(() => root.render(<TestBarHost layout={NO_BAR} active bottomGroups={emptyGroups} />));
    expect(host.querySelector('[data-testid="vertical-bar-slot"]')).toBeNull();

    const groups: readonly VerticalBarGroupSpec<ReactNode>[] = [
      {
        id: "utility",
        chrome: "capsule",
        triggers: [{ id: "search", node: makeTrigger("Search", "solo-search") }],
      },
      {
        id: "launcher",
        chrome: "standalone",
        triggers: [
          {
            id: "plus",
            node: (
              <FloatingButton
                icon={Plus}
                accessibilityLabel="New workspace"
                onPress={noop}
                testID="solo-plus"
              />
            ),
          },
        ],
      },
    ];
    act(() =>
      root.render(<TestBarHost layout={PORTRAIT} active navigation={null} bottomGroups={groups} />),
    );
    expect(host.querySelector('[data-testid="vertical-bar-navigation"]')).toBeNull();
    const bottomRect = byTestId("vertical-bar-bottom-groups").getBoundingClientRect();
    expect([Math.round(bottomRect.bottom), Math.round(bottomRect.height)]).toEqual([
      644,
      FLOATING_CONTROL_SIZE * 2 + FLOATING_GAP,
    ]);
  });

  it("shifts bottomGroups upward by raw keyboard height while pinning navigation and fitting overflow", () => {
    const groups: readonly VerticalBarGroupSpec<ReactNode>[] = [
      {
        id: "actions",
        chrome: "capsule",
        triggers: [
          { id: "notice", overflow: "never", node: makeTrigger("Notice", "bar-notice") },
          { id: "tabs", overflow: "allowed", node: makeTrigger("Tabs", "bar-tabs") },
          { id: "explorer", overflow: "allowed", node: makeTrigger("Explorer", "bar-explorer") },
          { id: "more", overflow: "never", node: makeTrigger("More", "bar-more") },
        ],
      },
    ];
    act(() =>
      root.render(
        <TestBarHost
          layout={PORTRAIT}
          rawKeyboardHeight={0}
          active
          navigation={MENU_NAV}
          bottomGroups={groups}
        />,
      ),
    );
    expect(host.querySelector('[data-testid="bar-explorer"]')).not.toBeNull();
    expect(Math.round(byTestId("vertical-bar-bottom-groups").getBoundingClientRect().bottom)).toBe(
      644,
    );

    act(() =>
      root.render(
        <TestBarHost
          layout={PORTRAIT}
          rawKeyboardHeight={305}
          active
          navigation={MENU_NAV}
          bottomGroups={groups}
        />,
      ),
    );
    expect(host.querySelector('[data-testid="bar-explorer"]')).toBeNull();
    expect(host.querySelector('[data-testid="bar-tabs"]')).not.toBeNull();
    expect(Math.round(byTestId("vertical-bar-navigation").getBoundingClientRect().top)).toBe(174);
    expect(Math.round(byTestId("vertical-bar-bottom-groups").getBoundingClientRect().bottom)).toBe(
      373,
    );
  });

  it("hides the bar and closes portaled menus when active becomes false", async () => {
    const menuGroups: ReactNode[][] = [
      [
        <DropdownMenu key="menu">
          <DropdownMenuTrigger accessibilityRole="button" accessibilityLabel="Vertical bar menu">
            <Text>Menu</Text>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem onSelect={noop}>Action item</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>,
      ],
    ];
    const renderSlot = (active: boolean) =>
      act(async () =>
        root.render(<TestBarHost layout={PORTRAIT} active={active} bottomGroups={menuGroups} />),
      );

    await renderSlot(true);
    await page.getByRole("button", { name: "Vertical bar menu", exact: true }).click();
    await expect.element(page.getByRole("menuitem", { name: "Action item" })).toBeVisible();
    await renderSlot(false);
    await expect.poll(() => document.querySelectorAll('[role="menuitem"]').length).toBe(0);
    expect(byTestId("vertical-bar-slot").getBoundingClientRect().height).toBe(0);
  });
});
