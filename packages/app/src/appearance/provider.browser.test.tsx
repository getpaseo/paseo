import appPackage from "../../package.json";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useLayoutEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, describe, expect, it, vi } from "vitest";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { PluginThemeContribution } from "@getpaseo/plugin";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { APP_SETTINGS_KEY, DEFAULT_CLIENT_SETTINGS, useAppSettings } from "@/hooks/use-settings";
import { APP_SETTINGS_QUERY_KEY } from "@/hooks/use-settings/storage";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginRegistry } from "@/plugins/registry";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { darkPureBlackTheme, darkTheme, THEME_TO_UNISTYLES } from "@/styles/theme";
import { AppearanceProvider, useContributedThemes } from "./provider";
import { useThemeOptions } from "./theme-options";
import { catalogFixture } from "@/plugins/catalog-fixture";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const MOCHA_CONTRIBUTION: PluginThemeContribution = {
  id: "mocha",
  name: "Catppuccin Mocha",
  appearance: "dark",
  colors: {
    background: "#1e1e2e",
    foreground: "#cdd6f4",
    raised: "#313244",
    control: "#45475a",
    border: "#45475a",
    accent: "#cba6f7",
    mutedForeground: "#a6adc8",
    ring: "#6c7086",
  },
};

const MOCHA_FORK_CONTRIBUTION: PluginThemeContribution = {
  ...MOCHA_CONTRIBUTION,
  colors: { ...MOCHA_CONTRIBUTION.colors, background: "#11111b", accent: "#f5c2e7" },
};

const MOCHA_ID = "catppuccin/theme/mocha";

function themeBundle(contribution: PluginThemeContribution): string {
  return `(function() {
    return { default: function(plugin) {
      plugin.addTheme(${JSON.stringify(contribution)});
      return function() {};
    } };
  })`;
}

function createFakeClient(): DaemonClient {
  return new DaemonClient({
    url: "ws://127.0.0.1:1",
    clientId: "appearance-provider-test",
    reconnect: { enabled: false },
  });
}

function installThemePlugin(serverId: string, contribution: PluginThemeContribution): void {
  const client = createFakeClient();
  pluginExecutionApprovals.setDecision(serverId, "catppuccin", "approved");
  pluginRegistry.installCatalog(
    serverId,
    [
      catalogFixture({
        id: "catppuccin",
        requirements: { paseo: `>=${appPackage.version}` },
        clientBundle: themeBundle(contribution),
      }),
    ],
    { client, audio: { play: async () => 0 } },
  );
  pluginRegistry.setCatalogStatus(serverId, "ready");
}

function setHostServerInfo(serverId: string, pluginsSupported: boolean): void {
  useSessionStore.setState((state) => ({
    sessions: {
      ...state.sessions,
      [serverId]: {
        ...(state.sessions[serverId] ?? {
          serverInfo: null,
          projects: new Map(),
          workspaces: new Map(),
          agents: new Map(),
          queuedMessages: new Map(),
          workspacesLoaded: false,
          agentsLoaded: false,
        }),
        serverInfo: {
          serverId,
          hostname: serverId,
          version: "0.20.3",
          capabilities: { providers: [] },
          features: { plugins: pluginsSupported, pluginThemes: pluginsSupported },
        } as NonNullable<(typeof state.sessions)[string]["serverInfo"]>,
      },
    },
  }));
}

async function setHostProfiles(serverIds: readonly string[]): Promise<void> {
  const store = getHostRuntimeStore();
  for (const host of store.getHosts()) {
    if (!serverIds.includes(host.serverId)) {
      await store.removeHost(host.serverId);
    }
  }
  for (const [index, serverId] of serverIds.entries()) {
    if (!store.getHosts().some((host) => host.serverId === serverId)) {
      await store.upsertConnectionFromListen({
        serverId,
        hostname: serverId,
        listenAddress: `127.0.0.1:${59990 + index}`,
      });
    }
  }
}

interface ProbeSnapshot {
  selectedServerId: string | null;
  selectedSwatch: string | null;
  selectedOptionId: string | null;
  systemSelected: boolean;
  theme: string;
}

