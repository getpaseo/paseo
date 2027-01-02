import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarListBottomInsetsProvider } from "@/components/sidebar/sidebar-list-scroll";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import { defaultHostAppearance } from "@/hosts/appearance";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import type { HostProfile } from "@/types/host-connection";
import { pluginExecutionApprovals } from "../execution-approval";
import { pluginRegistry } from "../registry";
import { SidebarViewSlot } from "./index";
import { defaultSidebarViewSelectionStore } from "./selection";
import { catalogFixture } from "@/plugins/catalog-fixture";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => vi.stubGlobal("React", React));

const HOST_ID = "sidebar-view-cold-start-host";
const OFFLINE_HOST_ID = "sidebar-view-cold-start-offline-host";
const PLUGIN_ID = "sidebar-view-cold-start-plugin";
const SLOT_BOUNDS = { flex: 1, width: 320, height: 400 } as const;
const noop = () => {};

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
let defaultRenders = 0;

function seedConfiguredHosts(serverIds: readonly string[], loaded = true) {
  const store = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (hosts: HostProfile[]) => void;
    markHostRegistryLoaded: () => void;
    hostRegistryLoaded: boolean;
  };
  store.hostRegistryLoaded = loaded;
  store.setHostsAndSync(
    serverIds.map((serverId) => ({
      serverId,
      label: serverId,
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [],
      preferredConnectionId: null,
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
    })),
  );
  if (loaded) store.markHostRegistryLoaded();
}

function setHostRuntimeSnapshot(
  serverId: string,
  patch: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
) {
  const controllers = (
    getHostRuntimeStore() as unknown as {
      controllers: Map<string, HostRuntimeController>;
    }
  ).controllers;
  const controller = controllers.get(serverId);
  if (!controller) throw new Error(`Missing controller for ${serverId}`);
  (
    controller as unknown as {
      updateSnapshot: (
        patch: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
      ) => void;
    }
  ).updateSnapshot(patch);
}

function createFakeClient() {
  const client = new DaemonClient({
    url: "ws://127.0.0.1:1",
    clientId: "sidebar-view-cold-start-test",
    reconnect: { enabled: false },
  });
  Object.assign(client, {
    observeEvents: () => ({
      ready: Promise.resolve({ subscriptionId: "events" }),
      subscribe: () => noop,
      release: async () => undefined,
    }),
  });
  return client;
}

function DefaultSidebar() {
  defaultRenders += 1;
  return <Text testID="default-sidebar">Default sidebar</Text>;
}

function SidebarHarness() {
  const fallback = useMemo(() => <DefaultSidebar />, []);
  return <SidebarViewSlot dismiss={noop}>{fallback}</SidebarViewSlot>;
}

afterEach(async () => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  defaultRenders = 0;
  queryClient.clear();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await AsyncStorage.clear();
  seedConfiguredHosts([], false);
  pluginRegistry.removeHost(HOST_ID);
  pluginRegistry.removeHost(OFFLINE_HOST_ID);
});

