import AsyncStorage from "@react-native-async-storage/async-storage";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { PluginTheme, PluginThemeContribution } from "@getpaseo/plugin";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { SafeAreaInsetsContext, type EdgeInsets } from "react-native-safe-area-context";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyAppearance } from "@/appearance/apply";
import { AppearanceProvider } from "@/appearance/provider";
import { useThemeOptions, type ThemeCatalogOption } from "@/appearance/theme-options";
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
import { DEFAULT_CONTENT_MAX_WIDTH, PLUGIN_THEME_NAMES } from "@/styles/theme";
import { useSessionStore } from "@/stores/session-store";
import { seedSessionHosts } from "@/test/seed-session";
import { pluginExecutionApprovals } from "./execution-approval";
import { pluginRegistry } from "./registry";
import { PluginSurfaceScreenView } from "./surface-screen";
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

afterEach(async () => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  pluginRegistry.removeHost(SERVER_ID);
  pluginExecutionApprovals.clearHost(SERVER_ID);
  await AsyncStorage.clear();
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
async function mountThemeProbe(
  read: (theme: PluginTheme) => unknown,
  {
    themes = [],
    wrap = (screen) => screen,
  }: { themes?: PluginThemeContribution[]; wrap?: (screen: ReactNode) => ReactNode } = {},
) {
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
            ${JSON.stringify(themes)}.forEach(function(theme) { client.addTheme(theme); });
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
      wrap(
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
      ),
    );
  });
}

function probeValue(): unknown {
  const text = container?.querySelector('[data-testid="theme-probe"]')?.textContent;
  return JSON.parse(text || "null");
}

let themeOptions: readonly ThemeCatalogOption[] = [];

function ThemePicker() {
  themeOptions = useThemeOptions();
  return null;
}

function themeOption(id: string) {
  return themeOptions.find((option) => option.id === id);
}

/** Retries `assertion`, running the React work that settings reads and writes schedule. */
async function eventually(assertion: () => void) {
  await vi.waitFor(async () => {
    await act(async () => {});
    assertion();
  });
}

/** Picks a theme as the appearance settings do and waits for the plugin screen to follow. */
async function expectPickedTheme(id: string, appearance: "light" | "dark") {
  await eventually(() => expect(themeOption(id)).toBeDefined());
  act(() => themeOption(id)!.select());
  await eventually(() => {
    expect(themeOption(id)?.selected).toBe(true);
    expect(probeValue()).toBe(appearance);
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
  let restoreThemes = noop;

  beforeEach(() => {
    const { themeName, hasAdaptiveThemes } = UnistylesRuntime;
    // Built-in picks and contributed palettes each have their own light and dark slot.
    const slots = ["light", "dark", PLUGIN_THEME_NAMES.light, PLUGIN_THEME_NAMES.dark] as const;
    const saved = slots.map((name) => [name, UnistylesRuntime.getTheme(name)] as const);
    restoreThemes = () => {
      for (const [name, theme] of saved) UnistylesRuntime.updateTheme(name, () => theme);
      UnistylesRuntime.setTheme(themeName!);
      UnistylesRuntime.setAdaptiveThemes(hasAdaptiveThemes);
    };
    // The picker offers contributed themes only for hosts that report the feature.
    useSessionStore.setState({
      sessions: {
        [SERVER_ID]: {
          serverInfo: { serverId: SERVER_ID, features: { plugins: true, pluginThemes: true } },
        },
      } as unknown as ReturnType<typeof useSessionStore.getState>["sessions"],
    });
  });

  afterEach(() => {
    restoreThemes();
    useSessionStore.setState({ sessions: {} });
  });

  it("follows built-in and plugin-contributed themes on a mounted plugin surface", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await mountThemeProbe((theme) => theme.appearance, {
      themes: [contribution("dark"), contribution("light")],
      wrap: (screen) => (
        <QueryClientProvider client={queryClient}>
          <AppearanceProvider>
            <ThemePicker />
            {screen}
          </AppearanceProvider>
        </QueryClientProvider>
      ),
    });

    await expectPickedTheme("dark", "dark");
    await expectPickedTheme("light", "light");
    await expectPickedTheme(`${PLUGIN_ID}/theme/probe-dark`, "dark");
    await expectPickedTheme(`${PLUGIN_ID}/theme/probe-light`, "light");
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
