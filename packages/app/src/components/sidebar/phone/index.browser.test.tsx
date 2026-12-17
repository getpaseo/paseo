import type { UsageReportEntry } from "@getpaseo/protocol/messages";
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
import { SidebarModelProvider } from "@/components/sidebar/workspaces";
import { CoreActionsProvider } from "@/core-actions";
import { ToastProvider } from "@/contexts/toast-context";
import { APP_SETTINGS_KEY, DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings";
import { i18n } from "@/i18n/i18next";
import { getTopOverlayLayer, hasActiveOverlay } from "@/keyboard";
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
import {
  createPointerCapabilitiesSource,
  PointerCapabilitiesProvider,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";
import type { HostProfile } from "@/types/host-connection";
import { ShellLayoutProvider } from "@/shell-layout/provider";
import { RegionSlot } from "@/shell-layout/region-slot";
import { useShellLayout } from "@/shell-layout/provider";
import type { ShellIntent } from "@/shell-layout/types";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import { useUsageSummaryLines } from "@/usage/summary-lines";
import { WindowChromeProvider } from "@/utils/desktop-window";

class FakeMediaQueryList {
  private readonly listeners = new Set<() => void>();

  constructor(
    readonly media: string,
    public matches: boolean,
  ) {}

  addEventListener(_type: "change", listener: () => void) {
    this.listeners.add(listener);
  }

  removeEventListener(_type: "change", listener: () => void) {
    this.listeners.delete(listener);
  }

  setMatches(matches: boolean) {
    this.matches = matches;
    for (const listener of this.listeners) listener();
  }
}

function createControllablePointerSource() {
  const fine = new FakeMediaQueryList("(hover: hover) and (pointer: fine)", true);
  const anyCoarse = new FakeMediaQueryList("(any-pointer: coarse)", false);
  const primaryCoarse = new FakeMediaQueryList("(pointer: coarse)", false);
  const queries = [fine, anyCoarse, primaryCoarse];
  const source = createPointerCapabilitiesSource(
    (query) => queries.find((entry) => entry.media === query) as unknown as MediaQueryList,
  );
  return {
    source,
    setPointerMode(mode: "pointer" | "touch") {
      const isTouch = mode === "touch";
      fine.setMatches(!isTouch);
      anyCoarse.setMatches(isTouch);
      primaryCoarse.setMatches(isTouch);
    },
  };
}

let pointerControl = createControllablePointerSource();

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  pointerControl = createControllablePointerSource();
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
  pluginRegistry.removeHost(USAGE_HOST_ID);
  const store = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (hosts: HostProfile[]) => void;
    hostRegistryLoaded: boolean;
  };
  store.hostRegistryLoaded = false;
  store.setHostsAndSync([]);
  act(() => {
    useSessionStore.setState({ sessions: {} });
    useSidebarViewStore.setState({ hostFilters: [], projectFilters: [], groupMode: "project" });
    useSidebarCollapsedSectionsStore.setState({ collapsedWorkspaces: false });
    useUsageSummaryLines.setState({ lines: 1 });
  });
});

const USAGE_HOST_ID = "phone-usage-host";

function installUsageHost(options: {
  listUsageReports: () => Promise<{ reports: UsageReportEntry[] }>;
  withHeaderPlugin?: boolean;
}) {
  const store = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (hosts: HostProfile[]) => void;
    markHostRegistryLoaded: () => void;
    controllers: Map<string, HostRuntimeController>;
  };
  store.setHostsAndSync([
    {
      serverId: USAGE_HOST_ID,
      label: USAGE_HOST_ID,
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
    clientId: "phone-usage-test",
    reconnect: { enabled: false },
  });
  Object.assign(client, {
    observeEvents: () => ({
      ready: Promise.resolve({ subscriptionId: "events" }),
      subscribe: () => () => undefined,
      release: async () => undefined,
    }),
    listUsageReports: options.listUsageReports,
    getDaemonConfig: async () => ({ config: { usage: { enabled: true } } }),
  });
  const controller = store.controllers.get(USAGE_HOST_ID) as unknown as {
    updateSnapshot: (
      patch: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
    ) => void;
  };
  controller.updateSnapshot({ client, connectionStatus: "online" });
  useSessionStore.setState((state) => ({
    sessions: {
      ...state.sessions,
      [USAGE_HOST_ID]: {
        ...state.sessions[USAGE_HOST_ID],
        hasHydratedWorkspaces: true,
        serverInfo: {
          serverId: USAGE_HOST_ID,
          hostname: USAGE_HOST_ID,
          version: "0.21.1",
          features: { usageSources: true, usageSetting: false },
        },
      } as never,
    },
  }));
  if (options.withHeaderPlugin) {
    pluginExecutionApprovals.setDecision(USAGE_HOST_ID, "usage-test-plugin", "approved");
    pluginRegistry.installCatalog(
      USAGE_HOST_ID,
      [
        {
          id: "usage-test-plugin",
          requirements: { paseo: ">=0.8.0" },
          clientBundle: `(function(require) {
            const React = require("react");
            const { SidebarRow } = require("@getpaseo/plugin/client/ui");
            return { default: function(client) {
              client.addSidebarHeaderItem({
                id: "status",
                title: "Status",
                Component: function StatusItem() {
                  return React.createElement(SidebarRow, { icon: "Blocks", onPress: function() {} });
                },
              });
              return function() {};
            }};
          })`,
        },
      ],
      { client, audio: { play: async () => 0 } },
    );
    pluginRegistry.setCatalogStatus(USAGE_HOST_ID, "ready");
  }
}