describe("SidebarViewSlot cold-start skeleton", () => {
  it("holds the sidebar skeleton while catalogs are loading and switches directly to the plugin view once ready", async () => {
    seedConfiguredHosts([HOST_ID]);
    setHostRuntimeSnapshot(HOST_ID, {
      connectionStatus: "connecting",
      hasEverSettledConnection: false,
    });
    pluginRegistry.setCatalogStatus(HOST_ID, "loading");
    await AsyncStorage.setItem("sidebar.view", `${PLUGIN_ID}/workspaces`);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <CoreRegistriesProvider>
            <ToastProvider>
              <SidebarHarness />
            </ToastProvider>
          </CoreRegistriesProvider>
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector('[data-testid="sidebar-agent-list-skeleton"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="default-sidebar"]')).toBeNull();
    expect(defaultRenders).toBe(0);

    // Install the plugin view and mark the catalog ready.
    const client = createFakeClient();
    setHostRuntimeSnapshot(HOST_ID, { client, connectionStatus: "online" });
    pluginExecutionApprovals.setDecision(HOST_ID, PLUGIN_ID, "approved");
    await act(async () => {
      pluginRegistry.installCatalog(
        HOST_ID,
        [
          catalogFixture({
            id: PLUGIN_ID,
            requirements: { paseo: ">=0.8.0" },
            clientBundle: `(function(require) {
              const React = require("react");
              const { Text } = require("react-native");
              return { default: function(client) {
                client.addSidebarView({
                  id: "workspaces",
                  title: "Plugin Workspaces",
                  Component: function View() {
                    return React.createElement(Text, { testID: "loaded-plugin-sidebar" }, "Plugin sidebar ready");
                  },
                });
                return function() {};
              }};
            })`,
          }),
        ],
        { client, audio: { play: async () => 0 } },
      );
      pluginRegistry.setCatalogStatus(HOST_ID, "ready");
    });

    expect(container.querySelector('[data-testid="loaded-plugin-sidebar"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-agent-list-skeleton"]')).toBeNull();
    expect(defaultRenders).toBe(0);
  });

  it("falls back to the default sidebar once catalogs finish loading without the selected plugin view", async () => {
    seedConfiguredHosts([HOST_ID]);
    setHostRuntimeSnapshot(HOST_ID, { connectionStatus: "online" });
    pluginRegistry.setCatalogStatus(HOST_ID, "loading");
    await AsyncStorage.setItem("sidebar.view", `${PLUGIN_ID}/missing`);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <CoreRegistriesProvider>
            <ToastProvider>
              <SidebarHarness />
            </ToastProvider>
          </CoreRegistriesProvider>
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector('[data-testid="sidebar-agent-list-skeleton"]')).not.toBeNull();
    expect(defaultRenders).toBe(0);

    await expect
      .poll(() => {
        const snapshot = container?.querySelector('[data-testid="sidebar-agent-list-skeleton"]');
        return Boolean(snapshot);
      })
      .toBe(true);

    await act(async () => {
      pluginRegistry.setCatalogStatus(HOST_ID, "ready");
    });

    const hostsSnapshot = getHostRuntimeStore()
      .getHosts()
      .map((h) => ({
        id: h.serverId,
        conn: getHostRuntimeStore().getSnapshot(h.serverId)?.connectionStatus,
        cat: pluginRegistry.getCatalogStatus(h.serverId),
      }));
    expect(hostsSnapshot).toEqual([{ id: HOST_ID, conn: "online", cat: "ready" }]);

    await expect
      .poll(() => container?.querySelector('[data-testid="default-sidebar"]'))
      .not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-agent-list-skeleton"]')).toBeNull();
    expect(defaultRenders).toBe(1);
  });

  it("falls back to the default sidebar when the only configured host is offline", async () => {
    seedConfiguredHosts([HOST_ID]);
    setHostRuntimeSnapshot(HOST_ID, { connectionStatus: "offline" });
    pluginRegistry.setCatalogStatus(HOST_ID, "loading");
    await AsyncStorage.setItem("sidebar.view", `${PLUGIN_ID}/missing`);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <CoreRegistriesProvider>
            <ToastProvider>
              <SidebarHarness />
            </ToastProvider>
          </CoreRegistriesProvider>
        </QueryClientProvider>,
      );
    });

    await expect
      .poll(() => container?.querySelector('[data-testid="default-sidebar"]'))
      .not.toBeNull();
    expect(defaultRenders).toBe(1);
  });

  it("holds skeleton until host registry finishes loading with no hosts, then falls back to default", async () => {
    seedConfiguredHosts([], false);
    await AsyncStorage.setItem("sidebar.view", `${PLUGIN_ID}/workspaces`);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <CoreRegistriesProvider>
            <ToastProvider>
              <SidebarHarness />
            </ToastProvider>
          </CoreRegistriesProvider>
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector('[data-testid="sidebar-agent-list-skeleton"]')).not.toBeNull();
    expect(defaultRenders).toBe(0);

    await act(async () => {
      seedConfiguredHosts([], true);
    });

    await expect
      .poll(() => container?.querySelector('[data-testid="default-sidebar"]'))
      .not.toBeNull();
    expect(defaultRenders).toBe(1);
  });

  it("falls back to the default sidebar when another host is online and a powered-off host settles without connecting", async () => {
    seedConfiguredHosts([OFFLINE_HOST_ID, HOST_ID]);
    // Mirrors HostRuntimeController after finalizeProbeCycle finds all probes unreachable
    // (or while retrying after disconnect): connectionStatus remains "connecting", while
    // hasEverSettledConnection is true and plugin catalog stays "loading".
    setHostRuntimeSnapshot(OFFLINE_HOST_ID, {
      connectionStatus: "connecting",
      hasEverSettledConnection: true,
    });
    setHostRuntimeSnapshot(HOST_ID, {
      connectionStatus: "online",
      hasEverSettledConnection: true,
    });
    pluginRegistry.setCatalogStatus(OFFLINE_HOST_ID, "loading");
    pluginRegistry.setCatalogStatus(HOST_ID, "ready");
    await defaultSidebarViewSelectionStore.setSelection(`${PLUGIN_ID}/workspaces`);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <CoreRegistriesProvider>
            <ToastProvider>
              <SidebarHarness />
            </ToastProvider>
          </CoreRegistriesProvider>
        </QueryClientProvider>,
      );
    });

    await expect
      .poll(() => container?.querySelector('[data-testid="default-sidebar"]'))
      .not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-agent-list-skeleton"]')).toBeNull();
    expect(defaultRenders).toBe(1);

    // When the offline host later comes online and supplies the selected plugin view,
    // the sidebar switches to it automatically.
    const client = createFakeClient();
    pluginExecutionApprovals.setDecision(OFFLINE_HOST_ID, PLUGIN_ID, "approved");
    await act(async () => {
      setHostRuntimeSnapshot(OFFLINE_HOST_ID, {
        client,
        connectionStatus: "online",
        hasEverSettledConnection: true,
      });
      pluginRegistry.installCatalog(
        OFFLINE_HOST_ID,
        [
          catalogFixture({
            id: PLUGIN_ID,
            requirements: { paseo: ">=0.8.0" },
            clientBundle: `(function(require) {
              const React = require("react");
              const { Text } = require("react-native");
              return { default: function(client) {
                client.addSidebarView({
                  id: "workspaces",
                  title: "Plugin Workspaces",
                  Component: function View() {
                    return React.createElement(Text, { testID: "loaded-plugin-sidebar" }, "Plugin sidebar ready");
                  },
                });
                return function() {};
              }};
            })`,
          }),
        ],
        { client, audio: { play: async () => 0 } },
      );
      pluginRegistry.setCatalogStatus(OFFLINE_HOST_ID, "ready");
    });

    await expect
      .poll(() => container?.querySelector('[data-testid="loaded-plugin-sidebar"]'))
      .not.toBeNull();
    expect(container.querySelector('[data-testid="default-sidebar"]')).toBeNull();
  });

  it("releases the skeleton once a connecting host finishes its first connection attempt without connecting", async () => {
    seedConfiguredHosts([OFFLINE_HOST_ID, HOST_ID]);
    setHostRuntimeSnapshot(OFFLINE_HOST_ID, {
      connectionStatus: "connecting",
      hasEverSettledConnection: false,
    });
    setHostRuntimeSnapshot(HOST_ID, {
      connectionStatus: "online",
      hasEverSettledConnection: true,
    });
    pluginRegistry.setCatalogStatus(OFFLINE_HOST_ID, "loading");
    pluginRegistry.setCatalogStatus(HOST_ID, "ready");
    await defaultSidebarViewSelectionStore.setSelection(`${PLUGIN_ID}/workspaces`);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <CoreRegistriesProvider>
            <ToastProvider>
              <SidebarHarness />
            </ToastProvider>
          </CoreRegistriesProvider>
        </QueryClientProvider>,
      );
    });

    expect(container.querySelector('[data-testid="sidebar-agent-list-skeleton"]')).not.toBeNull();
    expect(defaultRenders).toBe(0);

    await act(async () => {
      setHostRuntimeSnapshot(OFFLINE_HOST_ID, {
        connectionStatus: "connecting",
        hasEverSettledConnection: true,
      });
    });

    await expect
      .poll(() => container?.querySelector('[data-testid="default-sidebar"]'))
      .not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-agent-list-skeleton"]')).toBeNull();
    expect(defaultRenders).toBe(1);
  });
});

