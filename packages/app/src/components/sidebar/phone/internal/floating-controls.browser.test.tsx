import AsyncStorage from "@react-native-async-storage/async-storage";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, waitFor } from "@testing-library/react";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

describe("PhoneFloatingControls", () => {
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
    expect(menuItems).toEqual([
      "Archived",
      "Schedules",
      "Plugins",
      "Add project",
      "Help and support",
    ]);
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
      "Plugins",
      "Add project",
      "Help and support",
    ]);

    fireEvent.click(document.querySelector<HTMLElement>('[data-testid="sidebar-usage-icon"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="usage-modal"]')).not.toBeNull();
    });
  });
});