let latestProbe: ProbeSnapshot | null = null;
const recordedSelections: Array<{ serverId: string | null; swatch: string | null }> = [];
let selectBuiltInFn: ((id: string) => void) | null = null;
let resetSettingsFn: (() => Promise<void>) | null = null;

function Probe() {
  const { settings, resetSettings } = useAppSettings();
  const { selected } = useContributedThemes();
  const options = useThemeOptions();
  const systemOption = options.find((option) => option.id === "system");

  latestProbe = {
    selectedServerId: selected?.serverId ?? null,
    selectedSwatch: selected?.swatch ?? null,
    selectedOptionId: options.find((option) => option.selected)?.id ?? null,
    systemSelected: systemOption?.selected ?? false,
    theme: settings.theme,
  };
  recordedSelections.push({
    serverId: selected?.serverId ?? null,
    swatch: selected?.swatch ?? null,
  });
  selectBuiltInFn = (id: string) => {
    const option = options.find((candidate) => candidate.id === id);
    if (!option) throw new Error(`No "${id}" theme in the picker`);
    option.select();
  };
  resetSettingsFn = resetSettings;
  return null;
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function flushEffects(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function mountProvider(wrapper?: (children: ReactNode) => ReactNode): Promise<QueryClient> {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const tree = (
    <QueryClientProvider client={queryClient}>
      <AppearanceProvider>
        <Probe />
      </AppearanceProvider>
    </QueryClientProvider>
  );
  await act(async () => {
    root!.render(wrapper ? wrapper(tree) : tree);
  });
  await flushEffects();
  return queryClient;
}

async function readStoredAppSettings(): Promise<Record<string, unknown> | null> {
  const raw = await AsyncStorage.getItem(APP_SETTINGS_KEY);
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
}

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  latestProbe = null;
  recordedSelections.length = 0;
  selectBuiltInFn = null;
  resetSettingsFn = null;
  pluginRegistry.removeHost("host-a");
  pluginRegistry.removeHost("host-z");
  pluginExecutionApprovals.clearHost("host-a");
  pluginExecutionApprovals.clearHost("host-z");
  for (const host of getHostRuntimeStore().getHosts()) {
    await getHostRuntimeStore().removeHost(host.serverId);
  }
  useSessionStore.setState({ sessions: {} });
  await AsyncStorage.clear();
});