describe("SidebarViewSlot bottom inset", () => {
  it("applies paddingBottom from SidebarListBottomInsetsProvider on phone and keeps paddingBottom 0 on desktop", async () => {
    seedConfiguredHosts([HOST_ID]);
    const client = createFakeClient();
    setHostRuntimeSnapshot(HOST_ID, { client, connectionStatus: "online" });
    pluginExecutionApprovals.setDecision(HOST_ID, PLUGIN_ID, "approved");
    pluginRegistry.installCatalog(
      HOST_ID,
      [
        catalogFixture({
          id: PLUGIN_ID,
          requirements: { paseo: ">=0.8.0" },
          clientBundle: `(function(require) {
            const React = require("react");
            const { Text, View } = require("react-native");
            return { default: function(client) {
              client.addSidebarView({
                id: "pinned",
                title: "Pinned View",
                Component: function PinnedView() {
                  return React.createElement(
                    React.Fragment,
                    null,
                    React.createElement(
                      View,
                      {
                        testID: "plugin-absolute-footer",
                        style: { position: "absolute", left: 0, right: 0, bottom: 0, height: 40 },
                      },
                      React.createElement(Text, null, "Archive"),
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
    pluginRegistry.setCatalogStatus(HOST_ID, "ready");
    await defaultSidebarViewSelectionStore.setSelection(`${PLUGIN_ID}/pinned`);

    container = document.createElement("div");
    container.style.cssText =
      "width:320px;height:400px;position:relative;display:flex;flex-direction:column";
    document.body.appendChild(container);
    root = createRoot(container);

    const renderWithInsets = async (insets: { list: number; toasts: number }) => {
      await act(async () => {
        root?.render(
          <QueryClientProvider client={queryClient}>
            <CoreRegistriesProvider>
              <ToastProvider>
                <View style={SLOT_BOUNDS}>
                  <SidebarListBottomInsetsProvider insets={insets}>
                    <SidebarHarness />
                  </SidebarListBottomInsetsProvider>
                </View>
              </ToastProvider>
            </CoreRegistriesProvider>
          </QueryClientProvider>,
        );
      });
    };

    await renderWithInsets({ list: 108, toasts: 60 });
    await expect
      .poll(() => container?.querySelector('[data-testid="plugin-sidebar-view"]'))
      .not.toBeNull();

    const phoneSlot = container.querySelector<HTMLElement>('[data-testid="plugin-sidebar-view"]')!;
    const phoneFooter = container.querySelector<HTMLElement>(
      '[data-testid="plugin-absolute-footer"]',
    )!;
    const phoneSlotRect = phoneSlot.getBoundingClientRect();
    const phoneFooterRect = phoneFooter.getBoundingClientRect();
    expect(parseFloat(getComputedStyle(phoneSlot).paddingBottom)).toBe(60);
    expect(phoneFooterRect.bottom).toBeLessThanOrEqual(phoneSlotRect.bottom - 60 + 0.5);

    await renderWithInsets({ list: 0, toasts: 0 });
    await expect.poll(() => parseFloat(getComputedStyle(phoneSlot).paddingBottom)).toBe(0);
    const desktopSlotRect = phoneSlot.getBoundingClientRect();
    const desktopFooterRect = phoneFooter.getBoundingClientRect();
    expect(desktopFooterRect.bottom).toBeCloseTo(desktopSlotRect.bottom, 0.5);

    await defaultSidebarViewSelectionStore.setSelection("default");
  });
});
