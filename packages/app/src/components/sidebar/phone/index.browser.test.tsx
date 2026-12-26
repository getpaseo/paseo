import type { UsageReportEntry } from "@getpaseo/protocol/messages";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import { SheetHostScope } from "@/components/ui/isolated-bottom-sheet-modal";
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
import { getHostRuntimeStore, type HostRuntimeSnapshot } from "@/runtime/host-runtime";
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
import type { ShellIntent, ViewportSnapshot } from "@/shell-layout/types";
import { CompactViewportContext, ViewportContext } from "@/shell-layout/viewport-context";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { VerticalBarSlotHost, type WindowLayout } from "@/window-layout";
import { WindowLayoutContext } from "@/window-layout/context";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import { useUsageSummaryLines } from "@/usage/summary-lines";
import { WindowChromeProvider } from "@/utils/desktop-window";
import { catalogFixture } from "@/plugins/catalog-fixture";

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

const HIDDEN_CHROME_INTENT: ShellIntent = {
  ...COMPACT_INTENT,
  chromeEnabled: false,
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
  pluginRegistry.removeHost(PLUGIN_HOST_ID);
  pluginRegistry.removeHost(USAGE_HOST_ID);
  const store = getHostRuntimeStore() as unknown as TestHostRuntimeStore;
  store.hostRegistryLoaded = false;
  store.setHostsAndSync([]);
  act(() => {
    useSessionStore.setState({ sessions: {} });
    useSidebarViewStore.setState({ hostFilters: [], projectFilters: [], groupMode: "project" });
    useSidebarCollapsedSectionsStore.setState({ collapsedWorkspaces: false });
    useUsageSummaryLines.setState({ lines: 1 });
  });
  await AsyncStorage.clear();
});

const USAGE_HOST_ID = "phone-usage-host";

interface TestHostRuntimeController {
  stop: () => Promise<void>;
  updateSnapshot: (
    patch: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
  ) => void;
}

interface TestHostRuntimeStore {
  hostRegistryLoaded: boolean;
  setHostsAndSync: (hosts: HostProfile[]) => void;
  markHostRegistryLoaded: () => void;
  controllers: Map<string, TestHostRuntimeController>;
}

async function installFakeOnlineHost(serverId: string, client: DaemonClient): Promise<void> {
  const store = getHostRuntimeStore() as unknown as TestHostRuntimeStore;
  // Clear any prior host so reinstalling in the same test starts fresh, then stop the
  // new controller's probe loop before poking `updateSnapshot` with `connections: []`.
  store.setHostsAndSync([]);
  store.setHostsAndSync([
    {
      serverId,
      label: serverId,
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [],
      preferredConnectionId: null,
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
    },
  ]);
  store.markHostRegistryLoaded();
  const controller = store.controllers.get(serverId);
  if (!controller) throw new Error(`Missing controller for ${serverId}`);
  await controller.stop();
  controller.updateSnapshot({ client, connectionStatus: "online" });
}

