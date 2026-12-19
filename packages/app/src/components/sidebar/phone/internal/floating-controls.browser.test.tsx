import AsyncStorage from "@react-native-async-storage/async-storage";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, waitFor } from "@testing-library/react";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { floatingBarClearance, floatingBarTop } from "@/components/ui/floating-bar";
import {
  FLOATING_CAPSULE_BUTTON_HIT_SLOP,
  FLOATING_CAPSULE_END_INSET,
  FLOATING_CAPSULE_PITCH,
  FLOATING_CHROME_BORDER_WIDTH,
  FLOATING_CONTROL_CONTENT_SIZE,
  FLOATING_CONTROL_SIZE,
} from "@/components/ui/floating-control";
import { iconButtonChromeHitSlop } from "@/components/ui/icon-button-chrome";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { APP_SETTINGS_KEY, DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings";
import { i18n } from "@/i18n/i18next";
import { type PluginSidebarNavItem, type SidebarPlace } from "@/sidebar-nav";
import { UsageSidebarRoot } from "@/usage";
import { PhoneFloatingControls } from "./floating-controls";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

afterEach(async () => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  await AsyncStorage.clear();
});

const NOOP = () => {};
const NOOP_ACTIONS = {
  closeSidebar: NOOP,
  onAddProject: NOOP,
  onSettings: NOOP,
  onAddHost: NOOP,
  onManageHosts: NOOP,
  onOpenHostSettings: NOOP,
};
const EMPTY_MORE_PLACE: SidebarPlace<PluginSidebarNavItem<"footer">> = {
  id: "more",
  title: "More",
  info: undefined,
  entries: [],
};

function mountControls(props?: { bottomSafeArea?: number; scrimOverhang?: number }) {
  const container = document.createElement("div");
  container.style.cssText = "position:relative;width:390px;height:200px";
  document.body.appendChild(container);
  const queryClient = new QueryClient();
  const root = createRoot(container);
  act(() =>
    root.render(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <CoreRegistriesProvider>
            <PortalProvider>
              <UsageSidebarRoot>
                <PhoneFloatingControls
                  more={EMPTY_MORE_PLACE}
                  actions={NOOP_ACTIONS}
                  bottomSafeArea={props?.bottomSafeArea ?? 0}
                  scrimOverhang={props?.scrimOverhang}
                />
              </UsageSidebarRoot>
            </PortalProvider>
          </CoreRegistriesProvider>
        </QueryClientProvider>
      </I18nextProvider>,
    ),
  );
  mounted.push({ root, container });
  return container;
}

function queryButton(container: HTMLElement, testID: string): HTMLElement {
  const found = container.querySelector(`[data-testid="${testID}"]`);
  if (!(found instanceof HTMLElement)) {
    throw new Error(`Expected button ${testID} to render`);
  }
  return found;
}

