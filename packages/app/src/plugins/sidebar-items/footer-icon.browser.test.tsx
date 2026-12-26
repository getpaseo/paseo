import AsyncStorage from "@react-native-async-storage/async-storage";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, waitFor } from "@testing-library/react";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Dimensions, View } from "react-native";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { SidebarFooter } from "@/components/left-sidebar";
import { PhoneFloatingControls } from "@/components/sidebar/phone/internal/floating-controls";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import { AddHostProvider } from "@/hosts/add-host";
import { i18n } from "@/i18n/i18next";
import { installTestPlugins } from "@/plugins/testing";
import { SidebarNavSection } from "@/screens/settings/sidebar/sidebar-nav-section";
import { ShellLayoutProvider } from "@/shell-layout/provider";
import type { ShellIntent } from "@/shell-layout/types";
import { ZERO_SAFE_AREA_INSETS } from "@/shell-layout/viewport-model";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSidebarArrangement } from "@/sidebar-nav";
import { UsageSidebarRoot } from "@/usage";

const NOOP = () => {};

const WIDE_INTENT: ShellIntent = {
  chromeEnabled: true,
  focusMode: false,
  leadingWantedDocked: true,
  leadingPreferredWidth: 340,
  trailingWantedOpen: false,
  trailingPreferredWidth: 320,
  trailingMinWidth: 240,
  centerMinWidth: 0,
  activeOverlay: "none",
  floatingHeaderEligible: true,
  hasTopLeftWindowControls: false,
  leadingUsageItemShown: true,
  consumesWideTopInset: true,
  touchPrimaryPointer: false,
};

const FOOTER_LABELS = {
  addProject: "Add project",
  hosts: "Hosts",
  schedules: "Schedules",
  archived: "Archived",
  plugins: "Plugins",
  settings: "Settings",
  searchHosts: "Search hosts",
  usage: "Usage",
};

const PHONE_ACTIONS = {
  closeSidebar: NOOP,
  onAddProject: NOOP,
  onSettings: NOOP,
  onAddHost: NOOP,
  onManageHosts: NOOP,
  onOpenHostSettings: NOOP,
};

const PHONE_CONTAINER_STYLE = { position: "relative", width: 390, height: 480 } as const;
const SETTINGS_ROW_STYLE = { flexDirection: "row", gap: 16 } as const;
const FOOTER_COLUMN_STYLE = { width: 340, height: 240, justifyContent: "flex-end" } as const;
const SETTINGS_COLUMN_STYLE = { width: 400 } as const;

function CompactPhoneHarness() {
  const { arrangement } = useSidebarArrangement("compact");
  return (
    <View style={PHONE_CONTAINER_STYLE}>
      <PhoneFloatingControls more={arrangement.more} actions={PHONE_ACTIONS} bottomSafeArea={0} />
    </View>
  );
}

function SettingsAndFooterHarness() {
  return (
    <View style={SETTINGS_ROW_STYLE}>
      <View style={FOOTER_COLUMN_STYLE}>
        <SidebarFooter
          handleOpenProject={NOOP}
          handleSchedules={NOOP}
          handleArchived={NOOP}
          handlePlugins={NOOP}
          handleSettings={NOOP}
          labels={FOOTER_LABELS}
          handleAddHost={NOOP}
          handleManageHosts={NOOP}
          handleOpenHostSettings={NOOP}
        />
      </View>
      <View style={SETTINGS_COLUMN_STYLE}>
        <SidebarNavSection />
      </View>
    </View>
  );
}

function ShellOverlayProviders({ children }: { children: React.ReactNode }) {
  return (
    <PortalProvider>
      <ViewportProvider>
        <ShellLayoutProvider intent={WIDE_INTENT} reconcileOverlayStore={false}>
          <UsageSidebarRoot>{children}</UsageSidebarRoot>
        </ShellLayoutProvider>
      </ViewportProvider>
    </PortalProvider>
  );
}

function TestProviders({
  queryClient,
  children,
}: {
  queryClient: QueryClient;
  children: React.ReactNode;
}) {
  return (
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <SafeAreaInsetsContext.Provider value={ZERO_SAFE_AREA_INSETS}>
          <CoreRegistriesProvider>
            <ToastProvider>
              <AddHostProvider>
                <ShellOverlayProviders>{children}</ShellOverlayProviders>
              </AddHostProvider>
            </ToastProvider>
          </CoreRegistriesProvider>
        </SafeAreaInsetsContext.Provider>
      </QueryClientProvider>
    </I18nextProvider>
  );
}

