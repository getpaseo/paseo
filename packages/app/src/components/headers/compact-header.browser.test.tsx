import { PortalProvider } from "@gorhom/portal";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackHeader } from "@/components/headers/back-header";
import { CompactHeader } from "@/components/headers/compact-header";
import { MenuHeader } from "@/components/headers/menu-header";
import { FLOATING_CONTROL_SIZE } from "@/components/ui/floating-control";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import {
  createNativePointerCapabilitiesSource,
  PointerCapabilitiesProvider,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";
import { i18n } from "@/i18n/i18next";
import { CompactViewportContext, ViewportContext, type ViewportSnapshot } from "@/shell-layout";
import { usePanelStore } from "@/stores/panel-store";
import { VerticalBarSlotHost, type VerticalBarGroupSpec, type WindowLayout } from "@/window-layout";
import { WindowLayoutContext } from "@/window-layout/context";

void i18n;

const noop = () => {};
const TOUCH = createNativePointerCapabilitiesSource();
const POINTER_SNAP = { finePointer: true, touchScreen: false } as const;
const POINTER: PointerCapabilitiesSource = {
  getSnapshot: () => POINTER_SNAP,
  hasTouchPrimaryPointer: () => false,
  subscribe: () => noop,
};
const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const DUO_INSETS = { top: 26, right: 0, bottom: 26, left: 0 };
const IPHONE_INSETS = { top: 59, right: 0, bottom: 34, left: 0 };

const IPHONE: WindowLayout = {
  bounds: { x: 0, y: 0, width: 390, height: 844 },
  verticalBarEdge: "none",
  verticalBar: null,
  divisions: [],
};
const FOLDED_PORTRAIT: WindowLayout = {
  bounds: { x: 0, y: 0, width: 466, height: 678 },
  verticalBarEdge: "trailing",
  verticalBar: { x: 396, y: 174, width: 44, height: 470 },
  divisions: [],
};
const FOLDED_LANDSCAPE: WindowLayout = {
  bounds: { x: 0, y: 0, width: 678, height: 466 },
  verticalBarEdge: "leading",
  verticalBar: { x: 26, y: 82, width: 44, height: 350 },
  divisions: [],
};
const BAR_GROUPS: readonly VerticalBarGroupSpec<ReactNode>[] = [
  {
    id: "screen-actions",
    chrome: "capsule",
    triggers: [
      {
        id: "more",
        overflow: "never",
        node: (
          <ToolbarButton label="More" onPress={noop} testID="header-more-trigger">
            <Text>M</Text>
          </ToolbarButton>
        ),
      },
    ],
  },
];
const LABELLED_ACTION = <Text testID="labelled-action">Import session</Text>;

let root: Root;
let host: HTMLDivElement;
const initialPanel = usePanelStore.getState();

function makeSnapshot(layout: WindowLayout, safeArea: typeof ZERO_INSETS): ViewportSnapshot {
  return {
    width: layout.bounds.width,
    height: layout.bounds.height,
    safeArea,
    topBand: null,
    divisions: [],
    verticalBarEdge: layout.verticalBarEdge,
    verticalBar: layout.verticalBar,
    occlusions: [],
    fontScale: 1,
    windowLayout: layout,
  };
}

function ViewportShell({
  layout,
  safeArea,
  compact,
  children,
}: {
  layout: WindowLayout;
  safeArea: typeof ZERO_INSETS;
  compact: boolean;
  children: ReactNode;
}) {
  const snapshot = makeSnapshot(layout, safeArea);
  return (
    <SafeAreaInsetsContext.Provider value={safeArea}>
      <ViewportContext.Provider value={snapshot}>
        <CompactViewportContext.Provider value={compact}>
          <WindowLayoutContext.Provider value={layout}>
            <VerticalBarSlotHost />
            {children}
          </WindowLayoutContext.Provider>
        </CompactViewportContext.Provider>
      </ViewportContext.Provider>
    </SafeAreaInsetsContext.Provider>
  );
}

function renderChrome(
  layout: WindowLayout,
  safeArea: typeof ZERO_INSETS,
  children: ReactNode,
  pointer: PointerCapabilitiesSource = TOUCH,
  compact = true,
) {
  act(() =>
    root.render(
      <CoreRegistriesProvider>
        <PointerCapabilitiesProvider value={pointer}>
          <PortalProvider>
            <ViewportShell layout={layout} safeArea={safeArea} compact={compact}>
              {children}
            </ViewportShell>
          </PortalProvider>
        </PointerCapabilitiesProvider>
      </CoreRegistriesProvider>,
    ),
  );
}

const byId = (id: string, parent: ParentNode = host) =>
  parent.querySelector<HTMLElement>(`[data-testid="${id}"]`);

function expectChromeMode(testID: string, mode: "pill" | "bare", parent: ParentNode = host) {
  const el = byId(testID, parent)!;
  expect(el).not.toBeNull();
  const h = Math.round(el.getBoundingClientRect().height);
  expect(getComputedStyle(el).borderTopWidth).toBe(mode === "pill" ? "1px" : "0px");
  if (mode === "pill") expect(h).toBe(FLOATING_CONTROL_SIZE);
  else expect(h).not.toBe(FLOATING_CONTROL_SIZE);
  return el;
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  UnistylesRuntime.setTheme("light");
  usePanelStore.setState(initialPanel, true);
  usePanelStore.getState().showMobileAgent();
  host = document.createElement("div");
  host.style.cssText = "position:fixed;top:0;left:0;width:466px;height:678px;";
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  usePanelStore.setState(initialPanel, true);
  UnistylesRuntime.setTheme("light");
  vi.unstubAllGlobals();
});

