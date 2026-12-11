import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Dimensions, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { LeftSidebar } from "@/components/left-sidebar";
import { AddHostProvider } from "@/hosts/add-host";
import { SidebarCalloutProvider } from "@/contexts/sidebar-callout-context";
import { SidebarModelProvider } from "@/components/sidebar/sidebar-model";
import { CoreActionsProvider } from "@/core-actions";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n } from "@/i18n/i18next";
import { MobilePanelsProvider } from "@/mobile-panels/provider";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginRegistry } from "@/plugins/registry";
import { defaultSidebarViewSelectionStore } from "@/plugins/sidebar-view/selection";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { defaultHostAppearance } from "@/hosts/appearance";
import type { HostProfile } from "@/types/host-connection";
import { ShellLayoutProvider } from "@/shell-layout/provider";
import { RegionSlot } from "@/shell-layout/region-slot";
import { useShellLayout } from "@/shell-layout/provider";
import type { ShellIntent } from "@/shell-layout/types";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { usePanelStore } from "@/stores/panel-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { WindowChromeProvider } from "@/utils/desktop-window";

const { setPointerMode } = vi.hoisted(() => {
  const FINE_POINTER_QUERY = "(hover: hover) and (pointer: fine)";
  const COARSE_ANY_QUERY = "(any-pointer: coarse)";
  const COARSE_PRIMARY_QUERY = "(pointer: coarse)";

  interface MutableMediaQueryList {
    media: string;
    matches: boolean;
    setMatches: (value: boolean) => void;
    addEventListener: (type: string, listener: () => void) => void;
    removeEventListener: (type: string, listener: () => void) => void;
    onchange: null;
    addListener: (listener: () => void) => void;
    removeListener: (listener: () => void) => void;
    dispatchEvent: () => boolean;
  }

  function createMutableQuery(media: string, initial: boolean): MutableMediaQueryList {
    const listeners = new Set<() => void>();
    return {
      media,
      matches: initial,
      onchange: null,
      setMatches(value: boolean) {
        this.matches = value;
        for (const listener of listeners) listener();
      },
      addEventListener(type: string, listener: () => void) {
        if (type === "change") listeners.add(listener);
      },
      removeEventListener(type: string, listener: () => void) {
        if (type === "change") listeners.delete(listener);
      },
      addListener(listener: () => void) {
        listeners.add(listener);
      },
      removeListener(listener: () => void) {
        listeners.delete(listener);
      },
      dispatchEvent: () => true,
    };
  }

  const originalMatchMedia = window.matchMedia.bind(window);
  const pointerQueries = {
    fine: createMutableQuery(FINE_POINTER_QUERY, true),
    anyCoarse: createMutableQuery(COARSE_ANY_QUERY, false),
    primaryCoarse: createMutableQuery(COARSE_PRIMARY_QUERY, false),
  };

  window.matchMedia = (query: string): MediaQueryList => {
    if (query === FINE_POINTER_QUERY) return pointerQueries.fine as unknown as MediaQueryList;
    if (query === COARSE_ANY_QUERY) return pointerQueries.anyCoarse as unknown as MediaQueryList;
    if (query === COARSE_PRIMARY_QUERY)
      return pointerQueries.primaryCoarse as unknown as MediaQueryList;
    return originalMatchMedia(query);
  };

  return {
    setPointerMode(mode: "pointer" | "touch") {
      const isTouch = mode === "touch";
      pointerQueries.fine.setMatches(!isTouch);
      pointerQueries.anyCoarse.setMatches(isTouch);
      pointerQueries.primaryCoarse.setMatches(isTouch);
    },
  };
});

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setPointerMode("pointer");
});

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const FILL = { flex: 1, width: 390, height: 844 } as const;

const COMPACT_INTENT: ShellIntent = {
  chromeEnabled: true,
  focusMode: false,
  leadingWantedDocked: false,
  trailingWantedOpen: false,
  activeOverlay: "leading",
  leadingPreferredWidth: 320,
  trailingPreferredWidth: 320,
  trailingMinWidth: 240,
  centerMinWidth: 360,
  hasTopLeftWindowControls: false,
  floatingHeaderEligible: false,
};

function HarnessShell({ children }: { children: ReactNode }) {
  const layout = useShellLayout();
  return (
    <View style={FILL}>
      <RegionSlot geometry={layout.leading} testID="leading-region-slot">
        <SidebarModelProvider active keyboardNavigationActive={false}>
          {children}
        </SidebarModelProvider>
      </RegionSlot>
    </View>
  );
}

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

const PLUGIN_HOST_ID = "phone-top-line-plugin-host";
const PLUGIN_ID = "phone-top-line-plugin";

