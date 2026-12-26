import React, { act, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { PortalProvider } from "@gorhom/portal";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { afterEach, expect, it, vi } from "vitest";
import { Dimensions, Text } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { page } from "vitest/browser";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import {
  PointerCapabilitiesProvider,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";
import { KeyboardTargetRawHeightContext } from "@/keyboard/shift";
import type { WindowLayout } from "./model";
import { WindowLayoutContext } from "./context";
import {
  useVerticalBarOverflowItems,
  VerticalBarSlot,
  VerticalBarSlotHost,
  type VerticalBarGroup,
} from "./vertical-bar-slot";
import { WindowLayoutDivisionGap, WindowLayoutSurface } from "./surface";
import { lightTheme } from "@/styles/theme";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

async function setViewport(width: number, height: number) {
  await page.viewport(width, height);
  await expect.poll(() => Dimensions.get("window")).toMatchObject({ width, height });
}
const layout = { sidebarWidth: 465, gap: 21, contentWidth: 381 };
const TOUCH_SNAPSHOT = { finePointer: false, touchScreen: true };
const touchPointerSource: PointerCapabilitiesSource = {
  getSnapshot: () => TOUCH_SNAPSHOT,
  subscribe: () => () => {},
  hasTouchPrimaryPointer: () => true,
};
const foldedPortraitGeometry: WindowLayout = {
  bounds: { x: 0, y: 0, width: 466, height: 678 },
  verticalBarEdge: "trailing",
  verticalBar: { x: 396, y: 174, width: 44, height: 470 },
  divisions: [],
};
const foldedLandscapeGeometry: WindowLayout = {
  bounds: { x: 0, y: 0, width: 678, height: 466 },
  verticalBarEdge: "leading",
  verticalBar: { x: 26, y: 82, width: 44, height: 350 },
  divisions: [],
};
const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);
afterEach(() => {
  act(() => root.render(null));
});

const statusBarInsets = { top: 24, left: 0, right: 0, bottom: 20 };
const statusBarSurfaceStyle = { height: 200 };
it("clears the status bar in wide layouts without applying the top inset twice", () => {
  function Header() {
    const insets = useSafeAreaInsets();
    const style = useMemo(() => ({ paddingTop: insets.top }), [insets.top]);
    return (
      <button type="button" style={style}>
        Tabs
      </button>
    );
  }
  for (const compact of [false, true]) {
    act(() =>
      root.render(
        <SafeAreaInsetsContext.Provider value={statusBarInsets}>
          <WindowLayoutSurface compact={compact} style={statusBarSurfaceStyle}>
            <Header />
          </WindowLayoutSurface>
        </SafeAreaInsetsContext.Provider>,
      ),
    );
    const surface = container.firstElementChild as HTMLElement;
    const button = container.querySelector("button")!;
    expect(getComputedStyle(surface).paddingTop).toBe(compact ? "0px" : "24px");
    expect(getComputedStyle(button).paddingTop).toBe(compact ? "24px" : "0px");
    if (!compact) {
      expect(button.getBoundingClientRect().top - surface.getBoundingClientRect().top).toBe(24);
      const rect = button.getBoundingClientRect();
      expect(document.elementFromPoint(rect.left + rect.width / 2, rect.top + 1)).toBe(button);
    }
  }
});

it("paints the reserved division with the sidebar surface", () => {
  act(() =>
    root.render(<WindowLayoutDivisionGap layout={layout} sidebarVisible compact={false} />),
  );
  const gap = container.firstElementChild as HTMLElement;
  const expected = document.createElement("div");
  expected.style.backgroundColor = lightTheme.colors.surfaceSidebar;
  expect(getComputedStyle(gap).backgroundColor).toBe(expected.style.backgroundColor);
  expect(getComputedStyle(gap).borderRightWidth).toBe("1px");
  expect(gap.getBoundingClientRect().width).toBe(21);
});

const leadingBarInsets = { top: 26, left: 84, right: 0, bottom: 26 };
const trailingBarInsets = { top: 26, left: 0, right: 84, bottom: 26 };

it("consumes horizontal safe areas once for both leading and trailing bars and zeroes child horizontal insets", () => {
  function ChildInsetsProbe() {
    const insets = useSafeAreaInsets();
    return <Text testID="child-insets">{JSON.stringify(insets)}</Text>;
  }

  for (const [barGeometry, insets] of [
    [foldedLandscapeGeometry, leadingBarInsets],
    [foldedPortraitGeometry, trailingBarInsets],
  ] as const) {
    act(() =>
      root.render(
        <SafeAreaInsetsContext.Provider value={insets}>
          <WindowLayoutContext.Provider value={barGeometry}>
            <WindowLayoutSurface compact style={statusBarSurfaceStyle}>
              <ChildInsetsProbe />
            </WindowLayoutSurface>
          </WindowLayoutContext.Provider>
        </SafeAreaInsetsContext.Provider>,
      ),
    );
    const surface = container.firstElementChild as HTMLElement;
    const computed = getComputedStyle(surface);
    expect(computed.paddingLeft).toBe(`${insets.left}px`);
    expect(computed.paddingRight).toBe(`${insets.right}px`);
    const childInsets = JSON.parse(
      container.querySelector('[data-testid="child-insets"]')?.textContent ?? "null",
    );
    expect(childInsets).toEqual({ top: 26, left: 0, right: 0, bottom: 26 });
  }
});

const explorerState = { expanded: false };
const noKeys: [] = [];
const noop = () => {};

function BarMoreMenu() {
  const overflowItems = useVerticalBarOverflowItems();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger accessibilityRole="button" accessibilityLabel="Bar menu">
        <Text>Menu</Text>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        {overflowItems}
        <DropdownMenuItem onSelect={noop}>Bar menu item</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const sampleBottomGroups: readonly VerticalBarGroup[] = [
  {
    id: "actions",
    chrome: "capsule",
    triggers: [
      {
        id: "tabs",
        overflow: "allowed",
        node: (
          <HeaderToggleButton
            onPress={noop}
            accessibilityRole="button"
            accessibilityLabel="Tabs"
            tooltipLabel="Tabs"
            tooltipSide="left"
            tooltipKeys={noKeys}
          >
            <Text>1</Text>
          </HeaderToggleButton>
        ),
      },
      {
        id: "explorer",
        overflow: "allowed",
        overflowMenuItem: (
          <DropdownMenuItem key="overflow-explorer" onSelect={noop}>
            Overflow Explorer
          </DropdownMenuItem>
        ),
        node: (
          <HeaderToggleButton
            onPress={noop}
            accessibilityRole="button"
            accessibilityLabel="Explorer"
            tooltipLabel="Explorer"
            tooltipSide="left"
            tooltipKeys={noKeys}
            accessibilityState={explorerState}
          >
            <Text>Explorer</Text>
          </HeaderToggleButton>
        ),
      },
      {
        id: "more",
        overflow: "never",
        node: <BarMoreMenu />,
      },
    ],
  },
];

const sampleNavigation = (
  <HeaderToggleButton
    onPress={noop}
    accessibilityRole="button"
    accessibilityLabel="Open menu"
    tooltipLabel="Open menu"
    tooltipSide="left"
    tooltipKeys={noKeys}
  >
    <Text>M</Text>
  </HeaderToggleButton>
);

it("centers a 48pt unclipped column on both leading and trailing bars, lifts with raw keyboard height, overflows tight bars, and hides when inactive", async () => {
  async function renderSlot(options: {
    active: boolean;
    geometry?: WindowLayout;
    rawKeyboardHeight?: number;
  }) {
    const barGeometry = options.geometry ?? foldedPortraitGeometry;
    await act(async () =>
      root.render(
        <CoreRegistriesProvider>
          <PortalProvider>
            <PointerCapabilitiesProvider value={touchPointerSource}>
              <KeyboardTargetRawHeightContext.Provider value={options.rawKeyboardHeight ?? 0}>
                <WindowLayoutContext.Provider value={barGeometry}>
                  <VerticalBarSlotHost />
                  <VerticalBarSlot
                    active={options.active}
                    navigation={sampleNavigation}
                    bottomGroups={sampleBottomGroups}
                  />
                </WindowLayoutContext.Provider>
              </KeyboardTargetRawHeightContext.Provider>
            </PointerCapabilitiesProvider>
          </PortalProvider>
        </CoreRegistriesProvider>,
      ),
    );
  }

  // 1. Folded portrait (trailing edge): centered 48pt column at left = 394 (396 - 2), top = 174.
  await setViewport(466, 678);
  await renderSlot({ active: true, geometry: foldedPortraitGeometry });
  const slot = container.querySelector('[data-testid="vertical-bar-slot"]') as HTMLElement;
  expect(slot.getBoundingClientRect().left).toBe(394);
  expect(slot.getBoundingClientRect().top).toBe(174);
  expect(slot.getBoundingClientRect().width).toBe(48);

  const explorer = container.querySelector('[aria-label="Explorer"]') as HTMLElement;
  expect(getComputedStyle(explorer).borderRadius).toBe(`${lightTheme.borderRadius.full}px`);

  // 2. Folded portrait with keyboard open (rawKeyboardHeight = 305 -> keyboardTop 373):
  //    all 3 actions still fit (188 <= 199) and bottom capsule lifts cleanly to y = 234..362!
  await renderSlot({ active: true, geometry: foldedPortraitGeometry, rawKeyboardHeight: 305 });
  const liftedBottom = container.querySelector(
    '[data-testid="vertical-bar-bottom"]',
  ) as HTMLElement;
  expect(Math.round(liftedBottom.getBoundingClientRect().bottom)).toBe(362);
  expect(container.querySelector('[aria-label="Explorer"]')).not.toBeNull();

  // 3. Folded landscape (leading edge): centered 48pt column at left = 24 (26 - 2), top = 82.
  //    With rawKeyboardHeight = 230 (available 154pt), Explorer overflows into the More menu.
  await setViewport(678, 466);
  await renderSlot({ active: true, geometry: foldedLandscapeGeometry, rawKeyboardHeight: 230 });
  const leadingSlot = container.querySelector('[data-testid="vertical-bar-slot"]') as HTMLElement;
  expect(leadingSlot.getBoundingClientRect().left).toBe(24);
  expect(leadingSlot.getBoundingClientRect().top).toBe(82);
  expect(leadingSlot.getBoundingClientRect().width).toBe(48);
  expect(container.querySelector('[aria-label="Explorer"]')).toBeNull();

  await page.getByRole("button", { name: "Bar menu", exact: true }).click();
  await expect.element(page.getByRole("menuitem", { name: "Overflow Explorer" })).toBeVisible();
  await expect.element(page.getByRole("menuitem", { name: "Bar menu item" })).toBeVisible();

  // 4. Becoming inactive closes portaled menus and hides the bar.
  await renderSlot({ active: false, geometry: foldedLandscapeGeometry, rawKeyboardHeight: 230 });
  await expect.poll(() => document.querySelectorAll('[role="menuitem"]').length).toBe(0);
  expect(
    container.querySelector('[data-testid="vertical-bar-slot"]')?.getBoundingClientRect().height,
  ).toBe(0);
});
