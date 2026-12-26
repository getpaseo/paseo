import React, { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { PortalProvider } from "@gorhom/portal";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { Dimensions, Text } from "react-native";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { CompactHeader } from "@/components/headers/compact-header";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import { FLOATING_CONTROL_SIZE } from "@/components/ui/floating-control";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import {
  PointerCapabilitiesProvider,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";
import { i18n } from "@/i18n/i18next";
import { VerticalBarSlotHost, type VerticalBarGroup, type WindowLayout } from "@/window-layout";
import { WindowLayoutContext } from "@/window-layout/context";

void i18n;
vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const noop = () => {};
const NO_KEYS: [] = [];

function createPointerSource(touchPrimaryPointer: boolean): PointerCapabilitiesSource {
  const snapshot = touchPrimaryPointer
    ? { finePointer: false, touchScreen: true }
    : { finePointer: true, touchScreen: false };
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    hasTouchPrimaryPointer: () => touchPrimaryPointer,
  };
}

const TOUCH_SOURCE = createPointerSource(true);
const POINTER_SOURCE = createPointerSource(false);

const IPHONE_INSETS = { top: 59, right: 0, bottom: 34, left: 0 };
const FOLDED_PORTRAIT_INSETS = { top: 26, right: 0, bottom: 26, left: 0 };
const FOLDED_PORTRAIT_LAYOUT: WindowLayout = {
  bounds: { x: 0, y: 0, width: 466, height: 678 },
  verticalBarEdge: "trailing",
  verticalBar: { x: 396, y: 174, width: 44, height: 470 },
  topBar: { x: 2.33, y: 26, width: 379.67, height: 44 },
  divisions: [],
};

const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);

afterEach(async () => {
  await act(async () => root.render(null));
});

function renderTree(
  node: ReactNode,
  source: PointerCapabilitiesSource,
  layout: WindowLayout | null = null,
) {
  return act(async () =>
    root.render(
      <CoreRegistriesProvider>
        <PortalProvider>
          <PointerCapabilitiesProvider value={source}>
            <SafeAreaInsetsContext.Provider value={layout ? FOLDED_PORTRAIT_INSETS : IPHONE_INSETS}>
              <WindowLayoutContext.Provider value={layout}>
                {node}
                <VerticalBarSlotHost />
              </WindowLayoutContext.Provider>
            </SafeAreaInsetsContext.Provider>
          </PointerCapabilitiesProvider>
        </PortalProvider>
      </CoreRegistriesProvider>,
    ),
  );
}

const sampleGroups: readonly VerticalBarGroup[] = [
  {
    id: "workspace-actions",
    chrome: "capsule",
    triggers: [
      {
        id: "tabs",
        node: (
          <HeaderToggleButton
            onPress={noop}
            tooltipLabel="Tabs"
            tooltipKeys={NO_KEYS}
            tooltipSide="bottom"
            testID="action-tabs"
          >
            <Text>1</Text>
          </HeaderToggleButton>
        ),
      },
      {
        id: "explorer",
        node: (
          <HeaderToggleButton
            onPress={noop}
            tooltipLabel="Explorer"
            tooltipKeys={NO_KEYS}
            tooltipSide="bottom"
            testID="action-explorer"
          >
            <Text>E</Text>
          </HeaderToggleButton>
        ),
      },
      {
        id: "more",
        node: (
          <HeaderToggleButton
            onPress={noop}
            tooltipLabel="More"
            tooltipKeys={NO_KEYS}
            tooltipSide="bottom"
            testID="action-more"
          >
            <Text>...</Text>
          </HeaderToggleButton>
        ),
      },
    ],
  },
];

async function setViewport(width: number, height: number) {
  await page.viewport(width, height);
  await expect.poll(() => Dimensions.get("window")).toMatchObject({ width, height });
}

it("renders 48pt pills and capsules on touch-primary phones while preserving top safe-area position", async () => {
  await setViewport(390, 844);
  await renderTree(
    <CompactHeader navigation="menu" title="Workspace" barGroups={sampleGroups} testID="header" />,
    TOUCH_SOURCE,
  );

  const header = container.querySelector('[data-testid="header"]') as HTMLElement;
  expect(getComputedStyle(header).paddingTop).toBe("67px"); // 59 safeArea.top + 8 HEADER_TOP_PADDING_MOBILE

  const capsule = container.querySelector(
    '[data-testid="compact-header-group-workspace-actions"]',
  ) as HTMLElement;
  expect(capsule.getBoundingClientRect().height).toBe(FLOATING_CONTROL_SIZE);
  expect(capsule.getBoundingClientRect().width).toBe(128); // 3 * 40 + 6 + 2
  expect(getComputedStyle(capsule).borderRadius).toBe("9999px");
});

it("keeps bare icons with zero pill chrome on narrow desktop windows (< 600pt)", async () => {
  await setViewport(390, 844);
  await renderTree(
    <CompactHeader navigation="menu" title="Workspace" barGroups={sampleGroups} testID="header" />,
    POINTER_SOURCE,
  );

  const capsule = container.querySelector(
    '[data-testid="compact-header-group-workspace-actions"]',
  ) as HTMLElement;
  expect(getComputedStyle(capsule).borderRadius).toBe("0px");
  expect(capsule.getBoundingClientRect().height).toBeLessThan(FLOATING_CONTROL_SIZE);
});

it("moves CompactHeader navigation to the top of VerticalBarSlot and barGroups to its bottom on folded Duo", async () => {
  await setViewport(466, 678);
  await renderTree(
    <CompactHeader navigation="back" title="Settings" barGroups={sampleGroups} testID="header" />,
    TOUCH_SOURCE,
    FOLDED_PORTRAIT_LAYOUT,
  );

  const header = container.querySelector('[data-testid="header"]') as HTMLElement;
  // Duo top bar guide uses insets.top (26) directly with no +8 mobile offset.
  expect(getComputedStyle(header).paddingTop).toBe("26px");
  expect(header.querySelector('[data-testid="header-back-button"]')).toBeNull();

  const barNav = container.querySelector('[data-testid="vertical-bar-navigation"]') as HTMLElement;
  expect(barNav.querySelector('[data-testid="header-back-button"]')).not.toBeNull();

  const barGroup = container.querySelector(
    '[data-testid="vertical-bar-group-workspace-actions"]',
  ) as HTMLElement;
  expect(barGroup.getBoundingClientRect().width).toBe(FLOATING_CONTROL_SIZE);
  expect(barGroup.getBoundingClientRect().height).toBe(128);
});