afterEach(async () => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  await defaultSidebarViewSelectionStore.setSelection("default");
  await AsyncStorage.clear();
  pluginRegistry.removeHost(PLUGIN_HOST_ID);
  const store = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (hosts: HostProfile[]) => void;
  };
  store.setHostsAndSync([]);
  act(() => {
    useSidebarViewStore.setState({ hostFilters: [], projectFilters: [], groupMode: "project" });
    useSidebarCollapsedSectionsStore.setState({ collapsedWorkspaces: false });
  });
});

function installPluginSidebarView() {
  const store = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (hosts: HostProfile[]) => void;
    markHostRegistryLoaded: () => void;
    controllers: Map<string, HostRuntimeController>;
  };
  store.setHostsAndSync([
    {
      serverId: PLUGIN_HOST_ID,
      label: PLUGIN_HOST_ID,
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [],
      preferredConnectionId: null,
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
    },
  ]);
  store.markHostRegistryLoaded();
  const client = new DaemonClient({
    url: "ws://127.0.0.1:1",
    clientId: "phone-top-line-plugin-test",
    reconnect: { enabled: false },
  });
  Object.assign(client, {
    observeEvents: () => ({
      ready: Promise.resolve({ subscriptionId: "events" }),
      subscribe: () => () => undefined,
      release: async () => undefined,
    }),
  });
  const controller = store.controllers.get(PLUGIN_HOST_ID) as unknown as {
    updateSnapshot: (
      patch: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
    ) => void;
  };
  controller.updateSnapshot({ client, connectionStatus: "online" });
  pluginExecutionApprovals.setDecision(PLUGIN_HOST_ID, PLUGIN_ID, "approved");
  pluginRegistry.installCatalog(
    PLUGIN_HOST_ID,
    [
      {
        id: PLUGIN_ID,
        requirements: { paseo: ">=0.8.0" },
        clientBundle: `(function(require) {
          const React = require("react");
          const { Text } = require("react-native");
          return { default: function(client) {
            client.addSidebarView({
              id: "custom",
              title: "Custom View",
              Component: function CustomView() {
                return React.createElement(Text, { testID: "phone-custom-plugin-view" }, "Plugin view");
              },
            });
            return function() {};
          }};
        })`,
      },
    ],
    { client, audio: { play: async () => 0 } },
  );
  pluginRegistry.setCatalogStatus(PLUGIN_HOST_ID, "ready");
}

function AppProviders({
  queryClient,
  children,
}: {
  queryClient: QueryClient;
  children: ReactNode;
}) {
  return (
    <GestureHandlerRootView style={FILL}>
      <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
        <QueryClientProvider client={queryClient}>
          <I18nextProvider i18n={i18n}>
            <CoreActionsProvider>
              <ToastProvider>{children}</ToastProvider>
            </CoreActionsProvider>
          </I18nextProvider>
        </QueryClientProvider>
      </SafeAreaInsetsContext.Provider>
    </GestureHandlerRootView>
  );
}

function LayoutProviders({ children }: { children: ReactNode }) {
  return (
    <AddHostProvider>
      <SidebarCalloutProvider>
        <PortalProvider>
          <ViewportProvider>
            <WindowChromeProvider>
              <ShellLayoutProvider intent={COMPACT_INTENT}>{children}</ShellLayoutProvider>
            </WindowChromeProvider>
          </ViewportProvider>
        </PortalProvider>
      </SidebarCalloutProvider>
    </AddHostProvider>
  );
}

async function mountCompactSidebar(): Promise<HTMLDivElement> {
  await page.viewport(390, 844);
  await expect.poll(() => Dimensions.get("window").width).toBe(390);
  await expect.poll(() => Dimensions.get("window").height).toBe(844);
  usePanelStore.getState().showMobileAgentList();
  useSidebarViewStore.setState({ hostFilters: [], projectFilters: [], groupMode: "project" });
  useSidebarCollapsedSectionsStore.setState({ collapsedWorkspaces: false });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  container.style.cssText = "width:390px;height:844px;position:relative";
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <AppProviders queryClient={queryClient}>
        <LayoutProviders>
          <MobilePanelsProvider>
            <HarnessShell>
              <LeftSidebar active />
            </HarnessShell>
          </MobilePanelsProvider>
        </LayoutProviders>
      </AppProviders>,
    );
  });
  mounted.push({ root, container });
  await expect
    .poll(
      () =>
        container.querySelector('[data-testid="sidebar-phone-logo"]') !== null &&
        container.querySelector('[data-testid="sidebar-workspaces-section-header-title"]') !== null,
    )
    .toBe(true);
  return container;
}