describe("CompactHeader, BackHeader, and MenuHeader toolbar chrome and vertical bar placement", () => {
  it("renders 48pt pills in the top row on regular touch phones without altering top safe area", () => {
    renderChrome(
      IPHONE,
      IPHONE_INSETS,
      <MenuHeader title="Plugins" testID="plugins-header" barGroups={BAR_GROUPS} />,
    );
    expect(byId("vertical-bar-slot")).toBeNull();
    expect(getComputedStyle(byId("plugins-header")!).paddingTop).toBe(`${59 + 8}px`);
    expectChromeMode("compact-header-navigation", "pill");
    expectChromeMode("compact-header-bar-group-screen-actions", "pill");
  });

  it("mounts nav top and triggers bottom in trailing bar on folded portrait Duo while keeping title and labelled controls in the top row", () => {
    renderChrome(
      FOLDED_PORTRAIT,
      DUO_INSETS,
      <CompactHeader
        navigation="back"
        title="Settings"
        titleTestID="settings-title"
        testID="settings-header"
        actions={LABELLED_ACTION}
        barGroups={BAR_GROUPS}
      />,
    );
    const header = byId("settings-header")!;
    expect(getComputedStyle(header).paddingTop).toBe("26px");
    expect(Math.round(header.getBoundingClientRect().height)).toBe(70);
    expect(header.querySelector('[data-testid="header-back-button"]')).toBeNull();
    expect(header.querySelector('[data-testid="header-more-trigger"]')).toBeNull();
    expect(header.querySelector('[data-testid="labelled-action"]')).not.toBeNull();
    expect(Math.round(byId("settings-title")!.getBoundingClientRect().left)).toBe(16);

    const slotRect = byId("vertical-bar-slot")!.getBoundingClientRect();
    expect([Math.round(slotRect.left), Math.round(slotRect.top)]).toEqual([394, 174]);
    expect(byId("header-back-button", byId("vertical-bar-navigation")!)).not.toBeNull();
    expect(byId("header-more-trigger", byId("vertical-bar-bottom-groups")!)).not.toBeNull();
  });

  it("mounts navigation and triggers into the leading vertical bar on folded landscape Duo", () => {
    host.style.cssText = "position:fixed;top:0;left:0;width:678px;height:466px;";
    renderChrome(
      FOLDED_LANDSCAPE,
      DUO_INSETS,
      <BackHeader title="Schedules" barGroups={BAR_GROUPS} />,
    );
    const slotRect = byId("vertical-bar-slot")!.getBoundingClientRect();
    expect([Math.round(slotRect.left), Math.round(slotRect.top)]).toEqual([24, 82]);
    expect(byId("header-back-button", byId("vertical-bar-navigation")!)).not.toBeNull();
    expect(byId("header-more-trigger", byId("vertical-bar-bottom-groups")!)).not.toBeNull();
  });

  it("keeps bare icons with zero pills on narrow desktop windows (< 600pt) and renders barGroups on wide headers too", () => {
    renderChrome(
      IPHONE,
      ZERO_INSETS,
      <MenuHeader title="Plugins" testID="desktop-narrow-header" barGroups={BAR_GROUPS} />,
      POINTER,
    );
    expectChromeMode("compact-header-navigation", "bare");
    expectChromeMode("compact-header-bar-group-screen-actions", "bare");

    renderChrome(
      IPHONE,
      ZERO_INSETS,
      <MenuHeader title="Plugins" testID="desktop-wide-header" barGroups={BAR_GROUPS} />,
      POINTER,
      false,
    );
    expect(byId("header-more-trigger")).not.toBeNull();
  });
});
