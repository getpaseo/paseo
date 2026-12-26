import React, { act, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { PortalProvider } from "@gorhom/portal";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { afterEach, expect, it, vi } from "vitest";
import { Text } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { page } from "vitest/browser";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import type { WindowLayout } from "./model";
import { WindowLayoutContext } from "./context";
import { WindowLayoutActions, WindowLayoutActionsHost } from "./actions";
import { WindowLayoutDivisionGap, WindowLayoutSurface } from "./surface";
import { lightTheme } from "@/styles/theme";

vi.stubGlobal("React", React);
const layout = { sidebarWidth: 465, gap: 21, contentWidth: 381 };
const geometry: WindowLayout = {
  bounds: { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight },
  verticalBarEdge: "trailing",
  verticalBar: { x: 20, y: 20, width: 44, height: 400 },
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
const leadingBarGeometry: WindowLayout = {
  ...geometry,
  verticalBarEdge: "leading",
  verticalBar: { x: 26, y: 82, width: 44, height: 350 },
};
const trailingBarGeometry: WindowLayout = {
  ...geometry,
  verticalBarEdge: "trailing",
  verticalBar: { x: 396, y: 174, width: 44, height: 470 },
};

it("consumes horizontal safe areas once for both leading and trailing bars and zeroes child horizontal insets", () => {
  function ChildInsetsProbe() {
    const insets = useSafeAreaInsets();
    return <Text testID="child-insets">{JSON.stringify(insets)}</Text>;
  }

  for (const [barGeometry, insets] of [
    [leadingBarGeometry, leadingBarInsets],
    [trailingBarGeometry, trailingBarInsets],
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

it("preserves circular explorer chrome and closes a portaled menu when actions become inactive", async () => {
  async function renderActions(active: boolean) {
    await act(async () =>
      root.render(
        <CoreRegistriesProvider>
          <PortalProvider>
            <WindowLayoutContext.Provider value={geometry}>
              <WindowLayoutActionsHost />
              <WindowLayoutActions active={active}>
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
                <DropdownMenu>
                  <DropdownMenuTrigger accessibilityRole="button" accessibilityLabel="Bar menu">
                    <Text>Menu</Text>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent>
                    <DropdownMenuItem onSelect={noop}>Bar menu item</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </WindowLayoutActions>
            </WindowLayoutContext.Provider>
          </PortalProvider>
        </CoreRegistriesProvider>,
      ),
    );
  }
  await renderActions(true);
  const explorer = container.querySelector('[aria-label="Explorer"]') as HTMLElement;
  expect(getComputedStyle(explorer).borderRadius).toBe(`${lightTheme.borderRadius.full}px`);
  await page.getByRole("button", { name: "Bar menu", exact: true }).click();
  await expect.element(page.getByRole("menuitem", { name: "Bar menu item" })).toBeVisible();
  await renderActions(false);
  await expect.poll(() => document.querySelectorAll('[role="menuitem"]').length).toBe(0);
  expect(
    container.querySelector('[data-testid="workspace-vertical-actions"]')?.getBoundingClientRect()
      .height,
  ).toBe(0);
});