async function installUsageHost(options: {
  listUsageReports: () => Promise<{ reports: UsageReportEntry[] }>;
  withHeaderPlugin?: boolean;
}) {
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
  await installFakeOnlineHost(USAGE_HOST_ID, client);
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
        catalogFixture({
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
        }),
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

async function installPluginSidebarView() {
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
  await installFakeOnlineHost(PLUGIN_HOST_ID, client);
  useSessionStore.getState().initializeSession(PLUGIN_HOST_ID, client, 1);
  useSessionStore.getState().setHasHydratedWorkspaces(PLUGIN_HOST_ID, true);
  pluginExecutionApprovals.setDecision(PLUGIN_HOST_ID, PLUGIN_ID, "approved");
  pluginRegistry.installCatalog(
    PLUGIN_HOST_ID,
    [
      catalogFixture({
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
      }),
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
  it("renders the top-right inline capsule, keeps pointer close accessible, and removes close on touch", async () => {
    const container = await mountCompactSidebar();

    const logoSlot = container.querySelector<HTMLElement>('[data-testid="sidebar-phone-logo"]')!;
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

    expect(logoSlot).not.toBeNull();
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

    // 2. Switching to touch mode removes the close button completely while keeping Filter and Hosts.
    act(() => {
      pointerControl.setPointerMode("touch");
    });

    await expect.poll(() => container.querySelector('[data-testid="sidebar-close"]')).toBeNull();
    expect(topCapsule.contains(filterButton)).toBe(true);
    expect(topCapsule.contains(hostsButton)).toBe(true);
  });

  it("omits ListFilter from the top capsule when a plugin replaces the sidebar view, collapsing to [Server] on touch and [Server | ×] on narrow pointer", async () => {
    await act(async () => {
      await installPluginSidebarView();
    });
    const container = await mountCompactSidebar();

    // Default sidebar view renders [ListFilter | Server | ×] in pointer mode.
    expect(
      container.querySelector('[data-testid="sidebar-display-preferences-menu"]'),
    ).not.toBeNull();

    // Switch to the plugin sidebar view: ListFilter disappears, leaving [Server | ×] on narrow pointer.
    await act(async () => {
      await defaultSidebarViewSelectionStore.setSelection(`${PLUGIN_ID}/custom`);
    });
    await expect
      .poll(() => container.querySelector('[data-testid="phone-custom-plugin-view"]'))
      .not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-display-preferences-menu"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-hosts-trigger"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-close"]')).not.toBeNull();

    // Switch to touch: × disappears too, collapsing cleanly to [Server].
    act(() => {
      pointerControl.setPointerMode("touch");
    });
    await expect.poll(() => container.querySelector('[data-testid="sidebar-close"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-display-preferences-menu"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-hosts-trigger"]')).not.toBeNull();

    // Restoring default sidebar view brings ListFilter back.
    await act(async () => {
      await defaultSidebarViewSelectionStore.setSelection("default");
    });
    await expect
      .poll(() => container.querySelector('[data-testid="sidebar-display-preferences-menu"]'))
      .not.toBeNull();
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
  it("constrains scrolling plugin lists above floating controls and keeps the last row tappable", async () => {
    pointerControl.setPointerMode("touch");
    await act(async () => {
      await installPluginSidebarView();
    });
    const container = await mountCompactSidebar();

    await act(async () => {
      await defaultSidebarViewSelectionStore.setSelection(`${PLUGIN_ID}/scrolling-list`);
    });
    await expect
      .poll(() => container.querySelector('[data-testid="plugin-scroll-last-row"]'))
      .not.toBeNull();

    const scrollView = container.querySelector<HTMLElement>('[data-testid="plugin-scroll-view"]')!;
    await act(async () => {
      scrollView.scrollTop = scrollView.scrollHeight;
    });

    const lastRow = page.getByTestId("plugin-scroll-last-row");
    await lastRow.click();
    await expect.element(lastRow).toHaveTextContent("Last row (1)");
  });

  it("keeps bottom-pinned plugin bars tappable above floating controls and restores stock Workspaces view", async () => {
    pointerControl.setPointerMode("touch");
    await act(async () => {
      await installPluginSidebarView();
    });
    const container = await mountCompactSidebar();

    expect(container.querySelector('[data-testid="sidebar-floating-bar"]')).not.toBeNull();

    // Switch to plugin view with a bottom-pinned bar.
    await act(async () => {
      await defaultSidebarViewSelectionStore.setSelection(`${PLUGIN_ID}/pinned-bar`);
    });
    await expect
      .poll(() => container.querySelector('[data-testid="plugin-pinned-bar"]'))
      .not.toBeNull();

    const pinnedCta = page.getByTestId("plugin-pinned-cta");
    await pinnedCta.click();
    await expect.element(pinnedCta).toHaveTextContent("Archive (1)");

    // Restoring default Workspaces unmounts the plugin pinned bar.
    await act(async () => {
      await defaultSidebarViewSelectionStore.setSelection("default");
    });
    await expect
      .poll(() => container.querySelector('[data-testid="plugin-pinned-bar"]'))
      .toBeNull();
    expect(container.querySelector('[data-testid="sidebar-floating-bar"]')).not.toBeNull();
  });

  it("leaves desktop plugin sidebar views without floating controls", async () => {
    await act(async () => {
      await installPluginSidebarView();
    });
    const container = await mountDesktopSidebar();
    await act(async () => {
      await defaultSidebarViewSelectionStore.setSelection(`${PLUGIN_ID}/pinned-bar`);
    });
    await expect
      .poll(() => container.querySelector('[data-testid="plugin-sidebar-view"]'))
      .not.toBeNull();

    expect(container.querySelector('[data-testid="sidebar-floating-controls"]')).toBeNull();
  });
});

describe("Phone sidebar usage strip", () => {
  it("mounts right after the logo row, settles from loading skeleton to pinned values, and opens Usage on tap", async () => {
    pointerControl.setPointerMode("touch");
    let releaseReports!: (result: { reports: UsageReportEntry[] }) => void;
    const currentResult = new Promise<{ reports: UsageReportEntry[] }>((resolve) => {
      releaseReports = resolve;
    });
    await act(async () => {
      await installUsageHost({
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

    expect(logo.compareDocumentPosition(usage) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(
      usage.compareDocumentPosition(pluginsHeader) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    expect(
      pluginsHeader.compareDocumentPosition(workspacesTitle) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);

    // Resolve with 2 providers (1-line summary): skeleton clears and pinned values appear.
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
    expect(container.querySelector('[data-testid="sidebar-usage-source"]')).not.toBeNull();

    // Tapping the Usage strip on phone opens the Usage modal sheet (registers the dialog overlay).
    expect(hasActiveOverlay()).toBe(false);
    await page.getByTestId("sidebar-usage").click();
    await expect.poll(() => hasActiveOverlay()).toBe(true);
    expect(getTopOverlayLayer()).toBeGreaterThanOrEqual(20);
  });

  it("renders entry label for 0 providers and remembers multi-line summary state across reloads", async () => {
    pointerControl.setPointerMode("touch");
    let reports: UsageReportEntry[] = [];
    await act(async () => {
      await installUsageHost({
        listUsageReports: async () => ({ reports }),
      });
    });

    const container = await mountCompactSidebar();
    const usage = container.querySelector<HTMLElement>('[data-testid="sidebar-usage"]')!;
    await expect.poll(() => usage.getAttribute("aria-busy")).toBe("false");
    expect(usage.textContent).toContain("Usage");

    // Unmount first instance before testing wrapped multi-provider state.
    for (const entry of mounted.splice(0)) {
      act(() => entry.root.unmount());
      entry.container.remove();
    }

    // Now simulate 6 providers wrapping onto two lines and verify the remembered line count persists.
    reports = makeUsageReports(6);
    let releaseWrapped!: (result: { reports: UsageReportEntry[] }) => void;
    const wrappedPromise = new Promise<{ reports: UsageReportEntry[] }>((resolve) => {
      releaseWrapped = resolve;
    });
    pluginRegistry.removeHost(USAGE_HOST_ID);
    await act(async () => {
      await installUsageHost({
        listUsageReports: async () => ({ reports }),
      });
    });
    const containerWrapped = await mountCompactSidebar();
    await expect
      .poll(
        () =>
          containerWrapped.querySelectorAll('[data-testid="sidebar-usage-pinned-value"]').length,
      )
      .toBeGreaterThanOrEqual(4);
    await expect.poll(() => useUsageSummaryLines.getState().lines).toBe(2);

    // Unmount before remounting with held reports.
    for (const entry of mounted.splice(0)) {
      act(() => entry.root.unmount());
      entry.container.remove();
    }

    // Remount with held reports: loading skeleton renders, then settles cleanly.
    pluginRegistry.removeHost(USAGE_HOST_ID);
    await act(async () => {
      await installUsageHost({
        listUsageReports: () => wrappedPromise,
      });
    });
    const containerReloaded = await mountCompactSidebar();
    const reloadedUsage = containerReloaded.querySelector<HTMLElement>(
      '[data-testid="sidebar-usage"]',
    )!;
    expect(useUsageSummaryLines.getState().lines).toBe(2);
    expect(reloadedUsage.getAttribute("aria-busy")).toBe("true");
    expect(reloadedUsage.querySelector('[data-testid="sidebar-usage-skeleton"]')).not.toBeNull();

    await act(async () => {
      releaseWrapped({ reports });
    });
    await expect.poll(() => reloadedUsage.getAttribute("aria-busy")).toBe("false");
    expect(reloadedUsage.querySelector('[data-testid="sidebar-usage-skeleton"]')).toBeNull();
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
      await installUsageHost({ listUsageReports: async () => ({ reports: makeUsageReports(2) }) });
    });

    const container = await mountCompactSidebar();
    await expect.poll(() => container.querySelector('[data-testid="sidebar-usage"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="sidebar-workspaces-section-header"]'),
    ).not.toBeNull();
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

const DUO_FOLDED_PORTRAIT_LAYOUT: WindowLayout = {
  bounds: { x: 0, y: 0, width: 466, height: 678 },
  verticalBarEdge: "trailing",
  verticalBar: { x: 396, y: 174, width: 44, height: 470 },
  topBar: { x: 2.33, y: 26, width: 379.67, height: 44 },
  bottomClearance: 26,
  divisions: [],
};

const DUO_FOLDED_LANDSCAPE_LAYOUT: WindowLayout = {
  bounds: { x: 0, y: 0, width: 678, height: 466 },
  verticalBarEdge: "leading",
  verticalBar: { x: 26, y: 82, width: 44, height: 350 },
  topBar: { x: 84, y: 26, width: 576.67, height: 44 },
  bottomClearance: 26,
  divisions: [],
};

const DUO_PORTRAIT_SIZE = { width: 466, height: 678 } as const;
const DUO_LANDSCAPE_SIZE = { width: 678, height: 466 } as const;
const DUO_PORTRAIT_FILL = { flex: 1, width: 466, height: 678, position: "relative" } as const;
const DUO_LANDSCAPE_FILL = { flex: 1, width: 678, height: 466, position: "relative" } as const;

function makeDuoSnapshot(layout: WindowLayout): ViewportSnapshot {
  const isLeading = layout.verticalBarEdge === "leading";
  const isTrailing = layout.verticalBarEdge === "trailing";
  return {
    width: layout.bounds.width,
    height: layout.bounds.height,
    safeArea: {
      top: 26,
      left: isLeading ? 84 : 0,
      right: isTrailing ? 84 : 0,
      bottom: 26,
    },
    topBand: null,
    divisions: [],
    verticalBarEdge: layout.verticalBarEdge,
    verticalBar: layout.verticalBar,
    occlusions: [],
    fontScale: 1,
    windowLayout: layout,
  };
}

function DuoViewportProviders({
  snapshot,
  layout,
  intent = COMPACT_INTENT,
  children,
}: {
  snapshot: ViewportSnapshot;
  layout: WindowLayout;
  intent?: ShellIntent;
  children: ReactNode;
}) {
  return (
    <ViewportContext.Provider value={snapshot}>
      <CompactViewportContext.Provider value={true}>
        <WindowLayoutContext.Provider value={layout}>
          <WindowChromeProvider>
            <ShellLayoutProvider intent={intent}>
              <MobilePanelsProvider>{children}</MobilePanelsProvider>
            </ShellLayoutProvider>
          </WindowChromeProvider>
        </WindowLayoutContext.Provider>
      </CompactViewportContext.Provider>
    </ViewportContext.Provider>
  );
}

function DuoLayoutProviders({
  snapshot,
  layout,
  intent,
  children,
}: {
  snapshot: ViewportSnapshot;
  layout: WindowLayout;
  intent?: ShellIntent;
  children: ReactNode;
}) {
  return (
    <AddHostProvider>
      <SidebarCalloutProvider>
        <PortalProvider>
          <DuoViewportProviders snapshot={snapshot} layout={layout} intent={intent}>
            <BottomSheetModalProvider>{children}</BottomSheetModalProvider>
          </DuoViewportProviders>
        </PortalProvider>
      </SidebarCalloutProvider>
    </AddHostProvider>
  );
}

function DuoRootProviders({
  queryClient,
  snapshot,
  rootStyle,
  children,
}: {
  queryClient: QueryClient;
  snapshot: ViewportSnapshot;
  rootStyle: { readonly width: number; readonly height: number };
  children: ReactNode;
}) {
  return (
    <PointerCapabilitiesProvider value={pointerControl.source}>
      <GestureHandlerRootView style={rootStyle}>
        <SafeAreaInsetsContext.Provider value={snapshot.safeArea}>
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

async function mountDuoCompactSidebar(options: {
  layout: WindowLayout;
  initialActive?: boolean;
  initialPresentedPanel?: "agent" | "agent-list";
}) {
  const {
    layout,
    initialActive = true,
    initialPresentedPanel = initialActive ? "agent-list" : "agent",
  } = options;
  pointerControl.setPointerMode("touch");
  const store = getHostRuntimeStore() as unknown as { markHostRegistryLoaded: () => void };
  store.markHostRegistryLoaded();
  await page.viewport(layout.bounds.width, layout.bounds.height);
  if (initialPresentedPanel === "agent-list") {
    usePanelStore.getState().showMobileAgentList();
  } else {
    usePanelStore.getState().showMobileAgent();
  }
  useSidebarViewStore.setState({ hostFilters: [], projectFilters: [], groupMode: "project" });
  useSidebarCollapsedSectionsStore.setState({ collapsedWorkspaces: false });

  const snapshot = makeDuoSnapshot(layout);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  container.style.cssText = `position:fixed;top:0;left:0;width:${layout.bounds.width}px;height:${layout.bounds.height}px`;
  document.body.appendChild(container);
  const root = createRoot(container);
  const isLandscape = layout === DUO_FOLDED_LANDSCAPE_LAYOUT;
  const rootSizeStyle = isLandscape ? DUO_LANDSCAPE_SIZE : DUO_PORTRAIT_SIZE;
  const harnessFillStyle = isLandscape ? DUO_LANDSCAPE_FILL : DUO_PORTRAIT_FILL;
  let setActive!: (next: boolean) => void;
  let setChromeHidden!: (hidden: boolean) => void;

  function DuoHarness() {
    const [active, updateActive] = React.useState(initialActive);
    setActive = updateActive;
    const shell = useShellLayout();
    return (
      <SheetHostScope enabled>
        <View style={harnessFillStyle}>
          <RegionSlot geometry={shell.leading} testID="leading-region-slot">
            <SidebarModelProvider active={active} keyboardNavigationActive={false}>
              <LeftSidebar active={active} />
            </SidebarModelProvider>
          </RegionSlot>
          <VerticalBarSlotHost />
          <PortalHost name="bottom-sheet" />
        </View>
      </SheetHostScope>
    );
  }

  function DuoRootHost() {
    const [chromeHidden, updateChromeHidden] = React.useState(false);
    setChromeHidden = updateChromeHidden;
    return (
      <DuoLayoutProviders
        snapshot={snapshot}
        layout={layout}
        intent={chromeHidden ? HIDDEN_CHROME_INTENT : COMPACT_INTENT}
      >
        <DuoHarness />
      </DuoLayoutProviders>
    );
  }

  act(() => {
    root.render(
      <DuoRootProviders queryClient={queryClient} snapshot={snapshot} rootStyle={rootSizeStyle}>
        <DuoRootHost />
      </DuoRootProviders>,
    );
  });
  mounted.push({ root, container });
  if (initialActive) {
    await expect
      .poll(() => container.querySelector('[data-testid="sidebar-phone-logo"]') !== null)
      .toBe(true);
  }
  return {
    container,
    setActive: (next: boolean) => act(() => setActive(next)),
    setChromeHidden: (hidden: boolean) => act(() => setChromeHidden(hidden)),
  };
}

function seedDuoLauncherCombo() {
  const serverId = "duo-launcher-host";
  const now = new Date("2026-12-26T10:00:00.000Z");
  const store = getHostRuntimeStore() as unknown as TestHostRuntimeStore;
  store.setHostsAndSync([
    {
      serverId,
      label: "Duo Host",
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [],
      preferredConnectionId: null,
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
    },
  ]);
  store.markHostRegistryLoaded();
  const session = useSessionStore.getState();
  session.initializeSession(serverId, null, 0);
  session.setProjects(serverId, [
    {
      projectId: "p-paseo",
      projectDisplayName: "paseo",
      projectCustomName: null,
      projectRootPath: "/dev/paseo",
      projectKind: "git",
    },
  ]);
  seedSessionWorkspaces(
    serverId,
    new Map([
      [
        "ws-1",
        makeColdWorkspace({
          id: "ws-1",
          projectId: "p-paseo",
          projectDisplayName: "paseo",
          projectRootPath: "/dev/paseo",
          name: "Duo Workspace",
          createdAt: now,
          lastUserMessageAt: now,
        }),
      ],
    ]),
  );
  session.setHasHydratedWorkspaces(serverId, true);
}

describe("Folded iPhone Duo phone sidebar in VerticalBarSlot", () => {
  it("mounts all 3 bottom groups in trailing VerticalBarSlot on folded portrait, removes horizontal floating bars, and projects scrub pills left into contentArea", async () => {
    seedDuoLauncherCombo();
    const { container } = await mountDuoCompactSidebar({ layout: DUO_FOLDED_PORTRAIT_LAYOUT });

    // No horizontal top capsule or bottom floating bar covering workspace rows.
    expect(container.querySelector('[data-testid="sidebar-phone-top-capsule"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-floating-bar"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-floating-controls"]')).toBeNull();

    // VerticalBarSlot is mounted on the trailing column (x=394..442) with no top navigation button.
    const barSlot = container.querySelector<HTMLElement>('[data-testid="vertical-bar-slot"]')!;
    expect(barSlot).not.toBeNull();
    expect(container.querySelector('[data-testid="vertical-bar-navigation"]')).toBeNull();
    const barRect = barSlot.getBoundingClientRect();
    expect([Math.round(barRect.left), Math.round(barRect.width)]).toEqual([394, 48]);

    // All 3 groups sit inside VerticalBarSlot stacked top-to-bottom:
    // 1. [Display, Hosts]  2. [Search, Settings, More]  3. [+]
    const displayBtn = barSlot.querySelector<HTMLElement>(
      '[data-testid="sidebar-display-preferences-menu"]',
    )!;
    const hostsBtn = barSlot.querySelector<HTMLElement>('[data-testid="sidebar-hosts-trigger"]')!;
    const searchBtn = barSlot.querySelector<HTMLElement>('[data-testid="sidebar-search"]')!;
    const settingsBtn = barSlot.querySelector<HTMLElement>('[data-testid="sidebar-settings"]')!;
    const moreBtn = barSlot.querySelector<HTMLElement>('[data-testid="sidebar-more"]')!;
    const plusBtn = barSlot.querySelector<HTMLElement>(
      '[data-testid="sidebar-global-new-workspace"]',
    )!;
    for (const btn of [displayBtn, hostsBtn, searchBtn, settingsBtn, moreBtn, plusBtn]) {
      expect(btn).not.toBeNull();
    }
    const tops = [displayBtn, hostsBtn, searchBtn, settingsBtn, moreBtn, plusBtn].map(
      (el) => el.getBoundingClientRect().top,
    );
    for (let i = 1; i < tops.length; i++) {
      expect(tops[i]!).toBeGreaterThan(tops[i - 1]!);
    }
    const bottomGroups = barSlot.querySelector<HTMLElement>(
      '[data-testid="vertical-bar-bottom-groups"]',
    )!;
    expect(Math.round(bottomGroups.getBoundingClientRect().bottom)).toBe(644);

    // Top row logo sits at y=26..70 (centred on y=48).
    const logoRect = container
      .querySelector<HTMLElement>('[data-testid="sidebar-phone-logo"]')!
      .getBoundingClientRect();
    const logoCenterY = (logoRect.top + logoRect.bottom) / 2;
    expect(Math.abs(logoCenterY - 48)).toBeLessThanOrEqual(2);

    // Scrub pill stack projects left strictly inside contentArea (x <= 382, clear of system column).
    const pillStack = container.querySelector<HTMLElement>('[data-testid="floating-pill-stack"]')!;
    expect(pillStack).not.toBeNull();
    const pillStackRect = pillStack.getBoundingClientRect();
    expect(Math.round(pillStackRect.right)).toBeLessThanOrEqual(382);
    expect(Math.round(pillStackRect.right)).toBe(366);

    // Triggers mounted inside VerticalBarSlot open cleanly through bridged sidebar contexts.
    await page.getByTestId("sidebar-more").click();
    await expect
      .poll(() =>
        container.querySelector('[data-testid="sidebar-more"]')?.getAttribute("aria-expanded"),
      )
      .toBe("true");
  });

  it("mounts all 3 bottom groups in leading VerticalBarSlot on folded landscape and projects scrub pills right into contentArea", async () => {
    seedDuoLauncherCombo();
    const { container } = await mountDuoCompactSidebar({ layout: DUO_FOLDED_LANDSCAPE_LAYOUT });

    expect(container.querySelector('[data-testid="sidebar-phone-top-capsule"]')).toBeNull();
    expect(container.querySelector('[data-testid="sidebar-floating-bar"]')).toBeNull();
    expect(container.querySelector('[data-testid="vertical-bar-navigation"]')).toBeNull();

    const barSlot = container.querySelector<HTMLElement>('[data-testid="vertical-bar-slot"]')!;
    expect(barSlot).not.toBeNull();
    const barRect = barSlot.getBoundingClientRect();
    expect([Math.round(barRect.left), Math.round(barRect.width)]).toEqual([24, 48]);

    expect(
      barSlot.querySelector('[data-testid="sidebar-display-preferences-menu"]'),
    ).not.toBeNull();
    expect(barSlot.querySelector('[data-testid="sidebar-hosts-trigger"]')).not.toBeNull();
    expect(barSlot.querySelector('[data-testid="sidebar-search"]')).not.toBeNull();
    expect(barSlot.querySelector('[data-testid="sidebar-settings"]')).not.toBeNull();
    expect(barSlot.querySelector('[data-testid="sidebar-more"]')).not.toBeNull();
    expect(barSlot.querySelector('[data-testid="sidebar-global-new-workspace"]')).not.toBeNull();

    // Scrub pill stack projects right strictly inside contentArea (x >= 84, clear of leading system column).
    const pillStack = container.querySelector<HTMLElement>('[data-testid="floating-pill-stack"]')!;
    expect(pillStack).not.toBeNull();
    const pillStackRect = pillStack.getBoundingClientRect();
    expect(Math.round(pillStackRect.left)).toBeGreaterThanOrEqual(84);
    expect(Math.round(pillStackRect.left)).toBe(100);
  });

  it("defers in-drawer phone chrome off a closed fold commit, warms it on idle for swipes, and keeps VerticalBarSlot unmounted until open", async () => {
    const idleCallbacks: Array<() => void> = [];
    const origRequestIdle = globalThis.requestIdleCallback;
    const origCancelIdle = globalThis.cancelIdleCallback;
    globalThis.requestIdleCallback = ((cb: IdleRequestCallback) => {
      idleCallbacks.push(() => cb({ didTimeout: false, timeRemaining: () => 50 }));
      return idleCallbacks.length;
    }) as typeof requestIdleCallback;
    globalThis.cancelIdleCallback = (() => {}) as typeof cancelIdleCallback;

    try {
      const { container, setActive, setChromeHidden } = await mountDuoCompactSidebar({
        layout: DUO_FOLDED_PORTRAIT_LAYOUT,
        initialActive: false,
      });

      // Synchronous fold commit with closed drawer mounts zero phone top chrome, floating controls,
      // or VerticalBarSlot.
      expect(container.querySelector('[data-testid="sidebar-phone-logo"]')).toBeNull();
      expect(container.querySelector('[data-testid="sidebar-floating-controls"]')).toBeNull();
      expect(container.querySelector('[data-testid="vertical-bar-slot"]')).toBeNull();

      // Once idle fires while still closed, in-drawer header warms up so an interactive edge swipe
      // slides the complete drawer without a post-settle row jump, while VerticalBarSlot stays unmounted.
      expect(idleCallbacks.length).toBeGreaterThan(0);
      act(() => {
        for (const cb of idleCallbacks.splice(0)) cb();
      });
      expect(container.querySelector('[data-testid="sidebar-phone-logo"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="vertical-bar-slot"]')).toBeNull();

      // Presenting the sidebar mounts VerticalBarSlot immediately.
      act(() => {
        usePanelStore.getState().showMobileAgentList();
      });
      setActive(true);
      await expect
        .poll(() => container.querySelector('[data-testid="vertical-bar-slot"]'))
        .not.toBeNull();
      expect(
        container.querySelector('[data-testid="sidebar-global-new-workspace"]'),
      ).not.toBeNull();

      // Navigating to a chrome-hidden route unmounts the sidebar VerticalBarSlot immediately
      // and reconciles the overlay closed so it never collides with a chrome-hidden screen's bar.
      setChromeHidden(true);
      setActive(false);
      await expect
        .poll(() => container.querySelector('[data-testid="vertical-bar-slot"]'))
        .toBeNull();
      setChromeHidden(false);
      expect(container.querySelector('[data-testid="vertical-bar-slot"]')).toBeNull();

      // Re-opening and closing the sidebar mounts/unmounts VerticalBarSlot while keeping in-drawer chrome warm.
      act(() => {
        usePanelStore.getState().showMobileAgentList();
      });
      setActive(true);
      await expect
        .poll(() => container.querySelector('[data-testid="vertical-bar-slot"]'))
        .not.toBeNull();
      act(() => {
        usePanelStore.getState().showMobileAgent();
      });
      setActive(false);
      await expect
        .poll(() => container.querySelector('[data-testid="vertical-bar-slot"]'))
        .toBeNull();
      expect(container.querySelector('[data-testid="sidebar-phone-logo"]')).not.toBeNull();
    } finally {
      globalThis.requestIdleCallback = origRequestIdle;
      globalThis.cancelIdleCallback = origCancelIdle;
    }
  });

  it("keeps regular phone header and floating controls present during a slow swipe before settle", async () => {
    const idleCallbacks: Array<() => void> = [];
    const origRequestIdle = globalThis.requestIdleCallback;
    const origCancelIdle = globalThis.cancelIdleCallback;
    globalThis.requestIdleCallback = ((cb: IdleRequestCallback) => {
      idleCallbacks.push(() => cb({ didTimeout: false, timeRemaining: () => 50 }));
      return idleCallbacks.length;
    }) as typeof requestIdleCallback;
    globalThis.cancelIdleCallback = (() => {}) as typeof cancelIdleCallback;

    const REGULAR_PHONE_LAYOUT: WindowLayout = {
      bounds: { x: 0, y: 0, width: 390, height: 844 },
      verticalBarEdge: "none",
      verticalBar: null,
      divisions: [],
    };
    try {
      const { container } = await mountDuoCompactSidebar({
        layout: REGULAR_PHONE_LAYOUT,
        initialActive: false,
      });

      // Closed fold commit skips mounting phone chrome synchronously.
      expect(container.querySelector('[data-testid="sidebar-phone-logo"]')).toBeNull();
      expect(container.querySelector('[data-testid="sidebar-floating-controls"]')).toBeNull();

      // After idle (before any swipe begins, while active is still false), both top chrome and
      // floating controls are present in the offscreen drawer so swiping reveals them immediately.
      act(() => {
        for (const cb of idleCallbacks.splice(0)) cb();
      });
      expect(container.querySelector('[data-testid="sidebar-phone-logo"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="sidebar-phone-top-capsule"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="sidebar-floating-controls"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="vertical-bar-slot"]')).toBeNull();
    } finally {
      globalThis.requestIdleCallback = origRequestIdle;
      globalThis.cancelIdleCallback = origCancelIdle;
    }
  });
});
