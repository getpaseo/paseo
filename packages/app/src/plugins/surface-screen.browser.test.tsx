import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { router } from "expo-router";
import React from "react";
import { Text, View } from "react-native";
import {
  SafeAreaInsetsContext,
  useSafeAreaInsets,
  type EdgeInsets,
} from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { seedSessionHosts } from "@/test/seed-session";
import {
  expectClearsBottomInset,
  expectConsumesBottomInsetOnce,
  expectPreservesZeroBottomInset,
} from "@/test/safe-area-inset";
import { pluginExecutionApprovals } from "./execution-approval";
import { pluginRegistry } from "./registry";
import { buildPluginSurfaceRoute } from "./routes";
import { PluginSurfaceScreenView } from "./surface-screen";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { catalogFixture } from "@/plugins/catalog-fixture";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => vi.stubGlobal("React", React));

const SERVER_ID = "screen-safe-area-server";
const PLUGIN_ID = "screen-safe-area-plugin";
const FILL_STYLE = { flex: 1, minHeight: 0 };
const BAR_STYLE = { padding: 12 };
const IDENTITY = { kind: "surface" as const, id: "main" };
const SCREEN_PARAMS = {};
const INSETS_48: EdgeInsets = { top: 24, right: 0, bottom: 48, left: 0 };
const INSETS_34: EdgeInsets = { top: 47, right: 0, bottom: 34, left: 0 };
const INSETS_0: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
const noop = () => {};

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

function setHostRuntimeClient(serverId: string, client: DaemonClient | null) {
  setHostRuntimeSnapshot(serverId, { client });
}