describe("AppearanceProvider pluginThemeSnapshot lifecycle", () => {
  // This test must run before `getHostRuntimeStore().boot()` so `isHostRegistryLoaded()` starts false.
  it("keeps the cached snapshot while the host registry has not hydrated yet", async () => {
    expect(getHostRuntimeStore().isHostRegistryLoaded()).toBe(false);
    await AsyncStorage.setItem(
      APP_SETTINGS_KEY,
      JSON.stringify({
        theme: "plugin",
        pluginThemeId: MOCHA_ID,
        pluginThemeSnapshot: { id: MOCHA_ID, serverId: "host-a", contribution: MOCHA_CONTRIBUTION },
      }),
    );

    await mountProvider();

    expect(latestProbe?.selectedServerId).toBe("host-a");
    expect(latestProbe?.selectedSwatch).toBe("#1e1e2e");
    expect(latestProbe?.systemSelected).toBe(false);
    expect((await readStoredAppSettings())?.pluginThemeSnapshot).not.toBeNull();
  });

  it("clears the snapshot when its host reports features.plugins === false", async () => {
    await getHostRuntimeStore().boot();
    await setHostProfiles(["host-a"]);
    setHostServerInfo("host-a", false);
    await AsyncStorage.setItem(
      APP_SETTINGS_KEY,
      JSON.stringify({
        theme: "plugin",
        pluginThemeId: MOCHA_ID,
        pluginThemeSnapshot: { id: MOCHA_ID, serverId: "host-a", contribution: MOCHA_CONTRIBUTION },
      }),
    );

    await mountProvider();
    await act(async () => {
      // Mirrors startPluginCatalogSync when supported === false.
      pluginRegistry.removeHost("host-a");
      pluginRegistry.setCatalogStatus("host-a", "ready");
    });
    await flushEffects();

    expect(latestProbe?.selectedSwatch).toBeNull();
    expect(latestProbe?.systemSelected).toBe(true);
    expect((await readStoredAppSettings())?.pluginThemeSnapshot).toBeNull();
  });

  it("clears the snapshot and falls back to System once hydrated hosts exclude its serverId", async () => {
    await getHostRuntimeStore().boot();
    await setHostProfiles(["host-a"]);
    await AsyncStorage.setItem(
      APP_SETTINGS_KEY,
      JSON.stringify({
        theme: "plugin",
        pluginThemeId: MOCHA_ID,
        pluginThemeSnapshot: { id: MOCHA_ID, serverId: "host-a", contribution: MOCHA_CONTRIBUTION },
      }),
    );

    await mountProvider();
    expect(latestProbe?.selectedSwatch).toBe("#1e1e2e");
    expect(latestProbe?.systemSelected).toBe(false);

    await act(async () => {
      await setHostProfiles([]);
    });
    await flushEffects();

    expect(latestProbe?.selectedSwatch).toBeNull();
    expect(latestProbe?.systemSelected).toBe(true);
    expect((await readStoredAppSettings())?.pluginThemeSnapshot).toBeNull();
  });

  it("clears the snapshot on cold mount when the hydrated host list already lacks its serverId", async () => {
    await getHostRuntimeStore().boot();
    await setHostProfiles(["host-z"]);
    await AsyncStorage.setItem(
      APP_SETTINGS_KEY,
      JSON.stringify({
        theme: "plugin",
        pluginThemeId: MOCHA_ID,
        pluginThemeSnapshot: { id: MOCHA_ID, serverId: "host-a", contribution: MOCHA_CONTRIBUTION },
      }),
    );

    await mountProvider();

    expect(latestProbe?.selectedSwatch).toBeNull();
    expect(latestProbe?.systemSelected).toBe(true);
    expect((await readStoredAppSettings())?.pluginThemeSnapshot).toBeNull();
  });

  it("prefers the snapshot host synchronously when two hosts already loaded before render", async () => {
    await getHostRuntimeStore().boot();
    await setHostProfiles(["host-a", "host-z"]);
    setHostServerInfo("host-a", true);
    setHostServerInfo("host-z", true);
    installThemePlugin("host-a", MOCHA_FORK_CONTRIBUTION);
    installThemePlugin("host-z", MOCHA_CONTRIBUTION);
    await AsyncStorage.setItem(
      APP_SETTINGS_KEY,
      JSON.stringify({
        theme: "plugin",
        pluginThemeId: MOCHA_ID,
        pluginThemeSnapshot: { id: MOCHA_ID, serverId: "host-z", contribution: MOCHA_CONTRIBUTION },
      }),
    );

    await mountProvider();

    expect(recordedSelections).not.toContainEqual({ serverId: "host-a", swatch: "#11111b" });
    expect(latestProbe?.selectedServerId).toBe("host-z");
    expect(latestProbe?.selectedSwatch).toBe("#1e1e2e");
    expect((await readStoredAppSettings())?.pluginThemeSnapshot).toEqual({
      id: MOCHA_ID,
      serverId: "host-z",
      contribution: MOCHA_CONTRIBUTION,
    });
  });

  it("refreshes snapshot colors on live plugin update, clears on built-in switch, and clears on resetSettings", async () => {
    await getHostRuntimeStore().boot();
    await setHostProfiles(["host-a"]);
    setHostServerInfo("host-a", true);
    installThemePlugin("host-a", MOCHA_CONTRIBUTION);
    await AsyncStorage.setItem(
      APP_SETTINGS_KEY,
      JSON.stringify({
        theme: "plugin",
        pluginThemeId: MOCHA_ID,
        pluginThemeSnapshot: { id: MOCHA_ID, serverId: "host-a", contribution: MOCHA_CONTRIBUTION },
      }),
    );

    await mountProvider();

    await act(async () => {
      installThemePlugin("host-a", MOCHA_FORK_CONTRIBUTION);
    });
    await flushEffects();
    expect(latestProbe?.selectedSwatch).toBe("#11111b");
    expect((await readStoredAppSettings())?.pluginThemeSnapshot).toEqual({
      id: MOCHA_ID,
      serverId: "host-a",
      contribution: MOCHA_FORK_CONTRIBUTION,
    });

    await act(async () => {
      selectBuiltInFn?.("dark");
    });
    await flushEffects();
    expect(latestProbe?.theme).toBe("dark");
    expect(latestProbe?.selectedSwatch).toBeNull();
    expect((await readStoredAppSettings())?.pluginThemeSnapshot).toBeNull();

    // Re-seed a plugin theme snapshot and verify resetSettings() wipes it cleanly.
    await AsyncStorage.setItem(
      APP_SETTINGS_KEY,
      JSON.stringify({
        theme: "plugin",
        pluginThemeId: MOCHA_ID,
        pluginThemeSnapshot: { id: MOCHA_ID, serverId: "host-a", contribution: MOCHA_CONTRIBUTION },
      }),
    );
    await act(async () => {
      await resetSettingsFn?.();
    });
    await flushEffects();
    const afterReset = await readStoredAppSettings();
    expect(afterReset?.theme).toBe("system");
    expect(afterReset?.pluginThemeId).toBeNull();
    expect(afterReset?.pluginThemeSnapshot).toBeNull();
  });
});

