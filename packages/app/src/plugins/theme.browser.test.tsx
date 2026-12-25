import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { PluginTheme, PluginThemeContribution } from "@getpaseo/plugin";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { SafeAreaInsetsContext, type EdgeInsets } from "react-native-safe-area-context";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyAppearance } from "@/appearance/apply";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import {
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_CONTENT_FONT_SIZE,
  DEFAULT_UI_BASE_FONT_SIZE,
} from "@/hooks/use-settings/storage";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import {
  darkTheme,
  DEFAULT_CONTENT_MAX_WIDTH,
  lightTheme,
  PLUGIN_THEME_NAMES,
  type Theme,
} from "@/styles/theme";
import { seedSessionHosts } from "@/test/seed-session";
import { pluginExecutionApprovals } from "./execution-approval";
import { pluginRegistry } from "./registry";
import { PluginSurfaceScreenView } from "./surface-screen";
import { buildPluginTheme } from "./themes/palette";
import { catalogFixture } from "@/plugins/catalog-fixture";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => vi.stubGlobal("React", React));

const SERVER_ID = "theme-server";
const PLUGIN_ID = "theme-plugin";
const INSETS: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
const IDENTITY = { kind: "surface" as const, id: "main" };
const SCREEN_PARAMS = {};
const noop = () => {};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function setHostRuntimeClient(serverId: string, client: DaemonClient | null) {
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
  ).updateSnapshot({ client });
}

function createFakeClient() {
  const client = new DaemonClient({
    url: "ws://127.0.0.1:1",
    clientId: "theme-test",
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

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  pluginRegistry.removeHost(SERVER_ID);
  applyAppearance({
    uiFontFamily: "",
    monoFontFamily: "",
    uiBaseFontSize: DEFAULT_UI_BASE_FONT_SIZE,
    contentFontSize: DEFAULT_CONTENT_FONT_SIZE,
    codeFontSize: DEFAULT_CODE_FONT_SIZE,
    contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
    syntaxTheme: "github",
  });
});

/** Mounts a plugin screen that prints one part of the theme the host hands it. */
async function mountThemeProbe(read: (theme: PluginTheme) => unknown) {
  seedSessionHosts([SERVER_ID]);
  const client = createFakeClient();
  setHostRuntimeClient(SERVER_ID, client);
  pluginExecutionApprovals.setDecision(SERVER_ID, PLUGIN_ID, "approved");
  pluginRegistry.installCatalog(
    SERVER_ID,
    [
      catalogFixture({
        id: PLUGIN_ID,
        requirements: { paseo: ">=0.8.0" },
        clientBundle: `(function() {
          return { default: function(client) {
            client.addScreen({ id: "main", title: "Theme Probe", Component: function() { return null; } });
            return function() {};
          }};
        })`,
      }),
    ],
    { client, audio: { play: async () => 0 } },
  );

  const installed = pluginRegistry.getSnapshot().find((p) => p.id === PLUGIN_ID);
  if (!installed) throw new Error("Failed to install plugin");
  installed.surfaces[0] = {
    ...installed.surfaces[0]!,
    Component: ({ theme }) => <Text testID="theme-probe">{JSON.stringify(read(theme))}</Text>,
  };

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <CoreRegistriesProvider>
        <SafeAreaInsetsContext.Provider value={INSETS}>
          <PluginSurfaceScreenView
            serverId={SERVER_ID}
            pluginId={PLUGIN_ID}
            identity={IDENTITY}
            params={SCREEN_PARAMS}
            focused
            onClose={noop}
          />
        </SafeAreaInsetsContext.Provider>
      </CoreRegistriesProvider>,
    );
  });
}

function probeValue(): unknown {
  const text = container?.querySelector('[data-testid="theme-probe"]')?.textContent;
  return JSON.parse(text || "null");
}

/** Switches the active theme the way the appearance provider does. */
async function showTheme(name: Parameters<typeof UnistylesRuntime.setTheme>[0], theme: Theme) {
  await act(async () => {
    UnistylesRuntime.setTheme(name);
    UnistylesRuntime.updateTheme(name, () => theme);
  });
}

describe("plugin theme.fontSize", () => {
  it("updates mounted plugin surfaces reactively when appearance font sizes change", async () => {
    await mountThemeProbe((theme) => theme.fontSize);

    expect(probeValue()).toMatchObject({
      sm: expect.any(Number),
      base: expect.any(Number),
      lg: expect.any(Number),
      xl: expect.any(Number),
      "2xl": expect.any(Number),
      "3xl": expect.any(Number),
      "4xl": expect.any(Number),
      content: expect.any(Number),
      code: expect.any(Number),
    });

    await act(async () => {
      applyAppearance({
        uiFontFamily: "",
        monoFontFamily: "",
        uiBaseFontSize: 18,
        contentFontSize: 20,
        codeFontSize: 16,
        contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
        syntaxTheme: "github",
      });
    });

    expect(probeValue()).toEqual({
      sm: 15,
      base: 18,
      lg: 21,
      xl: 23,
      "2xl": 26,
      "3xl": 28,
      "4xl": 33,
      content: 20,
      code: 16,
    });
  });
});

describe("plugin theme.appearance", () => {
  it("follows built-in and plugin-contributed themes on a mounted plugin surface", async () => {
    await mountThemeProbe((theme) => theme.appearance);
    await showTheme("darkTeal", darkTheme);
    expect(probeValue()).toBe("dark");

    await showTheme("light", lightTheme);
    expect(probeValue()).toBe("light");

    // A contributed theme repaints the slot for its appearance, as the appearance provider does.
    for (const appearance of ["dark", "light"] as const) {
      await showTheme(PLUGIN_THEME_NAMES[appearance], buildPluginTheme(contribution(appearance)));
      expect(probeValue()).toBe(appearance);
    }
  });
});

function contribution(appearance: "light" | "dark"): PluginThemeContribution {
  return {
    id: `probe-${appearance}`,
    name: `Probe ${appearance}`,
    appearance,
    colors: {
      background: "#1e1e2e",
      foreground: "#cdd6f4",
      raised: "#313244",
      control: "#45475a",
      border: "#45475a",
      mutedForeground: "#a6adc8",
      ring: "#6c7086",
    },
  };
}
