import { PortalProvider } from "@gorhom/portal";
import Plus from "lucide-react-native/icons/plus";
import React, { act, Fragment, useMemo, type ReactNode } from "react";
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
import { KeyboardRawHeightProvider, type KeyboardRawHeightState } from "@/keyboard/shift";
import { ViewportContext, type ViewportSnapshot } from "@/shell-layout";
import { WindowLayoutContext } from "./context";
import type { WindowLayout } from "./model";
import type { VerticalBarGroupSpec } from "./vertical-bar-model";
import {
  useVerticalBarOverflow,
  VerticalBarSlot,
  VerticalBarSlotHost,
  type VerticalBarSlotProps,
} from "./vertical-bar-slot";

const noop = () => {};
const TOUCH = createNativePointerCapabilitiesSource();
const CLOSED_KB: KeyboardRawHeightState = { target: 0, reserved: 0 };
const OPEN_KB: KeyboardRawHeightState = { target: 305, reserved: 305 };
const TIGHT_KB: KeyboardRawHeightState = { target: 354, reserved: 354 };
const CLOSING_KB: KeyboardRawHeightState = { target: 0, reserved: 305 };

const makeTrigger = (label: string, testID: string): ReactNode => (
  <ToolbarButton label={label} onPress={noop} testID={testID}>
    <Text>{label[0]}</Text>
  </ToolbarButton>
);
const MENU_NAV = makeTrigger("Menu", "bar-menu");

const makeLayout = (
  width: number,
  height: number,
  verticalBarEdge: "none" | "leading" | "trailing",
  verticalBar: WindowLayout["verticalBar"],
): WindowLayout => ({
  bounds: { x: 0, y: 0, width, height },
  verticalBarEdge,
  verticalBar,
  divisions: [],
});
const PORTRAIT = makeLayout(466, 678, "trailing", { x: 396, y: 174, width: 44, height: 470 });
const LANDSCAPE = makeLayout(678, 466, "leading", { x: 26, y: 82, width: 44, height: 350 });
const NO_BAR = makeLayout(669, 951, "none", null);

function BarMoreMenu() {
  const overflow = useVerticalBarOverflow();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger accessibilityRole="button" accessibilityLabel="Vertical bar menu">
        <Text>More</Text>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        {overflow.map((item) => (
          <Fragment key={item.id}>{item.overflowMenuItem}</Fragment>
        ))}
        <DropdownMenuItem onSelect={noop}>Action item</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TestBarHost({
  layout,
  keyboard = CLOSED_KB,
  active,
  navigation,
  bottomGroups,
}: VerticalBarSlotProps & { layout: WindowLayout; keyboard?: KeyboardRawHeightState }) {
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
      <PointerCapabilitiesProvider value={TOUCH}>
        <KeyboardRawHeightProvider value={keyboard}>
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
        </KeyboardRawHeightProvider>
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
    const groups: readonly VerticalBarGroupSpec<ReactNode>[] = [
      {
        id: "actions",
        chrome: "capsule",
        triggers: [
          { id: "search", node: makeTrigger("Search", "bar-search") },
          { id: "settings", node: makeTrigger("Settings", "bar-settings") },
        ],
      },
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
      const slot = byTestId("vertical-bar-slot").getBoundingClientRect();
      expect([Math.round(slot.left), Math.round(slot.top), Math.round(slot.width)]).toEqual([
        left,
        top,
        FLOATING_CONTROL_SIZE,
      ]);
      expect(getComputedStyle(byTestId("vertical-bar-slot")).overflow).toBe("visible");
      expect(Math.round(byTestId("vertical-bar-navigation").getBoundingClientRect().top)).toBe(top);
      const bottomRect = byTestId("vertical-bar-bottom-groups").getBoundingClientRect();
      expect([Math.round(bottomRect.bottom), Math.round(bottomRect.height)]).toEqual([bottom, 88]);
    }
  });

  it("renders nothing without a bar and anchors standalone/capsule groups at bottom without navigation", () => {
    const simpleGroup: readonly VerticalBarGroupSpec<ReactNode>[] = [
      { id: "only", triggers: [{ id: "a", node: <Text>A</Text> }] },
    ];
    act(() => root.render(<TestBarHost layout={NO_BAR} active bottomGroups={simpleGroup} />));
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

  it("shifts bottomGroups, populates More from one fit, preserves fit during dismissal, and closes menus when inactive", async () => {
    const groups: readonly VerticalBarGroupSpec<ReactNode>[] = [
      {
        id: "actions",
        chrome: "capsule",
        triggers: [
          { id: "notice", overflow: "never", node: makeTrigger("Notice", "bar-notice") },
          {
            id: "tabs",
            overflow: "allowed",
            node: makeTrigger("Tabs", "bar-tabs"),
            overflowMenuItem: <DropdownMenuItem onSelect={noop}>Switch Tabs</DropdownMenuItem>,
          },
          {
            id: "explorer",
            overflow: "allowed",
            node: makeTrigger("Explorer", "bar-explorer"),
            overflowMenuItem: <DropdownMenuItem onSelect={noop}>Open Explorer</DropdownMenuItem>,
          },
          { id: "more", overflow: "never", node: <BarMoreMenu /> },
        ],
      },
    ];
    const renderState = (keyboard: KeyboardRawHeightState, active = true) =>
      act(async () =>
        root.render(
          <TestBarHost
            layout={PORTRAIT}
            keyboard={keyboard}
            active={active}
            navigation={MENU_NAV}
            bottomGroups={groups}
          />,
        ),
      );

    await renderState(CLOSED_KB);
    expect(host.querySelector('[data-testid="bar-explorer"]')).not.toBeNull();
    expect(Math.round(byTestId("vertical-bar-bottom-groups").getBoundingClientRect().bottom)).toBe(
      644,
    );

    await renderState(OPEN_KB);
    expect(host.querySelector('[data-testid="bar-explorer"]')).toBeNull();
    expect(host.querySelector('[data-testid="bar-tabs"]')).not.toBeNull();
    expect(Math.round(byTestId("vertical-bar-navigation").getBoundingClientRect().top)).toBe(174);
    expect(Math.round(byTestId("vertical-bar-bottom-groups").getBoundingClientRect().bottom)).toBe(
      373,
    );

    await page.getByRole("button", { name: "Vertical bar menu", exact: true }).click();
    await expect.element(page.getByRole("menuitem", { name: "Open Explorer" })).toBeVisible();

    // Tighter 150pt height drops both Tabs and Explorer into the shared More menu in order.
    await renderState(TIGHT_KB);
    expect(host.querySelector('[data-testid="bar-tabs"]')).toBeNull();
    expect(host.querySelector('[data-testid="bar-explorer"]')).toBeNull();
    await expect.element(page.getByRole("menuitem", { name: "Switch Tabs" })).toBeVisible();
    await expect.element(page.getByRole("menuitem", { name: "Open Explorer" })).toBeVisible();

    await renderState(CLOSING_KB);
    expect(host.querySelector('[data-testid="bar-explorer"]')).toBeNull();

    await renderState(CLOSING_KB, false);
    await expect.poll(() => document.querySelectorAll('[role="menuitem"]').length).toBe(0);
    expect(byTestId("vertical-bar-slot").getBoundingClientRect().height).toBe(0);

    await renderState(CLOSED_KB, true);
    expect(host.querySelector('[data-testid="bar-explorer"]')).not.toBeNull();
  });
});
