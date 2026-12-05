/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import {
  SafeAreaInsetsContext,
  useSafeAreaInsets,
  type EdgeInsets,
} from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SheetBottomInset } from "@/components/adaptive-modal-sheet";
import { useSessionStore } from "@/stores/session-store";
import { seedSessionHosts } from "@/test/seed-session";
import { pluginExecutionApprovals } from "./execution-approval";
import { pluginRegistry } from "./registry";
import { PluginSurfaceScreen } from "./surface-screen";

const SERVER_ID = "server-screen-test";

vi.mock("expo-router", () => ({
  router: {
    back: vi.fn(),
    replace: vi.fn(),
    canGoBack: () => false,
  },
  useLocalSearchParams: () => ({
    serverId: SERVER_ID,
    pluginId: "test-plugin",
    contributionKind: "surface",
    contributionId: "main",
  }),
  usePathname: () => `/h/${SERVER_ID}/plugin/test-plugin/surface/main`,
}));

const fakeDaemon = {
  observeEvents: () => ({
    ready: Promise.resolve({ subscriptionId: "events" }),
    subscribe: () => () => undefined,
    release: async () => undefined,
  }),
} as unknown as DaemonClient;

vi.mock("@/runtime/host-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/host-runtime")>();
  return {
    ...actual,
    useHostRuntimeClient: () => fakeDaemon,
  };
});

function installScreenPlugin() {
  pluginExecutionApprovals.setDecision(SERVER_ID, "test-plugin", "approved");
  pluginRegistry.installCatalog(
    SERVER_ID,
    [
      {
        id: "test-plugin",
        requirements: { paseo: ">=0.8.0" },
        clientBundle: `(function(require) {
          const React = require("react");
          const { Text } = require("react-native");
          return { default: function(client) {
            client.addScreen({
              id: "main",
              title: "Test Screen",
              Component: () => React.createElement(Text, null, "placeholder"),
            });
            return function() {};
          }};
        })`,
      },
    ],
    { client: fakeDaemon, audio: { play: async () => 0 } },
  );
  const plugin = pluginRegistry.getSnapshot().find((p) => p.id === "test-plugin");
  if (!plugin) throw new Error("Failed to install test-plugin");
  plugin.surfaces[0] = {
    ...plugin.surfaces[0]!,
    Component: function SafeAreaProbeScreen() {
      const insets = useSafeAreaInsets();
      return <Text testID="screen-descendant-insets">{`${insets.top}|${insets.bottom}`}</Text>;
    },
  };
  return plugin;
}

describe("PluginSurfaceScreen bottom safe-area inset", () => {
  const roots: Root[] = [];
  const containers: HTMLElement[] = [];

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    useSessionStore.setState((state) => ({ ...state, sessions: {} }));
    seedSessionHosts([SERVER_ID]);
    await vi.waitFor(() =>
      expect(useSessionStore.getState().sessions[SERVER_ID]?.hasRestoredCachedDirectory).toBe(true),
    );
    useSessionStore.getState().updateSessionClient(SERVER_ID, fakeDaemon);
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => root.unmount());
    for (const container of containers.splice(0)) container.remove();
    pluginRegistry.removeHost(SERVER_ID);
    pluginExecutionApprovals.clearHost(SERVER_ID);
    seedSessionHosts([]);
    vi.unstubAllGlobals();
  });

  async function mountScreen(insets: EdgeInsets, options?: { insideSheet?: boolean }) {
    const container = document.createElement("div");
    containers.push(container);
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    const screenNode = options?.insideSheet ? (
      <SheetBottomInset testID="sheet-body">
        <PluginSurfaceScreen />
      </SheetBottomInset>
    ) : (
      <PluginSurfaceScreen />
    );

    await act(async () => {
      root.render(
        <SafeAreaInsetsContext.Provider value={insets}>
          {screenNode}
        </SafeAreaInsetsContext.Provider>,
      );
    });
    return container;
  }

  it.each([48, 34])(
    "applies paddingBottom=%i on the screen body and zeroes descendant bottom inset",
    async (bottom) => {
      installScreenPlugin();
      const container = await mountScreen({ top: 24, right: 0, bottom, left: 0 });

      const body = container.querySelector(
        '[data-testid="plugin-surface-body"]',
      ) as HTMLElement | null;
      expect(body).toBeInstanceOf(HTMLElement);
      expect(body?.style.paddingBottom).toBe(`${bottom}px`);
      expect(container.querySelector('[data-testid="screen-descendant-insets"]')?.textContent).toBe(
        "24|0",
      );
    },
  );

  it("does not double-pad when nested inside SheetBottomInset", async () => {
    installScreenPlugin();
    const container = await mountScreen(
      { top: 24, right: 0, bottom: 48, left: 0 },
      { insideSheet: true },
    );

    const sheet = container.querySelector('[data-testid="sheet-body"]') as HTMLElement | null;
    const body = container.querySelector(
      '[data-testid="plugin-surface-body"]',
    ) as HTMLElement | null;
    expect(sheet?.style.paddingBottom).toBe("48px");
    expect(body).toBeInstanceOf(HTMLElement);
    expect(body?.style.paddingBottom).toBe("");
    expect(container.querySelector('[data-testid="screen-descendant-insets"]')?.textContent).toBe(
      "24|0",
    );
  });

  it("adds no bottom padding when insets.bottom is 0", async () => {
    installScreenPlugin();
    const container = await mountScreen({ top: 0, right: 0, bottom: 0, left: 0 });

    const body = container.querySelector(
      '[data-testid="plugin-surface-body"]',
    ) as HTMLElement | null;
    expect(body).toBeInstanceOf(HTMLElement);
    expect(body?.style.paddingBottom).toBe("");
    expect(container.querySelector('[data-testid="screen-descendant-insets"]')?.textContent).toBe(
      "0|0",
    );
  });
});