describe("AppearanceProvider System dark side", () => {
  const PURE_BLACK = darkPureBlackTheme.colors.surface0;
  const TEAL = darkTheme.colors.surface0;
  const surface = (name: "light" | "dark" | (typeof THEME_TO_UNISTYLES)["dark"]) =>
    UnistylesRuntime.getTheme(name).colors.surface0;

  /** Picks a tile and waits until that tile is selected and `saved` is what storage holds. */
  async function select(id: string, saved: string): Promise<void> {
    if (!selectBuiltInFn) throw new Error("The theme picker is not mounted");
    const pick = selectBuiltInFn;
    await act(async () => pick(id));
    await vi.waitFor(async () => {
      expect(latestProbe).toMatchObject({ theme: saved, selectedOptionId: id });
      expect((await readStoredAppSettings())?.theme).toBe(saved);
    });
  }

  it("is pure black on a new install", async () => {
    await mountProvider();

    expect(latestProbe).toMatchObject({ theme: "system", systemSelected: true });
    expect(UnistylesRuntime.hasAdaptiveThemes).toBe(true);
    expect(surface("dark")).toBe(PURE_BLACK);
    expect(surface("light")).toBe("#ffffff");
  });

  it("stays teal for an existing install until it leaves System", async () => {
    await AsyncStorage.setItem(APP_SETTINGS_KEY, JSON.stringify({ theme: "auto" }));
    await mountProvider();

    expect(latestProbe).toMatchObject({ theme: "auto", systemSelected: true });
    expect(UnistylesRuntime.hasAdaptiveThemes).toBe(true);
    expect(surface("dark")).toBe(TEAL);

    await select("system", "auto");
    expect(surface("dark")).toBe(TEAL);

    await select("light", "light");
    expect(UnistylesRuntime.hasAdaptiveThemes).toBe(false);

    await select("system", "system");
    expect(UnistylesRuntime.hasAdaptiveThemes).toBe(true);
    expect(surface("dark")).toBe(PURE_BLACK);
  });

  it("leaves the Dark theme teal", async () => {
    await mountProvider();
    await select("dark", "dark");

    expect(UnistylesRuntime.hasAdaptiveThemes).toBe(false);
    expect(UnistylesRuntime.themeName).toBe(THEME_TO_UNISTYLES.dark);
    expect(surface(THEME_TO_UNISTYLES.dark)).toBe(TEAL);
  });

  it("renders children on the first commit when settings are synchronously hydrated", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
      ...DEFAULT_CLIENT_SETTINGS,
      theme: "claude",
    });

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    let childPresentOnFirstCommit = false;
    function FirstCommitObserver() {
      useLayoutEffect(() => {
        childPresentOnFirstCommit = container?.querySelector("[data-hydrated-child]") !== null;
      }, []);
      return null;
    }

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <AppearanceProvider>
            <div data-hydrated-child="true">
              <Probe />
            </div>
          </AppearanceProvider>
          <FirstCommitObserver />
        </QueryClientProvider>,
      );
    });

    expect(childPresentOnFirstCommit).toBe(true);
    expect(UnistylesRuntime.themeName).toBe(THEME_TO_UNISTYLES.claude);

    await select("light", "light");
    expect(UnistylesRuntime.themeName).toBe("light");
  });
});
