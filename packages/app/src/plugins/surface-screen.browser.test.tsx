import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { router } from "expo-router";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import {
  SafeAreaInsetsContext,
  useSafeAreaInsets,
  type EdgeInsets,
} from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SheetBottomInset } from "@/components/adaptive-modal-sheet";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { seedSessionHosts } from "@/test/seed-session";
import { getPreferredPluginContributionHost, pluginScreensHostKey } from "./contribution-host";
import { pluginExecutionApprovals } from "./execution-approval";
import { pluginRegistry } from "./registry";
import { PluginSurfaceScreenView } from "./surface-screen";
import { CoreRegistriesProvider } from "@/core-actions/testing";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => vi.stubGlobal("React", React));

const SERVER_ID = "screen-safe-area-server";
const PLUGIN_ID = "screen-safe-area-plugin";
const FRAME_HEIGHT = 600;
const FILL_STYLE = { flex: 1, minHeight: 0 };
const BAR_STYLE = { padding: 12 };
const IDENTITY = { kind: "surface" as const, id: "main" };
const SCREEN_PARAMS = { item: "a/b" };
const INSETS_48: EdgeInsets = { top: 24, right: 0, bottom: 48, left: 0 };
const INSETS_34: EdgeInsets = { top: 47, right: 0, bottom: 34, left: 0 };
const INSETS_0: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
const noop = () => {};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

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
      {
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
      },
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

function mountScreen(insets: EdgeInsets, options?: { insideSheet?: boolean }) {
  container = document.createElement("div");
  container.style.width = "390px";
  container.style.height = `${FRAME_HEIGHT}px`;
  container.style.display = "flex";
  container.style.flexDirection = "column";
  document.body.appendChild(container);
  root = createRoot(container);

  const queryClient = new QueryClient();
  const screenNode = (
    <PluginSurfaceScreenView
      serverId={SERVER_ID}
      pluginId={PLUGIN_ID}
      identity={IDENTITY}
      params={SCREEN_PARAMS}
      focused
      onClose={noop}
    />
  );
  const body = options?.insideSheet ? (
    <SheetBottomInset style={FILL_STYLE} testID="sheet-body">
      {screenNode}
    </SheetBottomInset>
  ) : (
    screenNode
  );
  act(() =>
    root?.render(
      <CoreRegistriesProvider>
        <QueryClientProvider client={queryClient}>
          <SafeAreaInsetsContext.Provider value={insets}>{body}</SafeAreaInsetsContext.Provider>
        </QueryClientProvider>
      </CoreRegistriesProvider>,
    ),
  );
  return container;
}

function queryEl(host: HTMLElement, testID: string): HTMLElement {
  const el = host.querySelector(`[data-testid="${testID}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`Missing element ${testID}`);
  return el;
}

describe("PluginSurfaceScreen (browser)", () => {
  beforeEach(async () => {
    useSessionStore.setState((state) => ({ ...state, sessions: {} }));
    seedSessionHosts([SERVER_ID]);
    await vi.waitFor(() =>
      expect(useSessionStore.getState().sessions[SERVER_ID]?.hasRestoredCachedDirectory).toBe(true),
    );
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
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
    try {
      installScreenPlugin(target);
      const plugin = installScreenPlugin();
      let select: ((serverId: string) => void) | undefined;
      plugin.surfaces[0]!.Component = ({ selectHost }) => {
        select = selectHost;
        return null;
      };
      mountScreen(INSETS_0);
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
      act(() => {
        root?.unmount();
        root = null;
      });
      hostList.mockRestore();
      pluginRegistry.removeHost(target);
      pluginExecutionApprovals.clearHost(target);
    }
  });

  it.each([
    { label: "48", insets: INSETS_48 },
    { label: "34", insets: INSETS_34 },
  ])("pads screen body bottom=$label and clears layout below bottom bar", ({ insets }) => {
    installScreenPlugin();
    const host = mountScreen(insets);

    const frameRect = host.getBoundingClientRect();
    const body = queryEl(host, "plugin-surface-body");
    const barRect = queryEl(host, "screen-bottom-bar").getBoundingClientRect();

    expect(getComputedStyle(body).paddingBottom).toBe(`${insets.bottom}px`);
    expect(barRect.bottom).toBeLessThanOrEqual(frameRect.bottom - insets.bottom + 1);
    expect(barRect.bottom).toBeGreaterThanOrEqual(frameRect.bottom - insets.bottom - 1);
    expect(queryEl(host, "screen-descendant-insets").textContent).toBe(`${insets.top}|0`);
  });

  it("offers Allow on a declined plugin's screen through the shared blocked state", async () => {
    installScreenPlugin();
    await act(async () => {
      pluginExecutionApprovals.setDecision(SERVER_ID, PLUGIN_ID, "declined");
      pluginRegistry.pruneDisallowed(SERVER_ID);
    });
    setHostRuntimeSnapshot(SERVER_ID, { connectionStatus: "online" });
    pluginRegistry.setCatalogStatus(SERVER_ID, "ready");
    const host = mountScreen(INSETS_0);

    expect(queryEl(host, "plugin-blocked-state")).toBeInstanceOf(HTMLElement);
    await act(async () => {
      queryEl(host, "plugin-blocked-allow").click();
    });
    expect(pluginExecutionApprovals.getEffectiveDecision(SERVER_ID, PLUGIN_ID)).toBe("approved");
  });

  it("does not double-pad when nested inside SheetBottomInset", () => {
    installScreenPlugin();
    const host = mountScreen(INSETS_48, { insideSheet: true });

    const frameRect = host.getBoundingClientRect();
    const sheet = queryEl(host, "sheet-body");
    const body = queryEl(host, "plugin-surface-body");
    const barRect = queryEl(host, "screen-bottom-bar").getBoundingClientRect();

    expect(getComputedStyle(sheet).paddingBottom).toBe("48px");
    expect(getComputedStyle(body).paddingBottom).toBe("0px");
    expect(barRect.bottom).toBeLessThanOrEqual(frameRect.bottom - 48 + 1);
    expect(barRect.bottom).toBeGreaterThanOrEqual(frameRect.bottom - 48 - 1);
    expect(queryEl(host, "screen-descendant-insets").textContent).toBe("24|0");
  });

  it("adds no bottom padding when insets.bottom is 0", () => {
    installScreenPlugin();
    const host = mountScreen(INSETS_0);

    const frameRect = host.getBoundingClientRect();
    const body = queryEl(host, "plugin-surface-body");
    const barRect = queryEl(host, "screen-bottom-bar").getBoundingClientRect();

    expect(getComputedStyle(body).paddingBottom).toBe("0px");
    expect(barRect.bottom).toBeLessThanOrEqual(frameRect.bottom + 1);
    expect(barRect.bottom).toBeGreaterThanOrEqual(frameRect.bottom - 1);
    expect(queryEl(host, "screen-descendant-insets").textContent).toBe("0|0");
  });
});