describe("Phone sidebar top line", () => {
  it("renders the top-right inline capsule, keeps pointer close accessible, removes close on touch, and aligns lockup + capsule midlines", async () => {
    const container = await mountCompactSidebar();

    const logoSlot = container.querySelector<HTMLElement>('[data-testid="sidebar-phone-logo"]')!;
    const closeLine = logoSlot.parentElement!;
    const leadingLine = closeLine.parentElement!;
    const topCapsule = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-phone-top-capsule"]',
    )!;
    const filterButton = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-display-preferences-menu"]',
    )!;
    const hostsButton = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-hosts-trigger"]',
    )!;
    const workspacesHeader = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-workspaces-section-header"]',
    )!;
    const workspacesTitle = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-workspaces-section-header-title"]',
    )!;

    expect(topCapsule).not.toBeNull();
    expect(filterButton).not.toBeNull();
    expect(hostsButton).not.toBeNull();
    expect(topCapsule.contains(filterButton)).toBe(true);
    expect(topCapsule.contains(hostsButton)).toBe(true);
    // Workspaces header on compact sidebar no longer renders Sliders / right-rail icons.
    expect(
      workspacesHeader.parentElement!.querySelector(
        '[data-testid="sidebar-display-preferences-menu"]',
      ),
    ).toBeNull();
    expect(
      container.querySelectorAll('[data-testid="sidebar-display-preferences-menu"]').length,
    ).toBe(1);

    // 1. Pointer mode at compact width (narrow desktop window) keeps × inside the top capsule [Filter | Hosts | ×].
    const pointerClose = container.querySelector<HTMLElement>('[data-testid="sidebar-close"]');
    expect(pointerClose).not.toBeNull();
    expect(topCapsule.contains(pointerClose)).toBe(true);

    const pointerLogoSlotRect = logoSlot.getBoundingClientRect();
    const pointerLeadingLineRect = leadingLine.getBoundingClientRect();
    const pointerTopLineRect = closeLine.getBoundingClientRect();
    const pointerCapsuleRect = topCapsule.getBoundingClientRect();
    const pointerFilterRect = filterButton.getBoundingClientRect();
    const pointerHostsRect = hostsButton.getBoundingClientRect();
    const pointerCloseRect = pointerClose!.getBoundingClientRect();
    const pointerTitleRect = workspacesTitle.getBoundingClientRect();
    expect(pointerLeadingLineRect.top).toBe(0);
    expect(pointerTopLineRect.top).toBe(8);
    expect(pointerTopLineRect.height).toBe(48);
    expect(pointerCapsuleRect.width).toBeCloseTo(128, 1);
    expect(pointerCapsuleRect.height).toBeCloseTo(48, 1);
    expect(pointerCapsuleRect.right).toBeCloseTo(390 - 16, 1);
    expect(pointerCloseRect.width).toBeCloseTo(40, 1);
    expect(pointerCloseRect.height).toBeCloseTo(40, 1);
    expect(pointerFilterRect.right).toBeCloseTo(pointerHostsRect.left, 0.5);
    expect(pointerHostsRect.right).toBeCloseTo(pointerCloseRect.left, 0.5);
    expect(pointerTitleRect.left).toBeCloseTo(16, 1);

    // Optical left ink edge (minX 13.29 minus half-stroke 12.49/2, scaled to 22/144) lands on x=16pt.
    const expectedInkLeftX = pointerLogoSlotRect.left + ((13.29 - 12.49 / 2) * 22) / 144;
    expect(expectedInkLeftX).toBeCloseTo(16, 1);

    // Lockup and inline capsule share the same horizontal midline with zero floating shadow.
    const pointerLogoMidY = pointerLogoSlotRect.top + pointerLogoSlotRect.height / 2;
    const pointerCapsuleMidY = pointerCapsuleRect.top + pointerCapsuleRect.height / 2;
    expect(pointerLogoMidY).toBeCloseTo(pointerCapsuleMidY, 0.5);
    expect(getComputedStyle(topCapsule).boxShadow).toBe("none");

    // 2. Switching to touch mode removes the close button completely without shifting Workspaces.
    act(() => {
      setPointerMode("touch");
    });

    await expect.poll(() => container.querySelector('[data-testid="sidebar-close"]')).toBeNull();

    const touchLogoSlotRect = logoSlot.getBoundingClientRect();
    const touchTopLineRect = closeLine.getBoundingClientRect();
    const touchCapsuleRect = topCapsule.getBoundingClientRect();
    const touchTitleRect = workspacesTitle.getBoundingClientRect();
    expect(touchTopLineRect.top).toBe(8);
    expect(touchTopLineRect.height).toBe(48);
    expect(touchLogoSlotRect.left).toBe(pointerLogoSlotRect.left);
    expect(touchTitleRect.top).toBe(pointerTitleRect.top);
    expect(touchCapsuleRect.right).toBeCloseTo(390 - 16, 1);
    expect(touchCapsuleRect.width).toBeCloseTo(88, 1);
    expect(touchCapsuleRect.height).toBeCloseTo(48, 1);
    expect(touchLogoSlotRect.top + touchLogoSlotRect.height / 2).toBeCloseTo(
      touchCapsuleRect.top + touchCapsuleRect.height / 2,
      0.5,
    );
  });

  it("omits ListFilter from the top capsule when a plugin replaces the sidebar view, collapsing to [Server] on touch and [Server | ×] on narrow pointer", async () => {
    await act(async () => {
      installPluginSidebarView();
    });
    const container = await mountCompactSidebar();

    // Default sidebar view renders [ListFilter | Server | ×] in pointer mode.
    const defaultCapsule = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-phone-top-capsule"]',
    )!;
    expect(
      container.querySelector('[data-testid="sidebar-display-preferences-menu"]'),
    ).not.toBeNull();
    expect(defaultCapsule.getBoundingClientRect().width).toBeCloseTo(128, 1);

    // Switch to the plugin sidebar view: ListFilter disappears, leaving [Server | ×] (88x48pt) on narrow pointer.
    await act(async () => {
      await defaultSidebarViewSelectionStore.setSelection(`${PLUGIN_ID}/custom`);
    });
    await expect
      .poll(() => container.querySelector('[data-testid="phone-custom-plugin-view"]'))
      .not.toBeNull();
    const pointerPluginCapsule = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-phone-top-capsule"]',
    )!;
    expect(container.querySelector('[data-testid="sidebar-display-preferences-menu"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-hosts-trigger"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-close"]')).not.toBeNull();
    const pointerPluginCapsuleRect = pointerPluginCapsule.getBoundingClientRect();
    expect(pointerPluginCapsuleRect.width).toBeCloseTo(88, 1);
    expect(pointerPluginCapsuleRect.height).toBeCloseTo(48, 1);

    // Switch to touch: × disappears too, collapsing cleanly to [Server] (48x48pt circle).
    act(() => {
      setPointerMode("touch");
    });
    await expect.poll(() => container.querySelector('[data-testid="sidebar-close"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-display-preferences-menu"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-hosts-trigger"]')).not.toBeNull();
    const touchPluginCapsuleRect = pointerPluginCapsule.getBoundingClientRect();
    expect(touchPluginCapsuleRect.width).toBeCloseTo(48, 1);
    expect(touchPluginCapsuleRect.height).toBeCloseTo(48, 1);
    expect(touchPluginCapsuleRect.right).toBeCloseTo(390 - 16, 1);

    // Restoring default sidebar view brings ListFilter back ([ListFilter | Server], 88x48pt on touch).
    await act(async () => {
      await defaultSidebarViewSelectionStore.setSelection("default");
    });
    await expect
      .poll(() => container.querySelector('[data-testid="sidebar-display-preferences-menu"]'))
      .not.toBeNull();
    const restoredCapsule = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-phone-top-capsule"]',
    )!;
    expect(restoredCapsule.getBoundingClientRect().width).toBeCloseTo(88, 1);
  });

  it("shrinks the logo slot instead of pushing the top capsule past the edge in narrow drawers", async () => {
    setPointerMode("touch");
    await page.viewport(180, 360);
    await expect.poll(() => Dimensions.get("window").width).toBe(180);
    usePanelStore.getState().showMobileAgentList();
    useSidebarViewStore.setState({ hostFilters: [], projectFilters: [], groupMode: "project" });
    useSidebarCollapsedSectionsStore.setState({ collapsedWorkspaces: false });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement("div");
    container.style.cssText = "width:180px;height:360px;position:relative";
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <AppProviders queryClient={queryClient}>
          <LayoutProviders>
            <MobilePanelsProvider>
              <HarnessShell>
                <LeftSidebar active />
              </HarnessShell>
            </MobilePanelsProvider>
          </LayoutProviders>
        </AppProviders>,
      );
    });
    mounted.push({ root, container });
    await expect
      .poll(() => container.querySelector('[data-testid="sidebar-hosts-trigger"]') !== null)
      .toBe(true);

    const capsuleRect = container
      .querySelector<HTMLElement>('[data-testid="sidebar-phone-top-capsule"]')!
      .getBoundingClientRect();
    const logoRect = container
      .querySelector<HTMLElement>('[data-testid="sidebar-phone-logo"]')!
      .getBoundingClientRect();
    expect(capsuleRect.right).toBeLessThanOrEqual(180);
    expect(capsuleRect.right).toBeCloseTo(180 - 16, 1);
    expect(logoRect.right).toBeLessThanOrEqual(capsuleRect.left);
  });
});