describe("SidebarFooterIcon compact sheet, Settings, and presentation guards", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    await AsyncStorage.clear();
    container = document.createElement("div");
    container.style.cssText =
      "width:100%;height:100vh;display:flex;flex-direction:column;position:relative;";
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    await AsyncStorage.clear();
  });

  function renderWithProviders(queryClient: QueryClient, child: React.ReactNode) {
    return <TestProviders queryClient={queryClient}>{child}</TestProviders>;
  }

  it("renders footer icon contributions in PhoneMoreSheet and opens openPopover", async () => {
    // Vitest stubs @gorhom/bottom-sheet to null below 600px, so PhoneMoreSheet is exercised here
    // with the compact arrangement (`useSidebarArrangement("compact")`) in menu presentation.
    await page.viewport(1000, 700);
    await expect.poll(() => Dimensions.get("window").width).toBe(1000);
    const host = "phone-host";
    const plugin = "phone-footer-icons";
    const queryClient = new QueryClient();
    const bundle = `(function(require) {
      const React = require("react");
      const { Text, View } = require("react-native");
      const ui = require("@getpaseo/plugin/client/ui");
      function SheetBody() {
        return React.createElement(View, { testID: "phone-popover-body" }, React.createElement(Text, null, "Phone popover sheet"));
      }
      return { default: function(client) {
        return client.addSidebarFooterIcon({
          id: "inbox",
          title: "Inbox",
          Component({ openPopover }) {
            return React.createElement(ui.SidebarFooterIcon, {
              icon: "Inbox",
              label: "Inbox (4)",
              badge: { text: "4", tone: "warning" },
              onPress: () => openPopover(SheetBody),
            });
          },
        });
      } };
    })`;

    let installed: ReturnType<typeof installTestPlugins> | undefined;
    try {
      await act(async () => {
        installed = installTestPlugins([{ id: plugin, clientBundle: bundle }], host);
        root.render(renderWithProviders(queryClient, <CompactPhoneHarness />));
      });

      const moreButton = container.querySelector<HTMLElement>('[data-testid="sidebar-more"]');
      if (!moreButton) throw new Error("Expected sidebar-more button");
      fireEvent.click(moreButton);
      await waitFor(() => {
        expect(
          document.querySelector(`[data-testid="plugin-sidebar-footer-${plugin}-inbox"]`),
        ).not.toBeNull();
      });
      const item = page.getByRole("menuitem", { name: "Inbox (4), 4" });
      await expect.element(item).toBeVisible();
      fireEvent.click(item.element());
      await expect.element(page.getByText("Phone popover sheet")).toBeVisible();
    } finally {
      await act(async () => {
        installed?.clear();
      });
      queryClient.clear();
    }
  });

  it("toggles footer icon visibility and reorders footer icons via Settings -> Sidebar", async () => {
    await page.viewport(1000, 700);
    await expect.poll(() => Dimensions.get("window").width).toBe(1000);
    const host = "settings-host";
    const plugin = "settings-footer-icons";
    const queryClient = new QueryClient();
    const bundle = `(function(require) {
      const React = require("react");
      const ui = require("@getpaseo/plugin/client/ui");
      return { default: function(client) {
        const stopFirst = client.addSidebarFooterIcon({
          id: "first",
          title: "First icon",
          Component() {
            return React.createElement(ui.SidebarFooterIcon, { icon: "Inbox", onPress: () => {} });
          },
        });
        const stopSecond = client.addSidebarFooterIcon({
          id: "second",
          title: "Second icon",
          Component() {
            return React.createElement(ui.SidebarFooterIcon, { icon: "Bell", onPress: () => {} });
          },
        });
        return () => {
          stopSecond();
          stopFirst();
        };
      } };
    })`;

    let installed: ReturnType<typeof installTestPlugins> | undefined;
    try {
      await act(async () => {
        installed = installTestPlugins([{ id: plugin, clientBundle: bundle }], host);
        root.render(renderWithProviders(queryClient, <SettingsAndFooterHarness />));
      });

      const firstBtn = page.getByTestId(`plugin-sidebar-footer-${plugin}-first`);
      const secondBtn = page.getByTestId(`plugin-sidebar-footer-${plugin}-second`);
      await expect.element(firstBtn).toBeVisible();
      await expect.element(secondBtn).toBeVisible();
      expect(firstBtn.element().getBoundingClientRect().left).toBeLessThan(
        secondBtn.element().getBoundingClientRect().left,
      );

      // Reorder second icon before first icon via Settings move-up button.
      await page.getByTestId(`sidebar-nav-move-up-plugin:${plugin}:second`).click();
      await expect
        .poll(
          () =>
            secondBtn.element().getBoundingClientRect().left <
            firstBtn.element().getBoundingClientRect().left,
        )
        .toBe(true);

      // Toggle first icon off via Settings switch.
      await page.getByTestId(`sidebar-nav-toggle-plugin:${plugin}:first`).click();
      await expect.element(firstBtn).not.toBeInTheDocument();
      await expect.element(secondBtn).toBeVisible();
    } finally {
      await act(async () => {
        installed?.clear();
      });
      queryClient.clear();
    }
  });

  it("guards against SidebarRow inside icon registrations and SidebarFooterIcon outside footer icon registrations across inline and menu presentations", async () => {
    await page.viewport(1000, 700);
    const host = "guard-host";
    const plugin = "guard-footer-icons";
    const queryClient = new QueryClient();
    const warn = vi.spyOn(console, "warn").mockImplementation(NOOP);
    const bundle = `(function(require) {
      const React = require("react");
      const ui = require("@getpaseo/plugin/client/ui");
      return { default: function(client) {
        const stopBadIcon = client.addSidebarFooterIcon({
          id: "bad-row",
          title: "Bad row",
          Component() {
            return React.createElement(ui.SidebarRow, { icon: "Inbox", label: "Bad row", onPress: () => {} });
          },
        });
        const stopBadFooterRow = client.addSidebarFooterItem({
          id: "bad-icon-in-row",
          title: "Bad icon in row",
          Component() {
            return React.createElement(ui.SidebarFooterIcon, { icon: "Bell", label: "Bad icon in row", onPress: () => {} });
          },
        });
        const stopGoodIcon = client.addSidebarFooterIcon({
          id: "good",
          title: "Good icon",
          Component() {
            return React.createElement(ui.SidebarFooterIcon, { icon: "Check", onPress: () => {} });
          },
        });
        return () => {
          stopGoodIcon();
          stopBadFooterRow();
          stopBadIcon();
        };
      } };
    })`;

    let installed: ReturnType<typeof installTestPlugins> | undefined;
    try {
      await act(async () => {
        installed = installTestPlugins([{ id: plugin, clientBundle: bundle }], host);
        root.render(
          renderWithProviders(
            queryClient,
            <View>
              <View style={FOOTER_COLUMN_STYLE}>
                <SidebarFooter
                  handleOpenProject={NOOP}
                  handleSchedules={NOOP}
                  handleArchived={NOOP}
                  handlePlugins={NOOP}
                  handleSettings={NOOP}
                  labels={FOOTER_LABELS}
                  handleAddHost={NOOP}
                  handleManageHosts={NOOP}
                  handleOpenHostSettings={NOOP}
                />
              </View>
              <CompactPhoneHarness />
            </View>,
          ),
        );
      });

      await expect.element(page.getByRole("button", { name: "Good icon" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Bad row" })).not.toBeInTheDocument();
      await expect
        .element(page.getByRole("button", { name: "Bad icon in row" }))
        .not.toBeInTheDocument();

      const moreButton = container.querySelector<HTMLElement>('[data-testid="sidebar-more"]');
      if (!moreButton) throw new Error("Expected sidebar-more button");
      fireEvent.click(moreButton);
      await expect.element(page.getByRole("menuitem", { name: "Good icon" })).toBeVisible();
      await expect.element(page.getByRole("menuitem", { name: "Bad row" })).not.toBeInTheDocument();
      await expect
        .element(page.getByRole("menuitem", { name: "Bad icon in row" }))
        .not.toBeInTheDocument();
    } finally {
      await act(async () => {
        installed?.clear();
      });
      warn.mockRestore();
      queryClient.clear();
    }
  });
});
