import { PhoneSidebarSettings } from "@/screens/settings/sidebar/phone-sidebar-settings";
import { usePhoneShortcuts } from "@/sidebar-nav/use-phone-shortcuts";
import { ShortcutRows } from "./shortcut-rows";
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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

function EditableSidebar() {
  const { shortcuts, arrangement } = usePhoneShortcuts();
  return (
    <>
      <PhoneSidebarSettings />
      <ShortcutRows rows={shortcuts.main} actions={NOOP_ACTIONS} />
      <PhoneFloatingControls
        more={arrangement.more}
        shortcuts={shortcuts.more}
        actions={NOOP_ACTIONS}
        bottomSafeArea={0}
      />
    </>
  );
}
function mountControls(props?: {
  bottomSafeArea?: number;
  scrimOverhang?: number;
  editable?: boolean;
}) {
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
                {props?.editable ? (
                  <EditableSidebar />
                ) : (
                  <PhoneFloatingControls
                    more={EMPTY_MORE_PLACE}
                    actions={NOOP_ACTIONS}
                    bottomSafeArea={props?.bottomSafeArea ?? 0}
                    scrimOverhang={props?.scrimOverhang}
                  />
                )}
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
  it("uses the action captured outside the native sheet when its portal has no usage provider", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const openUsage = vi.fn();
    const anchor = React.createRef<import("react-native").View>();
    const menu = Object.freeze({ anchor, openHosts: NOOP, openUsage, beforeNavigate: NOOP });
    act(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <CoreRegistriesProvider>
            <PortalProvider>
              <DropdownMenu>
                <DropdownMenuTrigger testID="open-detached-sheet">
                  <span>More</span>
                </DropdownMenuTrigger>
                <DropdownMenuContent>
                  <ShortcutRows
                    rows={[{ kind: "action", key: "usage" }]}
                    actions={NOOP_ACTIONS}
                    menu={menu}
                  />
                </DropdownMenuContent>
              </DropdownMenu>
            </PortalProvider>
          </CoreRegistriesProvider>
        </I18nextProvider>,
      ),
    );
    fireEvent.click(queryButton(container, "open-detached-sheet"));
    await waitFor(() =>
      expect(document.querySelector('[data-testid="sidebar-usage-icon"]')).not.toBeNull(),
    );
    fireEvent.click(document.querySelector<HTMLElement>('[data-testid="sidebar-usage-icon"]')!);
    await waitFor(() => expect(openUsage).toHaveBeenCalledOnce());
  });

  it("moves a shortcut out of More, persists placement and restores the original menu action", async () => {
    const container = mountControls({ editable: true });
    const pin = () => queryButton(container, "sidebar-nav-pin-schedules");
    await waitFor(() => expect(pin()).toBeInstanceOf(HTMLElement));
    const drawer = () => container.querySelector('[data-testid="sidebar-main-shortcuts"]');
    expect(drawer()).toBeNull();
    fireEvent.click(pin());
    await waitFor(() =>
      expect(drawer()?.querySelector('[data-testid="sidebar-schedules"]')).toBeInstanceOf(
        HTMLElement,
      ),
    );
    const saved = await AsyncStorage.getItem(APP_SETTINGS_KEY);
    expect(JSON.parse(saved ?? "{}").iosSidebarShortcuts).toContainEqual({
      key: "schedules",
      place: "main",
    });
    expect(queryButton(container, "sidebar-nav-section-main").contains(pin())).toBe(true);
    fireEvent.click(pin());
    await waitFor(() => expect(drawer()).toBeNull());
    expect(queryButton(container, "sidebar-nav-section-more").contains(pin())).toBe(true);
    fireEvent.click(queryButton(container, "sidebar-more"));
    await waitFor(() =>
      expect(document.querySelectorAll('[data-testid="sidebar-schedules"]')).toHaveLength(1),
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