function makeUsageReports(count: number): UsageReportEntry[] {
  const fetchedAt = "2026-12-12T00:00:00.000Z";
  const all: UsageReportEntry[] = [
    {
      id: "claude:default",
      account: { label: "dev@example.com" },
      fetchedAt,
      sourceId: "claude",
      sourceLabel: "Claude",
      report: {
        status: "available",
        windows: [
          { id: "five_hour", label: "Session", shortLabel: "5h", summary: true, usedPct: 31 },
          { id: "weekly", label: "Weekly", shortLabel: "wk", summary: true, usedPct: 54 },
        ],
        balances: [
          {
            id: "extra",
            label: "Extra usage",
            shortLabel: "extra",
            used: 14,
            limit: 50,
            unit: "usd",
          },
        ],
      },
    },
    {
      id: "codex:default",
      account: { label: "dev@example.com" },
      fetchedAt,
      sourceId: "codex",
      sourceLabel: "Codex",
      report: {
        status: "available",
        windows: [
          { id: "session", label: "Session", shortLabel: "5h", summary: true, usedPct: 7 },
          { id: "weekly", label: "Weekly", shortLabel: "wk", summary: true, usedPct: 12 },
        ],
        balances: [
          { id: "credits", label: "Credits", shortLabel: "cr", remaining: 420, unit: "credits" },
        ],
      },
    },
    {
      id: "cursor:default",
      account: { label: "dev@example.com" },
      fetchedAt,
      sourceId: "cursor",
      sourceLabel: "Cursor",
      report: {
        status: "available",
        windows: [
          { id: "plan", label: "Monthly", shortLabel: "mo", summary: true, usedPct: 47 },
          { id: "fast", label: "Fast", shortLabel: "fast", summary: true, usedPct: 83 },
        ],
      },
    },
    {
      id: "gemini:default",
      account: { label: "dev@example.com" },
      fetchedAt,
      sourceId: "gemini",
      sourceLabel: "Gemini",
      report: {
        status: "available",
        windows: [
          { id: "daily", label: "Daily", shortLabel: "1d", summary: true, usedPct: 19 },
          { id: "weekly", label: "Weekly", shortLabel: "wk", summary: true, usedPct: 62 },
        ],
      },
    },
    {
      id: "openrouter:default",
      account: { label: "dev@example.com" },
      fetchedAt,
      sourceId: "openrouter",
      sourceLabel: "OpenRouter",
      report: {
        status: "available",
        windows: [
          { id: "daily", label: "Daily", shortLabel: "1d", summary: true, usedPct: 45 },
          { id: "weekly", label: "Weekly", shortLabel: "wk", summary: true, usedPct: 88 },
        ],
        balances: [
          { id: "spend", label: "Spend", shortLabel: "spend", used: 12.5, limit: 100, unit: "usd" },
        ],
      },
    },
    {
      id: "copilot:default",
      account: { label: "dev@example.com" },
      fetchedAt,
      sourceId: "copilot",
      sourceLabel: "Copilot",
      report: {
        status: "available",
        windows: [
          { id: "monthly", label: "Monthly", shortLabel: "mo", summary: true, usedPct: 73 },
        ],
      },
    },
  ];
  return all.slice(0, count);
}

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
  useSessionStore.getState().initializeSession(PLUGIN_HOST_ID, client, 1);
  useSessionStore.getState().setHasHydratedWorkspaces(PLUGIN_HOST_ID, true);
  pluginExecutionApprovals.setDecision(PLUGIN_HOST_ID, PLUGIN_ID, "approved");
  pluginRegistry.installCatalog(
    PLUGIN_HOST_ID,
    [
      {
        id: PLUGIN_ID,
        requirements: { paseo: ">=0.8.0" },
        clientBundle: `(function(require) {
          const React = require("react");
          const { Pressable, ScrollView, Text, View } = require("react-native");
          return { default: function(client) {
            client.addSidebarView({
              id: "custom",
              title: "Custom View",
              Component: function CustomView() {
                return React.createElement(Text, { testID: "phone-custom-plugin-view" }, "Plugin view");
              },
            });
            client.addSidebarView({
              id: "scrolling-list",
              title: "Scrolling List",
              Component: function ScrollingListView() {
                const [tapped, setTapped] = React.useState(0);
                const rows = Array.from({ length: 24 }, (_, idx) => {
                  const isLast = idx === 23;
                  return React.createElement(
                    Pressable,
                    {
                      key: idx,
                      testID: isLast ? "plugin-scroll-last-row" : "plugin-scroll-row-" + idx,
                      onPress: isLast ? function() { setTapped(function(n) { return n + 1; }); } : undefined,
                      style: { height: 44, justifyContent: "center", paddingHorizontal: 16 },
                    },
                    React.createElement(Text, null, isLast ? "Last row (" + tapped + ")" : "Row " + idx),
                  );
                });
                return React.createElement(
                  ScrollView,
                  { testID: "plugin-scroll-view" },
                  rows,
                );
              },
            });
            client.addSidebarView({
              id: "pinned-bar",
              title: "Pinned Bar",
              Component: function PinnedBarView() {
                const [archived, setArchived] = React.useState(0);
                const rows = Array.from({ length: 18 }, (_, idx) =>
                  React.createElement(
                    View,
                    { key: idx, style: { height: 44, justifyContent: "center", paddingHorizontal: 16 } },
                    React.createElement(Text, null, "Item " + idx),
                  ),
                );
                return React.createElement(
                  View,
                  { style: { flex: 1, minHeight: 0 } },
                  React.createElement(ScrollView, { style: { flex: 1 } }, rows),
                  React.createElement(
                    View,
                    {
                      testID: "plugin-pinned-bar",
                      style: {
                        height: 52,
                        paddingHorizontal: 16,
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                      },
                    },
                    React.createElement(Text, null, "Selected: 2"),
                    React.createElement(
                      Pressable,
                      {
                        testID: "plugin-pinned-cta",
                        onPress: function() { setArchived(function(n) { return n + 1; }); },
                        style: { paddingHorizontal: 12, paddingVertical: 8 },
                      },
                      React.createElement(Text, null, "Archive (" + archived + ")"),
                    ),
                  ),
                );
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
  pointerSource,
  children,
}: {
  queryClient: QueryClient;
  pointerSource: PointerCapabilitiesSource;
  children: ReactNode;
}) {
  return (
    <PointerCapabilitiesProvider value={pointerSource}>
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
    </PointerCapabilitiesProvider>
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
  const store = getHostRuntimeStore() as unknown as { markHostRegistryLoaded: () => void };
  store.markHostRegistryLoaded();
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
      <AppProviders queryClient={queryClient} pointerSource={pointerControl.source}>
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
      pointerControl.setPointerMode("touch");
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
      pointerControl.setPointerMode("touch");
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
    pointerControl.setPointerMode("touch");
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
        <AppProviders queryClient={queryClient} pointerSource={pointerControl.source}>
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

const DESKTOP_FILL = { flex: 1, width: 1280, height: 800 } as const;

const DESKTOP_INTENT: ShellIntent = {
  chromeEnabled: true,
  focusMode: false,
  leadingWantedDocked: true,
  trailingWantedOpen: false,
  activeOverlay: "none",
  leadingPreferredWidth: 320,
  trailingPreferredWidth: 320,
  trailingMinWidth: 240,
  centerMinWidth: 360,
  hasTopLeftWindowControls: false,
  floatingHeaderEligible: false,
};

function DesktopShellProviders({ children }: { children: ReactNode }) {
  return (
    <AddHostProvider>
      <SidebarCalloutProvider>
        <PortalProvider>
          <ViewportProvider>
            <WindowChromeProvider>
              <ShellLayoutProvider intent={DESKTOP_INTENT}>
                <MobilePanelsProvider>{children}</MobilePanelsProvider>
              </ShellLayoutProvider>
            </WindowChromeProvider>
          </ViewportProvider>
        </PortalProvider>
      </SidebarCalloutProvider>
    </AddHostProvider>
  );
}

async function mountDesktopSidebar(): Promise<HTMLDivElement> {
  const store = getHostRuntimeStore() as unknown as { markHostRegistryLoaded: () => void };
  store.markHostRegistryLoaded();
  await page.viewport(1280, 800);
  await expect.poll(() => Dimensions.get("window").width).toBe(1280);
  await expect.poll(() => Dimensions.get("window").height).toBe(800);
  useSidebarViewStore.setState({ hostFilters: [], projectFilters: [], groupMode: "project" });
  useSidebarCollapsedSectionsStore.setState({ collapsedWorkspaces: false });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  container.style.cssText = "width:1280px;height:800px;position:relative";
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <AppProviders queryClient={queryClient} pointerSource={pointerControl.source}>
        <DesktopShellProviders>
          <View style={DESKTOP_FILL}>
            <SidebarModelProvider active keyboardNavigationActive={false}>
              <LeftSidebar active />
            </SidebarModelProvider>
          </View>
        </DesktopShellProviders>
      </AppProviders>,
    );
  });
  mounted.push({ root, container });
  await expect
    .poll(
      () => container.querySelector('[data-testid="sidebar-workspaces-section-header"]') !== null,
    )
    .toBe(true);
  return container;
}

describe("Phone sidebar plugin view bottom inset", () => {
  it("draws Search, Settings and More as plain icons, while New workspace keeps its button", async () => {
    pointerControl.setPointerMode("touch");
    const container = await mountCompactSidebar();
    const capsule = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-floating-capsule"]',
    )!;
    expect(capsule).not.toBeNull();
    expect(capsule.contains(container.querySelector('[data-testid="sidebar-search"]'))).toBe(true);
    const style = getComputedStyle(capsule);
    expect(style.backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(style.borderTopColor).toBe("rgba(0, 0, 0, 0)");
    expect(style.boxShadow).toBe("none");
    const plus = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-global-new-workspace"]',
    )!;
    expect(getComputedStyle(plus).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  });

  it("constrains scrolling plugin lists above floating controls and keeps the last row tappable", async () => {
    pointerControl.setPointerMode("touch");
    await act(async () => {
      installPluginSidebarView();
    });
    const container = await mountCompactSidebar();

    await act(async () => {
      await defaultSidebarViewSelectionStore.setSelection(`${PLUGIN_ID}/scrolling-list`);
    });
    await expect
      .poll(() => container.querySelector('[data-testid="plugin-scroll-last-row"]'))
      .not.toBeNull();

    const scrollView = container.querySelector<HTMLElement>('[data-testid="plugin-scroll-view"]')!;
    const lastRow = container.querySelector<HTMLElement>('[data-testid="plugin-scroll-last-row"]')!;
    const searchBtn = container.querySelector<HTMLElement>('[data-testid="sidebar-search"]')!;
    const plusBtn = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-global-new-workspace"]',
    )!;

    await act(async () => {
      scrollView.scrollTop = scrollView.scrollHeight;
    });

    await expect
      .poll(() => {
        const lastRect = lastRow.getBoundingClientRect();
        const controlsTop = Math.min(
          searchBtn.getBoundingClientRect().top,
          plusBtn.getBoundingClientRect().top,
        );
        return lastRect.bottom <= controlsTop + 0.5;
      })
      .toBe(true);

    const lastRect = lastRow.getBoundingClientRect();
    const controlsTop = Math.min(
      searchBtn.getBoundingClientRect().top,
      plusBtn.getBoundingClientRect().top,
    );
    expect(lastRect.bottom).toBeLessThanOrEqual(controlsTop + 0.5);

    const hit = document.elementFromPoint(lastRect.left + 40, lastRect.top + lastRect.height / 2);
    expect(lastRow.contains(hit)).toBe(true);
    await act(async () => {
      lastRow.click();
    });
    expect(lastRow.textContent).toContain("Last row (1)");
  });

  it("constrains bottom-pinned plugin bars above floating controls, disables phantom scrim overhang, and preserves stock Workspaces clearance", async () => {
    pointerControl.setPointerMode("touch");
    await act(async () => {
      installPluginSidebarView();
    });
    const container = await mountCompactSidebar();

    // Stock Workspaces keeps the 108px floating bar (60px bar + 48px scrim overhang).
    const stockBar = container.querySelector<HTMLElement>('[data-testid="sidebar-floating-bar"]')!;
    expect(Math.round(stockBar.getBoundingClientRect().height)).toBe(108);

    // Switch to plugin view with a bottom-pinned bar.
    await act(async () => {
      await defaultSidebarViewSelectionStore.setSelection(`${PLUGIN_ID}/pinned-bar`);
    });
    await expect
      .poll(() => container.querySelector('[data-testid="plugin-pinned-bar"]'))
      .not.toBeNull();

    const pinnedBar = container.querySelector<HTMLElement>('[data-testid="plugin-pinned-bar"]')!;
    const pinnedCta = container.querySelector<HTMLElement>('[data-testid="plugin-pinned-cta"]')!;
    const searchBtn = container.querySelector<HTMLElement>('[data-testid="sidebar-search"]')!;
    const plusBtn = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-global-new-workspace"]',
    )!;
    const pluginBar = container.querySelector<HTMLElement>('[data-testid="sidebar-floating-bar"]')!;

    const pinnedRect = pinnedBar.getBoundingClientRect();
    const ctaRect = pinnedCta.getBoundingClientRect();
    const controlsTop = Math.min(
      searchBtn.getBoundingClientRect().top,
      plusBtn.getBoundingClientRect().top,
    );
    expect(pinnedRect.bottom).toBeLessThanOrEqual(controlsTop + 0.5);

    // Scrim overhang collapses to 0 so the floating bar stops at the controls' top edge (60px).
    const pluginBarRect = pluginBar.getBoundingClientRect();
    expect(Math.round(pluginBarRect.height)).toBe(60);
    expect(pluginBarRect.top).toBeCloseTo(controlsTop, 0.5);

    const hit = document.elementFromPoint(
      ctaRect.left + ctaRect.width / 2,
      ctaRect.top + ctaRect.height / 2,
    );
    expect(pinnedCta.contains(hit)).toBe(true);
    await act(async () => {
      pinnedCta.click();
    });
    expect(pinnedCta.textContent).toContain("Archive (1)");

    // Restoring default Workspaces restores the 48px scrim overhang (108px total).
    await act(async () => {
      await defaultSidebarViewSelectionStore.setSelection("default");
    });
    await expect
      .poll(() =>
        Math.round(
          container
            .querySelector<HTMLElement>('[data-testid="sidebar-floating-bar"]')!
            .getBoundingClientRect().height,
        ),
      )
      .toBe(108);
  });

  it("leaves desktop plugin sidebar views unconstrained with paddingBottom 0", async () => {
    await act(async () => {
      installPluginSidebarView();
    });
    const container = await mountDesktopSidebar();
    await act(async () => {
      await defaultSidebarViewSelectionStore.setSelection(`${PLUGIN_ID}/pinned-bar`);
    });
    await expect
      .poll(() => container.querySelector('[data-testid="plugin-sidebar-view"]'))
      .not.toBeNull();

    expect(container.querySelector('[data-testid="sidebar-floating-controls"]')).toBeNull();
    const slot = container.querySelector<HTMLElement>('[data-testid="plugin-sidebar-view"]')!;
    expect(parseFloat(getComputedStyle(slot).paddingBottom)).toBe(0);
  });
});

describe("Phone sidebar usage strip", () => {
  it("mounts right after the logo row, holds Workspaces at 0px shift from loading to loaded, and opens Usage on tap", async () => {
    pointerControl.setPointerMode("touch");
    let releaseReports!: (result: { reports: UsageReportEntry[] }) => void;
    let currentResult = new Promise<{ reports: UsageReportEntry[] }>((resolve) => {
      releaseReports = resolve;
    });
    await act(async () => {
      installUsageHost({
        listUsageReports: () => currentResult,
        withHeaderPlugin: true,
      });
    });

    const container = await mountCompactSidebar();

    // Mounted from Frame 1 as loading placeholder, ordered: Logo -> Usage -> Plugins -> Workspaces.
    const logo = container.querySelector<HTMLElement>('[data-testid="sidebar-phone-logo"]')!;
    const usage = container.querySelector<HTMLElement>('[data-testid="sidebar-usage"]')!;
    const pluginsHeader = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-plugins-header"]',
    )!;
    const workspacesTitle = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-workspaces-section-header-title"]',
    )!;
    expect(usage).not.toBeNull();
    expect(usage.getAttribute("aria-busy")).toBe("true");
    const skeleton = usage.querySelector<HTMLElement>('[data-testid="sidebar-usage-skeleton"]')!;
    expect(skeleton).not.toBeNull();
    expect(usage.textContent).not.toContain("Loading usage...");

    const loadingLogoRect = logo.getBoundingClientRect();
    const loadingUsageRect = usage.getBoundingClientRect();
    const loadingPluginsRect = pluginsHeader.getBoundingClientRect();
    const loadingWorkspacesTop = workspacesTitle.getBoundingClientRect().top;

    expect(loadingUsageRect.top).toBeGreaterThan(loadingLogoRect.bottom);
    expect(loadingPluginsRect.top).toBeGreaterThan(loadingUsageRect.bottom);
    expect(loadingWorkspacesTop).toBeGreaterThan(loadingPluginsRect.bottom);
    // Skeleton's leading icon circle sits on the 16pt rail aligned with Workspaces title.
    expect(skeleton.getBoundingClientRect().left).toBeCloseTo(16, 1);

    // Resolve with 2 providers (1-line summary): 0px shift on Plugins and Workspaces.
    await act(async () => {
      releaseReports({ reports: makeUsageReports(2) });
    });
    await expect.poll(() => usage.getAttribute("aria-busy")).toBe("false");
    expect(usage.querySelector('[data-testid="sidebar-usage-skeleton"]')).toBeNull();
    await expect
      .poll(
        () => container.querySelectorAll('[data-testid="sidebar-usage-pinned-value"]').length > 0,
      )
      .toBe(true);

    expect(usage.getBoundingClientRect().height).toBeCloseTo(loadingUsageRect.height, 0.5);
    expect(pluginsHeader.getBoundingClientRect().top).toBeCloseTo(loadingPluginsRect.top, 0.5);
    expect(workspacesTitle.getBoundingClientRect().top).toBeCloseTo(loadingWorkspacesTop, 0.5);
    const firstSource = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-usage-source"]',
    )!;
    expect(firstSource.getBoundingClientRect().left).toBeCloseTo(16, 1);

    // Tapping the Usage strip on phone opens the Usage modal sheet (registers the dialog overlay).
    expect(hasActiveOverlay()).toBe(false);
    await page.getByTestId("sidebar-usage").click();
    await expect.poll(() => hasActiveOverlay()).toBe(true);
    expect(getTopOverlayLayer()).toBeGreaterThanOrEqual(20);
  });

  it("holds 0px shift across 0-provider entry and multi-line wrapped summaries", async () => {
    pointerControl.setPointerMode("touch");
    let reports: UsageReportEntry[] = [];
    await act(async () => {
      installUsageHost({
        listUsageReports: async () => ({ reports }),
      });
    });

    const container = await mountCompactSidebar();
    const usage = container.querySelector<HTMLElement>('[data-testid="sidebar-usage"]')!;
    const workspacesTitle = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-workspaces-section-header-title"]',
    )!;
    const initialEntryTop = workspacesTitle.getBoundingClientRect().top;
    await expect.poll(() => usage.getAttribute("aria-busy")).toBe("false");
    const entryTop = workspacesTitle.getBoundingClientRect().top;
    const entryHeight = usage.getBoundingClientRect().height;
    expect(entryTop).toBeCloseTo(initialEntryTop, 0.5);
    expect(usage.textContent).toContain("Usage");
    expect(entryHeight).toBeGreaterThanOrEqual(28);

    // Unmount first instance before testing wrapped multi-provider state.
    for (const entry of mounted.splice(0)) {
      act(() => entry.root.unmount());
      entry.container.remove();
    }

    // Now simulate 6 providers wrapping onto two lines: settles at 44px max, and once remembered,
    // a cold load with held reports holds the 44px height with 0px shift on Workspaces.
    reports = makeUsageReports(6);
    let releaseWrapped!: (result: { reports: UsageReportEntry[] }) => void;
    const wrappedPromise = new Promise<{ reports: UsageReportEntry[] }>((resolve) => {
      releaseWrapped = resolve;
    });
    pluginRegistry.removeHost(USAGE_HOST_ID);
    await act(async () => {
      installUsageHost({
        listUsageReports: async () => ({ reports }),
      });
    });
    const containerWrapped = await mountCompactSidebar();
    const wrappedUsage = containerWrapped.querySelector<HTMLElement>(
      '[data-testid="sidebar-usage"]',
    )!;
    await expect
      .poll(
        () =>
          containerWrapped.querySelectorAll('[data-testid="sidebar-usage-pinned-value"]').length,
      )
      .toBeGreaterThanOrEqual(4);
    expect(wrappedUsage.getBoundingClientRect().height).toBeCloseTo(44, 0.5);
    await expect.poll(() => useUsageSummaryLines.getState().lines).toBe(2);

    // Unmount before remounting with held reports.
    for (const entry of mounted.splice(0)) {
      act(() => entry.root.unmount());
      entry.container.remove();
    }

    // Remount with held reports: loading skeleton reserves 44px and settles with 0px shift.
    pluginRegistry.removeHost(USAGE_HOST_ID);
    await act(async () => {
      installUsageHost({
        listUsageReports: () => wrappedPromise,
      });
    });
    const containerReloaded = await mountCompactSidebar();
    const reloadedUsage = containerReloaded.querySelector<HTMLElement>(
      '[data-testid="sidebar-usage"]',
    )!;
    const reloadedWorkspacesTitle = containerReloaded.querySelector<HTMLElement>(
      '[data-testid="sidebar-workspaces-section-header-title"]',
    )!;
    const loadingTop = reloadedWorkspacesTitle.getBoundingClientRect().top;
    expect(reloadedUsage.getBoundingClientRect().height).toBeCloseTo(44, 0.5);

    await act(async () => {
      releaseWrapped({ reports });
    });
    await expect.poll(() => reloadedUsage.getAttribute("aria-busy")).toBe("false");
    expect(reloadedUsage.getBoundingClientRect().height).toBeCloseTo(44, 0.5);
    expect(reloadedWorkspacesTitle.getBoundingClientRect().top).toBeCloseTo(loadingTop, 0.5);
  });

  it("omits the Usage strip cleanly when Usage in sidebar is disabled", async () => {
    pointerControl.setPointerMode("touch");
    await AsyncStorage.setItem(
      APP_SETTINGS_KEY,
      JSON.stringify({
        ...DEFAULT_CLIENT_SETTINGS,
        sidebarFooterItems: [{ key: "usage", visible: false }],
      }),
    );
    await act(async () => {
      installUsageHost({ listUsageReports: async () => ({ reports: makeUsageReports(2) }) });
    });

    const container = await mountCompactSidebar();
    await expect.poll(() => container.querySelector('[data-testid="sidebar-usage"]')).toBeNull();
    const leadingLine = container.querySelector<HTMLElement>('[data-testid="sidebar-phone-logo"]')!
      .parentElement!.parentElement!;
    const workspacesHeader = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-workspaces-section-header"]',
    )!;
    expect(workspacesHeader.getBoundingClientRect().top).toBeCloseTo(
      leadingLine.getBoundingClientRect().bottom +
        parseFloat(getComputedStyle(leadingLine).marginBottom),
      0.5,
    );
  });
});

function makeColdWorkspace(overrides: Partial<WorkspaceDescriptor> = {}): WorkspaceDescriptor {
  return {
    id: "ws-cold-1",
    projectId: "prj-cold",
    projectDisplayName: "Neutral Repo",
    projectRootPath: "/repo/neutral",
    workspaceDirectory: "/repo/neutral/ws-cold-1",
    projectKind: "git",
    workspaceKind: "worktree",
    name: "Neutral Workspace",
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
    createdAt: null,
    lastUserMessageAt: null,
    ...overrides,
  };
}

describe("Cold-start compact sidebar loading states", () => {
  const COLD_HOST_ID = "phone-cold-host";

  function renderColdCompactSidebar(options: { initialActive: boolean }) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement("div");
    container.style.cssText = "width:390px;height:844px;position:relative";
    document.body.appendChild(container);
    const root = createRoot(container);
    let setActive!: (next: boolean) => void;

    function ColdHarness() {
      const [active, updateActive] = React.useState(options.initialActive);
      setActive = updateActive;
      const layout = useShellLayout();
      return (
        <View style={FILL}>
          <RegionSlot geometry={layout.leading} testID="leading-region-slot">
            <SidebarModelProvider active={active} keyboardNavigationActive={false}>
              <LeftSidebar active={active} />
            </SidebarModelProvider>
          </RegionSlot>
        </View>
      );
    }

    act(() => {
      root.render(
        <AppProviders queryClient={queryClient} pointerSource={pointerControl.source}>
          <LayoutProviders>
            <MobilePanelsProvider>
              <ColdHarness />
            </MobilePanelsProvider>
          </LayoutProviders>
        </AppProviders>,
      );
    });
    mounted.push({ root, container });
    return { container, setActive: (next: boolean) => act(() => setActive(next)) };
  }

  it("never flashes Add project / Import session while cold-hidden startup loads hosts and restores cached pinned rows", async () => {
    pointerControl.setPointerMode("touch");
    await page.viewport(390, 844);
    await expect.poll(() => Dimensions.get("window").width).toBe(390);
    usePanelStore.getState().showMobileAgentList();
    useSidebarViewStore.setState({ hostFilters: [], projectFilters: [], groupMode: "project" });
    useSidebarCollapsedSectionsStore.setState({
      collapsedPinned: false,
      collapsedWorkspaces: false,
    });

    const store = getHostRuntimeStore() as unknown as {
      setHostsAndSync: (hosts: HostProfile[]) => void;
      markHostRegistryLoaded: () => void;
      hostRegistryLoaded: boolean;
    };
    store.hostRegistryLoaded = false;
    store.setHostsAndSync([]);

    const { container, setActive } = renderColdCompactSidebar({ initialActive: false });

    // Before AsyncStorage resolves hosts: skeleton shows, NEVER the empty-project CTA.
    await expect
      .poll(() => container.querySelector('[data-testid="sidebar-agent-list-skeleton"]'))
      .not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-project-empty-state"]')).toBeNull();

    // Host registry loads while SQLite cache read is still pending: still skeleton, never empty CTA.
    act(() => {
      store.setHostsAndSync([
        {
          serverId: COLD_HOST_ID,
          label: "Dev Box",
          appearance: defaultHostAppearance(),
          lifecycle: {},
          connections: [],
          preferredConnectionId: null,
          createdAt: "2026-12-10T00:00:00.000Z",
          updatedAt: "2026-12-10T00:00:00.000Z",
        },
      ]);
      store.markHostRegistryLoaded();
      useSessionStore.getState().initializeSession(COLD_HOST_ID, null, 1);
    });
    expect(container.querySelector('[data-testid="sidebar-agent-list-skeleton"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-project-empty-state"]')).toBeNull();

    // Replica cache commits pinned + project rows while drawer is STILL closed (active=false).
    act(() => {
      seedSessionWorkspaces(
        COLD_HOST_ID,
        new Map([
          [
            "ws-pin",
            makeColdWorkspace({
              id: "ws-pin",
              name: "Pinned Alpha",
              pinnedAt: "2026-12-10T09:00:00.000Z",
            }),
          ],
          ["ws-2", makeColdWorkspace({ id: "ws-2", name: "Workspace Beta" })],
        ]),
      );
      useSessionStore.getState().setHasWorkspaceDirectorySnapshot(COLD_HOST_ID, true);
      useSessionStore.getState().markCachedDirectoryRestored(COLD_HOST_ID);
    });

    // Even before active becomes true (during first swipe!), real pinned rows are already mounted.
    await expect
      .poll(() =>
        container.querySelector(`[data-testid="sidebar-workspace-row-${COLD_HOST_ID}:ws-pin"]`),
      )
      .not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-pinned-section"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-project-empty-state"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-agent-list-skeleton"]')).toBeNull();

    // Opening/settling the drawer keeps rows stable with zero empty flash.
    setActive(true);
    expect(
      container.querySelector(`[data-testid="sidebar-workspace-row-${COLD_HOST_ID}:ws-pin"]`),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-project-empty-state"]')).toBeNull();
  });

  it("holds skeleton on a cold empty cache while delayed, then shows Add project / Import session once confirmed genuinely empty", async () => {
    pointerControl.setPointerMode("touch");
    await page.viewport(390, 844);
    await expect.poll(() => Dimensions.get("window").width).toBe(390);
    usePanelStore.getState().showMobileAgentList();
    useSidebarViewStore.setState({ hostFilters: [], projectFilters: [], groupMode: "project" });

    const store = getHostRuntimeStore() as unknown as {
      setHostsAndSync: (hosts: HostProfile[]) => void;
      markHostRegistryLoaded: () => void;
      hostRegistryLoaded: boolean;
    };
    store.hostRegistryLoaded = false;
    store.setHostsAndSync([]);

    const { container } = renderColdCompactSidebar({ initialActive: true });

    act(() => {
      store.setHostsAndSync([
        {
          serverId: COLD_HOST_ID,
          label: "Fresh Host",
          appearance: defaultHostAppearance(),
          lifecycle: {},
          connections: [
            {
              id: "conn-fresh",
              type: "directTcp",
              endpoint: "127.0.0.1:65432",
              useTls: false,
            },
          ],
          preferredConnectionId: "conn-fresh",
          createdAt: "2026-12-10T00:00:00.000Z",
          updatedAt: "2026-12-10T00:00:00.000Z",
        },
      ]);
      store.markHostRegistryLoaded();
      useSessionStore.getState().initializeSession(COLD_HOST_ID, null, 1);
      // Cache miss: local read settled with no snapshot while connection is still pending.
      useSessionStore.getState().markCachedDirectoryRestored(COLD_HOST_ID);
    });

    // While live fetch is delayed: skeleton stays visible, never claims emptiness.
    await expect
      .poll(() => container.querySelector('[data-testid="sidebar-agent-list-skeleton"]'))
      .not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-project-empty-state"]')).toBeNull();

    // Live fetch settles with genuinely zero projects/workspaces: empty state renders truthfully.
    act(() => {
      useSessionStore.getState().setHasHydratedWorkspaces(COLD_HOST_ID, true);
    });

    await expect
      .poll(() => container.querySelector('[data-testid="sidebar-project-empty-state"]'))
      .not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-agent-list-skeleton"]')).toBeNull();
  });

  it("holds skeleton across persisted hostFilters on cold start while keeping Hosts reachable, then renders rows once hydrated", async () => {
    pointerControl.setPointerMode("touch");
    await page.viewport(390, 844);
    await expect.poll(() => Dimensions.get("window").width).toBe(390);
    usePanelStore.getState().showMobileAgentList();
    useSidebarViewStore.setState({
      hostFilters: [COLD_HOST_ID],
      projectFilters: [],
      groupMode: "project",
    });

    const store = getHostRuntimeStore() as unknown as {
      setHostsAndSync: (hosts: HostProfile[]) => void;
      markHostRegistryLoaded: () => void;
      hostRegistryLoaded: boolean;
    };
    store.hostRegistryLoaded = false;
    store.setHostsAndSync([]);

    const { container } = renderColdCompactSidebar({ initialActive: true });

    // Even with a persisted hostFilter, cold start before host registry + cache read shows skeleton, never empty CTA.
    await expect
      .poll(() => container.querySelector('[data-testid="sidebar-agent-list-skeleton"]'))
      .not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-project-empty-state"]')).toBeNull();

    // Host loads with a cache miss: keeps skeleton (never flashes empty CTA) and keeps the existing Hosts trigger mounted.
    act(() => {
      store.setHostsAndSync([
        {
          serverId: COLD_HOST_ID,
          label: "Offline Host",
          appearance: defaultHostAppearance(),
          lifecycle: {},
          connections: [],
          preferredConnectionId: null,
          createdAt: "2026-12-10T00:00:00.000Z",
          updatedAt: "2026-12-10T00:00:00.000Z",
        },
      ]);
      store.markHostRegistryLoaded();
      useSessionStore.getState().initializeSession(COLD_HOST_ID, null, 1);
      useSessionStore.getState().markCachedDirectoryRestored(COLD_HOST_ID);
    });

    await expect
      .poll(() => container.querySelector('[data-testid="sidebar-agent-list-skeleton"]'))
      .not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-hosts-trigger"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-project-empty-state"]')).toBeNull();

    // Once the host reconnects and hydrates, skeleton transitions directly to real rows in-place.
    act(() => {
      seedSessionWorkspaces(
        COLD_HOST_ID,
        new Map([["ws-live", makeColdWorkspace({ id: "ws-live", name: "Reconnected WS" })]]),
      );
      useSessionStore.getState().setHasHydratedWorkspaces(COLD_HOST_ID, true);
    });

    await expect
      .poll(() =>
        container.querySelector(`[data-testid="sidebar-workspace-row-${COLD_HOST_ID}:ws-live"]`),
      )
      .not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-agent-list-skeleton"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-project-empty-state"]')).toBeNull();
  });
});