function createFakeClient() {
  const client = new DaemonClient({
    url: "ws://127.0.0.1:1",
    clientId: "screen-safe-area-test",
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

function installScreenPlugin() {
  const client = createFakeClient();
  setHostRuntimeClient(SERVER_ID, client);
  pluginExecutionApprovals.setDecision(SERVER_ID, PLUGIN_ID, "approved");
  pluginRegistry.installCatalog(
    SERVER_ID,
    [
      catalogFixture({
        id: PLUGIN_ID,
        requirements: { paseo: ">=0.8.0" },
        clientBundle: `(function(require) {
          const React = require("react");
          const { Text } = require("react-native");
          return { default: function(client) {
            client.addScreen({
              id: "main",
              title: "QA Screen",
              Component: () => React.createElement(Text, null, "placeholder"),
            });
            return function() {};
          }};
        })`,
      }),
    ],
    { client, audio: { play: async () => 0 } },
  );
  const plugin = pluginRegistry.getSnapshot().find((p) => p.id === PLUGIN_ID);
  if (!plugin) throw new Error("Failed to install screen plugin");
  plugin.surfaces[0] = {
    ...plugin.surfaces[0]!,
    Component: function ProbeScreen() {
      const insets = useSafeAreaInsets();
      return (
        <View style={FILL_STYLE}>
          <View style={FILL_STYLE}>
            <Text testID="screen-descendant-insets">{`${insets.top}|${insets.bottom}`}</Text>
          </View>
          <View testID="screen-bottom-bar" style={BAR_STYLE}>
            <Text>Submit</Text>
          </View>
        </View>
      );
    },
  };
}

const SCREEN_PROBE = {
  renderSubject: () => (
    <CoreRegistriesProvider>
      <PluginSurfaceScreenView
        serverId={SERVER_ID}
        pluginId={PLUGIN_ID}
        identity={IDENTITY}
        params={SCREEN_PARAMS}
        focused
        onClose={noop}
      />
    </CoreRegistriesProvider>
  ),
  barTestID: "screen-bottom-bar",
  descendantTestID: "screen-descendant-insets",
};

describe("PluginSurfaceScreen bottom safe-area inset (browser)", () => {
  beforeEach(async () => {
    useSessionStore.setState((state) => ({ ...state, sessions: {} }));
    seedSessionHosts([SERVER_ID]);
    await vi.waitFor(() =>
      expect(useSessionStore.getState().sessions[SERVER_ID]?.hasRestoredCachedDirectory).toBe(true),
    );
  });

  afterEach(() => {
    cleanup();
    pluginRegistry.removeHost(SERVER_ID);
    pluginExecutionApprovals.clearHost(SERVER_ID);
    seedSessionHosts([]);
  });

  it.each([
    { label: "48", insets: INSETS_48 },
    { label: "34", insets: INSETS_34 },
  ])(
    "clears screen bottom=$label relative to zero inset and zeroes descendant bottom inset",
    ({ insets }) => {
      installScreenPlugin();
      expectClearsBottomInset({
        ...SCREEN_PROBE,
        insets,
        expectedDescendantInsets: `${insets.top}|0`,
      });
    },
  );

  it("offers Allow on a declined plugin's screen through the shared blocked state", async () => {
    installScreenPlugin();
    await act(async () => {
      pluginExecutionApprovals.setDecision(SERVER_ID, PLUGIN_ID, "declined");
      pluginRegistry.pruneDisallowed(SERVER_ID);
    });
    setHostRuntimeSnapshot(SERVER_ID, { connectionStatus: "online" });
    pluginRegistry.setCatalogStatus(SERVER_ID, "ready");
    const view = render(
      <SafeAreaInsetsContext.Provider value={INSETS_0}>
        {SCREEN_PROBE.renderSubject()}
      </SafeAreaInsetsContext.Provider>,
    );

    expect(view.getByTestId("plugin-blocked-state")).toBeInstanceOf(HTMLElement);
    await act(async () => {
      view.getByTestId("plugin-blocked-allow").click();
    });
    expect(pluginExecutionApprovals.getEffectiveDecision(SERVER_ID, PLUGIN_ID)).toBe("approved");
  });

  it("consumes bottom safe-area inset once when nested inside SheetBottomInset", () => {
    installScreenPlugin();
    expectConsumesBottomInsetOnce({
      ...SCREEN_PROBE,
      insets: INSETS_48,
      expectedDescendantInsets: "24|0",
    });
  });

  it("preserves zero bottom inset for descendants when insets.bottom is 0", () => {
    installScreenPlugin();
    expectPreservesZeroBottomInset({
      ...SCREEN_PROBE,
      expectedDescendantInsets: "0|0",
    });
  });
});

function screenBundle(screenId: string): string {
  return `(function(require) {
    const React = require("react");
    const { Text } = require("react-native");
    return { default: function(client) {
      client.addScreen({
        id: ${JSON.stringify(screenId)},
        title: "QA Screen",
        Component: () => React.createElement(Text, null, "screen-" + ${JSON.stringify(screenId)}),
      });
      return function() {};
    }};
  })`;
}

describe("PluginSurfaceScreen host filter with blocked hosts (browser)", () => {
  const HOST_ALLOWED = "host-allowed";
  const HOST_BLOCKED = "host-blocked";
  const HOST_UNINSTALLED = "host-uninstalled";
  const HOST_DISABLED_DECLINED = "host-disabled-declined";
  const HOST_INCOMPATIBLE_DECLINED = "host-incompatible-declined";
  const HOST_OTHER_SCREEN = "host-other-screen";
  const ALL_HOSTS = [
    HOST_ALLOWED,
    HOST_BLOCKED,
    HOST_UNINSTALLED,
    HOST_DISABLED_DECLINED,
    HOST_INCOMPATIBLE_DECLINED,
    HOST_OTHER_SCREEN,
  ];

  let replaceSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    replaceSpy = vi.spyOn(router, "replace").mockImplementation(() => undefined);
    useSessionStore.setState((state) => ({ ...state, sessions: {} }));
    const runtime = getHostRuntimeStore();
    for (const [index, hostId] of ALL_HOSTS.entries()) {
      await runtime.upsertDirectConnection({
        serverId: hostId,
        label: hostId,
        endpoint: `127.0.0.1:${7100 + index}`,
        existingClient: createFakeClient(),
      });
      setHostRuntimeSnapshot(hostId, { connectionStatus: "online" });
      pluginRegistry.setCatalogStatus(hostId, "ready");
    }
  });

  afterEach(async () => {
    replaceSpy.mockRestore();
    cleanup();
    const runtime = getHostRuntimeStore();
    for (const hostId of ALL_HOSTS) {
      pluginRegistry.removeHost(hostId);
      pluginExecutionApprovals.clearHost(hostId);
      await runtime.removeHost(hostId);
    }
  });

  function installCatalogFor(
    serverId: string,
    decision: "approved" | "declined" | null,
    entries: Parameters<typeof pluginRegistry.installCatalog>[1],
  ) {
    if (decision) {
      pluginExecutionApprovals.setDecision(serverId, PLUGIN_ID, decision);
    }
    pluginRegistry.installCatalog(serverId, entries, {
      client: createFakeClient(),
      audio: { play: async () => 0 },
    });
  }

  it("includes blocked hosts in Filter by host, navigates to the blocked recovery screen, and excludes hosts without a runnable plugin", async () => {
    const mainEntry = catalogFixture({
      id: PLUGIN_ID,
      requirements: { paseo: ">=0.8.0" },
      clientBundle: screenBundle("main"),
    });
    installCatalogFor(HOST_ALLOWED, "approved", [mainEntry]);
    installCatalogFor(HOST_BLOCKED, "declined", [mainEntry]);
    installCatalogFor(HOST_UNINSTALLED, null, []);
    installCatalogFor(HOST_DISABLED_DECLINED, "declined", []);
    installCatalogFor(HOST_INCOMPATIBLE_DECLINED, "declined", [
      catalogFixture({
        id: PLUGIN_ID,
        requirements: { paseo: ">=99.0.0" },
        clientBundle: screenBundle("main"),
      }),
    ]);
    installCatalogFor(HOST_OTHER_SCREEN, "approved", [
      catalogFixture({
        id: PLUGIN_ID,
        requirements: { paseo: ">=0.8.0" },
        clientBundle: screenBundle("other"),
      }),
    ]);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderScreen = (targetServerId: string) => (
      <SafeAreaInsetsContext.Provider value={INSETS_0}>
        <CoreRegistriesProvider>
          <QueryClientProvider client={queryClient}>
            <PluginSurfaceScreenView
              serverId={targetServerId}
              pluginId={PLUGIN_ID}
              identity={IDENTITY}
              params={SCREEN_PARAMS}
              focused
              onClose={noop}
            />
          </QueryClientProvider>
        </CoreRegistriesProvider>
      </SafeAreaInsetsContext.Provider>
    );

    const view = render(renderScreen(HOST_ALLOWED));

    const trigger = view.getByTestId("plugin-host-filter-trigger");
    await act(async () => {
      trigger.click();
    });

    const options = Array.from(document.querySelectorAll('[role="option"]'));
    const labels = options.map((option) => option.getAttribute("aria-label"));
    expect(labels).toContain(HOST_ALLOWED);
    expect(labels).toContain(HOST_BLOCKED);
    expect(labels).not.toContain(HOST_UNINSTALLED);
    expect(labels).not.toContain(HOST_DISABLED_DECLINED);
    expect(labels).not.toContain(HOST_INCOMPATIBLE_DECLINED);
    expect(labels).not.toContain(HOST_OTHER_SCREEN);

    const blockedOption = options.find(
      (option) => option.getAttribute("aria-label") === HOST_BLOCKED,
    ) as HTMLElement;
    await act(async () => {
      blockedOption.click();
    });

    expect(replaceSpy).toHaveBeenCalledWith(
      buildPluginSurfaceRoute(HOST_BLOCKED, PLUGIN_ID, IDENTITY, SCREEN_PARAMS),
    );

    setHostRuntimeSnapshot(HOST_BLOCKED, { connectionStatus: "online" });
    view.rerender(renderScreen(HOST_BLOCKED));

    expect(view.getByTestId("plugin-blocked-state")).toBeInstanceOf(HTMLElement);
    expect(view.getByTestId("plugin-host-filter-trigger")).toBeInstanceOf(HTMLElement);
    await act(async () => {
      view.getByTestId("plugin-blocked-allow").click();
    });
    expect(pluginExecutionApprovals.getEffectiveDecision(HOST_BLOCKED, PLUGIN_ID)).toBe("approved");

    await act(async () => {
      installCatalogFor(HOST_BLOCKED, "approved", [mainEntry]);
    });
    expect(view.queryByTestId("plugin-blocked-state")).toBeNull();
    expect(view.getByText("screen-main")).toBeInstanceOf(HTMLElement);
    queryClient.clear();
  });

  it("removes a blocked host from Filter by host when the plugin is disabled on that host", async () => {
    const mainEntry = catalogFixture({
      id: PLUGIN_ID,
      requirements: { paseo: ">=0.8.0" },
      clientBundle: screenBundle("main"),
    });
    installCatalogFor(HOST_ALLOWED, "approved", [mainEntry]);
    installCatalogFor(HOST_BLOCKED, "declined", [mainEntry]);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <SafeAreaInsetsContext.Provider value={INSETS_0}>
        <CoreRegistriesProvider>
          <QueryClientProvider client={queryClient}>
            <PluginSurfaceScreenView
              serverId={HOST_ALLOWED}
              pluginId={PLUGIN_ID}
              identity={IDENTITY}
              params={SCREEN_PARAMS}
              focused
              onClose={noop}
            />
          </QueryClientProvider>
        </CoreRegistriesProvider>
      </SafeAreaInsetsContext.Provider>,
    );

    expect(view.getByTestId("plugin-host-filter-trigger")).toBeInstanceOf(HTMLElement);

    // Disabling the plugin removes it from the host catalog while preserving the declined decision.
    await act(async () => {
      installCatalogFor(HOST_BLOCKED, "declined", []);
    });

    expect(view.queryByTestId("plugin-host-filter-trigger")).toBeNull();
    queryClient.clear();
  });
});
