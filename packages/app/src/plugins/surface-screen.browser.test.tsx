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
import { getPreferredPluginContributionHost, pluginScreensHostKey } from "./contribution-host";
import { pluginExecutionApprovals } from "./execution-approval";
import { pluginRegistry } from "./registry";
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
const SCREEN_PARAMS = { item: "a/b" };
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

function installScreenPlugin(serverId = SERVER_ID) {
  const client = createFakeClient();
  setHostRuntimeClient(serverId, client);
  pluginExecutionApprovals.setDecision(serverId, PLUGIN_ID, "approved");
  pluginRegistry.installCatalog(
    serverId,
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
  const plugin = pluginRegistry
    .getSnapshot()
    .find((p) => p.id === PLUGIN_ID && p.serverId === serverId);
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
  return plugin;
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

describe("PluginSurfaceScreen (browser)", () => {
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

  it("selects only hosts offering the screen and keeps its params", () => {
    const target = "other-screen-host";
    // seedSessionHosts syncs controllers without populating the picker's host list.
    const store = getHostRuntimeStore();
    const sync = vi.spyOn(store, "syncHosts");
    seedSessionHosts([SERVER_ID, target, "without-plugin"]);
    const [hosts] = sync.mock.calls[0]!;
    sync.mockRestore();
    const hostList = vi.spyOn(store, "getHosts").mockReturnValue(hosts);
    const replace = vi.spyOn(router, "replace").mockImplementation(() => {});
    let view: ReturnType<typeof render> | undefined;
    try {
      installScreenPlugin(target);
      const plugin = installScreenPlugin();
      let select: ((serverId: string) => void) | undefined;
      plugin.surfaces[0]!.Component = ({ selectHost }) => {
        select = selectHost;
        return null;
      };
      view = render(
        <CoreRegistriesProvider>
          <QueryClientProvider client={new QueryClient()}>
            <SafeAreaInsetsContext.Provider value={INSETS_0}>
              <PluginSurfaceScreenView
                serverId={SERVER_ID}
                pluginId={PLUGIN_ID}
                identity={IDENTITY}
                params={SCREEN_PARAMS}
                focused
                onClose={noop}
              />
            </SafeAreaInsetsContext.Provider>
          </QueryClientProvider>
        </CoreRegistriesProvider>,
      );
      if (!select) throw new Error("Missing selectHost");
      select(SERVER_ID);
      expect(() => select!("without-plugin")).toThrow("Host is unavailable");
      expect(replace).not.toHaveBeenCalled();
      select(target);
      expect(replace).toHaveBeenCalledExactlyOnceWith(
        `/h/${target}/plugin/${PLUGIN_ID}/surface/main?param.item=a%2Fb`,
      );
      expect(getPreferredPluginContributionHost(pluginScreensHostKey(PLUGIN_ID))).toBe(target);
    } finally {
      replace.mockRestore();
      view?.unmount();
      hostList.mockRestore();
      pluginRegistry.removeHost(target);
      pluginExecutionApprovals.clearHost(target);
    }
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
