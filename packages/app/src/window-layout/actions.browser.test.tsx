import React, { act, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { Portal, PortalProvider } from "@gorhom/portal";
import { AppSurfaceStack } from "@/components/app-surface-stack";
import { useBottomSheetModalInternal } from "@gorhom/bottom-sheet";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@gorhom/bottom-sheet", async () => {
  const { createGorhomSheetPassthrough } =
    await import("@/components/ui/isolated-bottom-sheet-modal/testing/gorhom-passthrough");
  return createGorhomSheetPassthrough(678);
});
import { Dimensions, Pressable, Text } from "react-native";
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
  createNativePointerCapabilitiesSource,
  PointerCapabilitiesProvider,
} from "@/hooks/pointer-capabilities";
import type { WindowLayout } from "./model";
import { WindowLayoutContext } from "./context";
import { VerticalBarSlot, VerticalBarSlotHost } from "./vertical-bar-slot";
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
afterEach(async () => {
  act(() => root.render(null));
  if (window.innerWidth !== 1280 || window.innerHeight !== 800) {
    await page.viewport(1280, 800);
  }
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
const TOUCH_POINTER = createNativePointerCapabilitiesSource();

it("preserves circular explorer chrome and closes a portaled menu when actions become inactive", async () => {
  const bottomGroups = [
    {
      id: "bar-actions",
      chrome: "capsule" as const,
      triggers: [
        {
          id: "explorer",
          overflow: "never" as const,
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
          id: "menu",
          overflow: "never" as const,
          node: (
            <DropdownMenu>
              <DropdownMenuTrigger accessibilityRole="button" accessibilityLabel="Bar menu">
                <Text>Menu</Text>
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem onSelect={noop}>Bar menu item</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ),
        },
      ],
    },
  ];
  async function renderActions(active: boolean) {
    await act(async () =>
      root.render(
        <CoreRegistriesProvider>
          <PointerCapabilitiesProvider value={TOUCH_POINTER}>
            <PortalProvider>
              <WindowLayoutContext.Provider value={geometry}>
                <VerticalBarSlotHost />
                <VerticalBarSlot active={active} bottomGroups={bottomGroups} />
              </WindowLayoutContext.Provider>
            </PortalProvider>
          </PointerCapabilitiesProvider>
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
    container.querySelector('[data-testid="vertical-bar-slot"]')?.getBoundingClientRect().height,
  ).toBe(0);
});

const FULL_COVER_STYLE = {
  position: "absolute" as const,
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  backgroundColor: "rgba(0,0,0,0.45)",
};
const COVERED_BAR_GEOMETRY: WindowLayout = {
  bounds: { x: 0, y: 0, width: 466, height: 678 },
  verticalBarEdge: "trailing",
  verticalBar: { x: 396, y: 174, width: 44, height: 470 },
  divisions: [],
};
const BAR_ACTION_STYLE = { width: 44, height: 44 };
const COVERED_BAR_PRESSES: string[] = [];
const recordBarPress = () => {
  COVERED_BAR_PRESSES.push("bar");
};
const recordSheetPress = () => {
  COVERED_BAR_PRESSES.push("sheet");
};

function SheetCoverProbe({ open, onPress }: { open: boolean; onPress: () => void }) {
  const { hostName } = useBottomSheetModalInternal();
  if (!open) return null;
  return (
    <Portal name="sheet-cover-probe" hostName={hostName}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Open sheet cover"
        onPress={onPress}
        style={FULL_COVER_STYLE}
      />
    </Portal>
  );
}

const getWindowWidth = () => Dimensions.get("window").width;

const COVERED_BAR_GROUPS = [
  {
    id: "covered-actions",
    chrome: "capsule" as const,
    triggers: [
      {
        id: "bar-action",
        overflow: "never" as const,
        node: (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Bar action"
            onPress={recordBarPress}
            style={BAR_ACTION_STYLE}
          >
            <Text>Action</Text>
          </Pressable>
        ),
      },
    ],
  },
];

function CoveredBarChrome() {
  return <VerticalBarSlot active bottomGroups={COVERED_BAR_GROUPS} />;
}

it("routes taps at the vertical bar coordinate to an open compact sheet instead of the covered bar action (#13306)", async () => {
  await page.viewport(466, 678);
  await expect.poll(getWindowWidth).toBe(466);
  COVERED_BAR_PRESSES.length = 0;
  const previousStyle = container.style.cssText;
  container.style.cssText =
    "position:fixed;top:0;left:0;width:466px;height:678px;display:flex;flex-direction:column;";

  try {
    function renderStack(sheetOpen: boolean) {
      return act(async () =>
        root.render(
          <CoreRegistriesProvider>
            <PortalProvider>
              <WindowLayoutContext.Provider value={COVERED_BAR_GEOMETRY}>
                <AppSurfaceStack compact style={FULL_COVER_STYLE}>
                  <CoveredBarChrome />
                  <SheetCoverProbe open={sheetOpen} onPress={recordSheetPress} />
                </AppSurfaceStack>
              </WindowLayoutContext.Provider>
            </PortalProvider>
          </CoreRegistriesProvider>,
        ),
      );
    }

    await renderStack(true);
    await expect.poll(() => container.querySelector('[aria-label="Bar action"]')).not.toBeNull();
    await expect
      .poll(() => container.querySelector('[aria-label="Open sheet cover"]'))
      .not.toBeNull();

    const barAction = container.querySelector('[aria-label="Bar action"]') as HTMLElement;
    const barRect = barAction.getBoundingClientRect();
    const tapX = barRect.left + barRect.width / 2;
    const tapY = barRect.top + barRect.height / 2;
    const sheetCover = container.querySelector('[aria-label="Open sheet cover"]') as HTMLElement;

    expect(document.elementFromPoint(tapX, tapY)).toBe(sheetCover);
    act(() => {
      (document.elementFromPoint(tapX, tapY) as HTMLElement).click();
    });
    expect(COVERED_BAR_PRESSES).toEqual(["sheet"]);

    COVERED_BAR_PRESSES.length = 0;
    await renderStack(false);
    await expect.poll(() => container.querySelector('[aria-label="Open sheet cover"]')).toBeNull();
    expect(document.elementFromPoint(tapX, tapY)).toBe(barAction);
    act(() => {
      (document.elementFromPoint(tapX, tapY) as HTMLElement).click();
    });
    expect(COVERED_BAR_PRESSES).toEqual(["bar"]);
  } finally {
    container.style.cssText = previousStyle;
  }
});