describe("PhoneFloatingControls capsule buttons", () => {
  it("renders Search, Settings, and More as 40×40 circles with uniform 3px concentric inset", () => {
    const container = mountControls();
    const search = queryButton(container, "sidebar-search");
    const settings = queryButton(container, "sidebar-settings");
    const more = queryButton(container, "sidebar-more");
    const capsule = search.parentElement;
    if (!(capsule instanceof HTMLElement)) {
      throw new Error("Expected capsule wrapper element");
    }

    expect(settings.parentElement).toBe(capsule);
    expect(more.parentElement).toBe(capsule);

    const capsuleRect = capsule.getBoundingClientRect();
    const capsuleStyle = getComputedStyle(capsule);
    const borderTop = parseFloat(capsuleStyle.borderTopWidth);
    const borderBottom = parseFloat(capsuleStyle.borderBottomWidth);
    const borderLeft = parseFloat(capsuleStyle.borderLeftWidth);
    const borderRight = parseFloat(capsuleStyle.borderRightWidth);

    expect(borderTop).toBe(FLOATING_CHROME_BORDER_WIDTH);
    expect(borderBottom).toBe(FLOATING_CHROME_BORDER_WIDTH);
    expect(Math.round(capsuleRect.height)).toBe(FLOATING_CONTROL_SIZE);

    const innerTop = capsuleRect.top + borderTop;
    const innerBottom = capsuleRect.bottom - borderBottom;
    const innerLeft = capsuleRect.left + borderLeft;
    const innerRight = capsuleRect.right - borderRight;
    expect(Math.round(innerBottom - innerTop)).toBe(FLOATING_CONTROL_CONTENT_SIZE);

    const buttons = [search, settings, more];
    const rects = buttons.map((button) => button.getBoundingClientRect());

    for (const [index, button] of buttons.entries()) {
      const rect = rects[index]!;
      const style = getComputedStyle(button);
      expect(rect.width).toBeCloseTo(FLOATING_CAPSULE_PITCH, 2);
      expect(rect.height).toBeCloseTo(FLOATING_CAPSULE_PITCH, 2);
      expect(rect.width).toBeCloseTo(rect.height, 2);
      expect(parseFloat(style.borderRadius)).toBeGreaterThanOrEqual(FLOATING_CAPSULE_PITCH / 2);

      expect(rect.top - innerTop).toBeCloseTo(FLOATING_CAPSULE_END_INSET, 2);
      expect(innerBottom - rect.bottom).toBeCloseTo(FLOATING_CAPSULE_END_INSET, 2);
    }

    expect(rects[0]!.left - innerLeft).toBeCloseTo(FLOATING_CAPSULE_END_INSET, 2);
    expect(innerRight - rects[2]!.right).toBeCloseTo(FLOATING_CAPSULE_END_INSET, 2);
    expect(rects[1]!.left).toBeCloseTo(rects[0]!.right, 2);
    expect(rects[2]!.left).toBeCloseTo(rects[1]!.right, 2);

    expect(iconButtonChromeHitSlop("floating")).toEqual(FLOATING_CAPSULE_BUTTON_HIT_SLOP);
    expect(FLOATING_CAPSULE_BUTTON_HIT_SLOP).toEqual({ top: 3, bottom: 3 });
  });

  it("keeps circular 40×40 bounds while pressed highlight is active", async () => {
    const container = mountControls();
    for (const testID of ["sidebar-search", "sidebar-settings", "sidebar-more"]) {
      const button = queryButton(container, testID);
      const restBg = getComputedStyle(button).backgroundColor;
      fireEvent.mouseDown(button, { button: 0 });
      await waitFor(() => {
        expect(getComputedStyle(button).backgroundColor).not.toBe(restBg);
      });
      const pressedStyle = getComputedStyle(button);
      const pressedRect = button.getBoundingClientRect();
      expect(pressedRect.width).toBeCloseTo(FLOATING_CAPSULE_PITCH, 2);
      expect(pressedRect.height).toBeCloseTo(FLOATING_CAPSULE_PITCH, 2);
      expect(parseFloat(pressedStyle.borderRadius)).toBeGreaterThanOrEqual(
        FLOATING_CAPSULE_PITCH / 2,
      );
      fireEvent.mouseUp(button, { button: 0 });
      await waitFor(() => {
        expect(getComputedStyle(button).backgroundColor).toBe(restBg);
      });
    }
  });

  it("keeps the 48px scrim overhang by default and collapses it to 0 when scrimOverhang={0}", () => {
    const defaultContainer = mountControls({ bottomSafeArea: 34 });
    const defaultBar = queryButton(defaultContainer, "sidebar-floating-bar");
    expect(Math.round(defaultBar.getBoundingClientRect().height)).toBe(
      floatingBarClearance(34, FLOATING_CONTROL_SIZE),
    );

    const boundedContainer = mountControls({ bottomSafeArea: 34, scrimOverhang: 0 });
    const boundedBar = queryButton(boundedContainer, "sidebar-floating-bar");
    expect(Math.round(boundedBar.getBoundingClientRect().height)).toBe(
      floatingBarTop(34, FLOATING_CONTROL_SIZE),
    );
  });

  it("omits Usage from MoreSheet when Usage in sidebar is enabled", async () => {
    const container = mountControls();
    fireEvent.click(queryButton(container, "sidebar-more"));
    await waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-more-archived"]')).not.toBeNull();
    });
    expect(document.querySelector('[data-testid="sidebar-usage"]')).toBeNull();
    expect(document.querySelector('[data-testid="sidebar-usage-icon"]')).toBeNull();
    const sheet = document.querySelector(
      '[data-testid="sidebar-more-sheet-content"], [data-testid="sidebar-more-sheet"]',
    )!;
    const menuItems = Array.from(sheet.querySelectorAll('[role="menuitem"]')).map((node) =>
      node.textContent?.trim(),
    );
    expect(menuItems).toEqual(["Archived", "Schedules", "Add project", "Help and support"]);
  });

  it("keeps the plain Usage item in MoreSheet when Usage in sidebar is disabled and opens Usage", async () => {
    await AsyncStorage.setItem(
      APP_SETTINGS_KEY,
      JSON.stringify({
        ...DEFAULT_CLIENT_SETTINGS,
        sidebarFooterItems: [{ key: "usage", visible: false }],
      }),
    );
    const container = mountControls();
    fireEvent.click(queryButton(container, "sidebar-more"));
    await waitFor(() => {
      expect(document.querySelector('[data-testid="sidebar-usage-icon"]')).not.toBeNull();
    });
    expect(document.querySelector('[data-testid="sidebar-usage"]')).toBeNull();
    const sheet = document.querySelector(
      '[data-testid="sidebar-more-sheet-content"], [data-testid="sidebar-more-sheet"]',
    )!;
    const menuItems = Array.from(sheet.querySelectorAll('[role="menuitem"]')).map((node) =>
      node.textContent?.trim(),
    );
    expect(menuItems).toEqual([
      "Usage",
      "Archived",
      "Schedules",
      "Add project",
      "Help and support",
    ]);

    fireEvent.click(document.querySelector<HTMLElement>('[data-testid="sidebar-usage-icon"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="usage-modal"]')).not.toBeNull();
    });
  });
});
