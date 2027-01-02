import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { withFreshness } from "@/data/query";
import { describe, expect, it, vi } from "vitest";
import type { PlatformOSType } from "react-native";
import { SETTINGS_MIGRATIONS_KEY } from "./keys";
import { DEFAULT_NOTIFICATION_PREFERENCES } from "@getpaseo/protocol/notification-preferences";
import {
  APP_SETTINGS_KEY,
  APP_SETTINGS_QUERY_KEY,
  createAppSettingsQueryOptions,
  DEFAULT_APP_SETTINGS,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_CONTENT_FONT_SIZE,
  DEFAULT_UI_BASE_FONT_SIZE,
  loadAppSettingsFromStorage,
  loadSettingsFromStorage,
  parseClampedFontSize,
  parseTerminalScrollbackLines,
  resetAppSettings,
  resolveContentMaxWidth,
  sanitizeFontFamily,
  saveAppSettings,
  type KeyValueStorage,
  type SettingsDeps,
} from "./storage";
import { createFakeDesktopBridge, createInMemoryKeyValueStorage } from "./fakes";
import {
  DEFAULT_SIDEBAR_ROW_ITEMS,
  SIDEBAR_ROW_ITEMS,
} from "@/components/sidebar/display-preferences/row-items";
import { DEFAULT_CONTENT_MAX_WIDTH, THEME_OPTIONS } from "@/styles/theme";

interface PlatformFontDefaults {
  platform: PlatformOSType;
  ui: number;
  content: number;
  code: number;
}

const LEGACY_SETTINGS_KEY = "@paseo:settings";

const MOCHA_SNAPSHOT = {
  id: "catppuccin/theme/mocha",
  serverId: "host-a",
  contribution: {
    id: "mocha",
    name: "Catppuccin Mocha",
    appearance: "dark" as const,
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
  },
};

function makeDeps(
  overrides: {
    storage?: ReturnType<typeof createInMemoryKeyValueStorage>;
    desktop?: ReturnType<typeof createFakeDesktopBridge>;
  } = {},
): SettingsDeps & {
  storage: ReturnType<typeof createInMemoryKeyValueStorage>;
  desktop: ReturnType<typeof createFakeDesktopBridge>;
} {
  return {
    storage: overrides.storage ?? createInMemoryKeyValueStorage(),
    desktop: overrides.desktop ?? createFakeDesktopBridge(),
  };
}

describe("loadAppSettingsFromStorage", () => {
  it("persists file panel associations, including panels absent from this host", async () => {
    const deps = makeDeps();
    const queryClient = new QueryClient();
    const filePanelAssociations = {
      "ext:md": "builtin:markdown",
      "name:Dockerfile": "plugin:absent/container",
    };
    await saveAppSettings({ queryClient, deps, updates: { filePanelAssociations } });
    expect((await loadAppSettingsFromStorage(deps)).filePanelAssociations).toEqual(
      filePanelAssociations,
    );
  });

  it.each([undefined, null, [], "invalid", { "ext:md": 42 }])(
    "defaults malformed file panel associations without discarding other settings: %j",
    async (filePanelAssociations) => {
      const deps = makeDeps({
        storage: createInMemoryKeyValueStorage({
          [APP_SETTINGS_KEY]: JSON.stringify({ filePanelAssociations, vimKeybindings: true }),
        }),
      });
      const settings = await loadAppSettingsFromStorage(deps);
      expect(settings.filePanelAssociations).toEqual({});
      expect(settings.vimKeybindings).toBe(true);
    },
  );

  it("preserves a persisted steer send behavior", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        "@paseo:app-settings": JSON.stringify({ sendBehavior: "steer" }),
      }),
    });
    expect((await loadAppSettingsFromStorage(deps)).sendBehavior).toBe("steer");
  });

  it("keeps valid settings when another build wrote unknown fields or enum values", async () => {
    const stored = {
      theme: "dark",
      contentFontSize: 16,
      sendBehavior: "future-mode",
      futureSetting: { enabled: true },
      sidebarRowItems: { host: false, futureRowItem: true },
    };
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify(stored),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.theme).toBe("dark");
    expect(result.sendBehavior).toBe(DEFAULT_CLIENT_SETTINGS.sendBehavior);
    expect(result.sidebarRowItems.host).toBe(false);
    // Settings saved before the item existed show the count.
    expect(result.sidebarRowItems.waitingCount).toBe(true);
    expect(result.sidebarRowItems.heartbeats).toBe(true);
    expect(JSON.parse(deps.storage.entries.get(APP_SETTINGS_KEY) ?? "null")).toEqual(stored);
  });
  it("migrates a stored interrupt to steer and persists it", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ sendBehavior: "interrupt" }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.sendBehavior).toBe("steer");
    expect(JSON.parse(deps.storage.entries.get(APP_SETTINGS_KEY) ?? "{}").sendBehavior).toBe(
      "steer",
    );
    expect(JSON.parse(deps.storage.entries.get(APP_SETTINGS_KEY) ?? "{}")).not.toHaveProperty(
      "needsWrite",
    );
  });

  it("keeps an explicit services choice over the legacy scripts fallback", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({
          contentFontSize: 16,
          sidebarRowItems: { scripts: false, services: true },
        }),
      }),
    });

    expect((await loadAppSettingsFromStorage(deps)).sidebarRowItems.services).toBe(true);

    await saveAppSettings({
      queryClient: new QueryClient(),
      updates: {
        sidebarRowItems: { ...DEFAULT_SIDEBAR_ROW_ITEMS, services: true },
      },
      deps,
    });

    expect((await loadAppSettingsFromStorage(deps)).sidebarRowItems.services).toBe(true);
  });

  it("keeps an interrupt the user picked after the migration ran", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ sendBehavior: "interrupt" }),
      }),
    });
    await loadAppSettingsFromStorage(deps);
    await saveAppSettings({
      queryClient: new QueryClient(),
      updates: { sendBehavior: "interrupt" },
      deps,
    });

    expect((await loadAppSettingsFromStorage(deps)).sendBehavior).toBe("interrupt");
  });

  it("starts a new install on System", async () => {
    const deps = makeDeps();

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.theme).toBe("system");
    expect(JSON.parse(deps.storage.entries.get(APP_SETTINGS_KEY) ?? "null").theme).toBe("system");
  });

  it.each([
    ["the older System theme", APP_SETTINGS_KEY, { theme: "auto" }],
    ["no theme", APP_SETTINGS_KEY, { sendBehavior: "queue" }],
    ["a theme this version does not know", APP_SETTINGS_KEY, { theme: "retired" }],
    ["no theme under the legacy key", LEGACY_SETTINGS_KEY, { sendBehavior: "queue" }],
  ])("keeps an existing install with %s on the older System look", async (_case, key, stored) => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({ [key]: JSON.stringify(stored) }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.theme).toBe("auto");
  });

  it.each(THEME_OPTIONS)("loads the persisted $name theme", async ({ name }) => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ theme: name }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.theme).toBe(name);
  });

  it("seeds storage with the client defaults when nothing is persisted", async () => {
    const deps = makeDeps();

    const result = await loadAppSettingsFromStorage(deps);

    expect(result).toEqual(DEFAULT_CLIENT_SETTINGS);
    expect(DEFAULT_CLIENT_SETTINGS.language).toBe("system");
    expect(DEFAULT_CLIENT_SETTINGS.chatDisplay).toBe("collapseTurns");
    expect(JSON.parse(deps.storage.entries.get(APP_SETTINGS_KEY) ?? "null")).toEqual(
      DEFAULT_CLIENT_SETTINGS,
    );
  });

  it("defaults language to system when storage is empty", async () => {
    const deps = makeDeps();

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.language).toBe("system");
  });

  it("defaults workspace title source to title when storage is empty", async () => {
    const deps = makeDeps();

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.workspaceTitleSource).toBe("title");
  });

  it("enables the chat outline by default", async () => {
    const deps = makeDeps();

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.chatOutlineEnabled).toBe(true);
  });

  it("loads a disabled chat outline preference", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ chatOutlineEnabled: false }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.chatOutlineEnabled).toBe(false);
  });

  it("uses Enter to send by default", async () => {
    const deps = makeDeps();

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.sendShortcut).toBe("enter");
    expect(DEFAULT_CLIENT_SETTINGS.sendShortcut).toBe("enter");
  });

  it("loads the modifier Enter send preference", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ sendShortcut: "mod-enter" }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.sendShortcut).toBe("mod-enter");
  });

  it("falls back to Enter when the stored send shortcut is invalid", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ sendShortcut: "yes" }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.sendShortcut).toBe("enter");
  });

  it("defaults sidebar navigation items to an empty preference list", async () => {
    const deps = makeDeps();

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.sidebarNavItems).toEqual([]);
  });

  it("loads stored sidebar navigation items in order", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({
          sidebarNavItems: [
            { key: "history", visible: false },
            { key: "new-workspace", visible: true },
          ],
        }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.sidebarNavItems).toEqual([
      { key: "history", visible: false },
      { key: "new-workspace", visible: true },
    ]);
  });

  it("falls back to the default sidebar navigation items when the stored list is malformed", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ sidebarNavItems: [{ key: 3 }] }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.sidebarNavItems).toEqual([]);
  });

  it("loads stored sidebar footer items in order and defaults them to empty", async () => {
    expect((await loadAppSettingsFromStorage(makeDeps())).sidebarFooterItems).toEqual([]);

    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({
          sidebarFooterItems: [
            // A footer button that was configurable once; the sidebar model skips it.
            { key: "help", visible: false },
            { key: "plugin:sync:status", visible: true },
            { key: "usage", visible: false },
          ],
        }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.sidebarFooterItems).toEqual([
      { key: "help", visible: false },
      { key: "plugin:sync:status", visible: true },
      { key: "usage", visible: false },
    ]);
  });

  it("loads legacy usage pins in order and defaults a fresh device to source defaults", async () => {
    expect((await loadAppSettingsFromStorage(makeDeps())).usage).toEqual({
      displayAs: "used",
      pins: null,
      serverId: null,
      cardOrder: [],
      cardVisibility: {},
    });

    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({
          usage: {
            displayAs: "remaining",
            pinned: [
              { sourceId: "codex", windowId: "weekly" },
              { sourceId: "claude", windowId: "five-hour" },
            ],
            serverId: "server",
          },
        }),
      }),
    });

    expect((await loadAppSettingsFromStorage(deps)).usage).toEqual({
      displayAs: "remaining",
      pins: [
        { sourceId: "codex", windowId: "weekly" },
        { sourceId: "claude", windowId: "five-hour" },
      ],
      serverId: "server",
      cardOrder: [],
      cardVisibility: {},
    });
  });

  it("loads an explicitly empty usage selection without restoring defaults", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({
          usage: { displayAs: "remaining", pins: [], serverId: "server" },
        }),
      }),
    });
    expect((await loadAppSettingsFromStorage(deps)).usage).toEqual({
      displayAs: "remaining",
      pins: [],
      serverId: "server",
      cardOrder: [],
      cardVisibility: {},
    });
  });

  it("keeps valid usage preferences when one field is malformed", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({
          usage: {
            displayAs: "percent",
            pinned: [{ sourceId: "claude", windowId: "weekly" }],
            serverId: 42,
          },
        }),
      }),
    });

    expect((await loadAppSettingsFromStorage(deps)).usage).toEqual({
      displayAs: "used",
      pins: [{ sourceId: "claude", windowId: "weekly" }],
      serverId: null,
      cardOrder: [],
      cardVisibility: {},
    });
  });

  it("collapses legacy diff destinations into the former Explorer choice", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({
          openInSidePane: { explorerChanges: true, changesLinks: false },
        }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.openInSidePane.diffs).toBe(true);
    expect(result.openInSidePane).not.toHaveProperty("explorerChanges");
    expect(result.openInSidePane).not.toHaveProperty("changesLinks");
  });

  it("defaults PRs to Explorer and preserves the legacy side choice", async () => {
    const defaults = await loadAppSettingsFromStorage(makeDeps());
    const legacySide = await loadAppSettingsFromStorage(
      makeDeps({
        storage: createInMemoryKeyValueStorage({
          [APP_SETTINGS_KEY]: JSON.stringify({ openInSidePane: { pullRequests: true } }),
        }),
      }),
    );

    expect(defaults.pullRequestOpenLocation).toBe("explorer");
    expect(legacySide.pullRequestOpenLocation).toBe("side");
    expect(legacySide.openInSidePane).not.toHaveProperty("pullRequests");
  });

  it("loads configured terminal scrollback lines from app settings", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ terminalScrollbackLines: 42_000 }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.terminalScrollbackLines).toBe(42_000);
  });

  it("loads configured workspace title source from app settings", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ workspaceTitleSource: "branch" }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.workspaceTitleSource).toBe("branch");
  });

  it("drops an unknown workspace title source back to title", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ workspaceTitleSource: "directory" }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.workspaceTitleSource).toBe("title");
  });

  it("normalizes terminal scrollback lines from storage", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ terminalScrollbackLines: 1_000_000.9 }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.terminalScrollbackLines).toBe(1_000_000);
  });

  it("migrates the legacy theme key into the new settings object", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [LEGACY_SETTINGS_KEY]: JSON.stringify({
          theme: "dark",
          manageBuiltInDaemon: false,
          releaseChannel: "nightly",
        }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result).toEqual({
      ...DEFAULT_CLIENT_SETTINGS,
      theme: "dark",
      contentFontSize: DEFAULT_UI_BASE_FONT_SIZE,
      chatDisplay: "full",
    });
    expect(JSON.parse(deps.storage.entries.get(APP_SETTINGS_KEY) ?? "null")).toEqual({
      manageBuiltInDaemon: false,
      releaseChannel: "nightly",
      ...result,
    });
  });

  it("preserves the legacy key's explicit interface size as content size", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [LEGACY_SETTINGS_KEY]: JSON.stringify({ uiBaseFontSize: 17 }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.uiBaseFontSize).toBe(17);
    expect(result.contentFontSize).toBe(17);
    expect(JSON.parse(deps.storage.entries.get(APP_SETTINGS_KEY) ?? "null")).toMatchObject({
      uiBaseFontSize: 17,
      contentFontSize: 17,
    });
  });

  it("preserves the legacy interface scale as content size", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [LEGACY_SETTINGS_KEY]: JSON.stringify({ uiFontSize: 17 }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.uiBaseFontSize).toBe(15);
    expect(result.contentFontSize).toBe(15);
    expect(JSON.parse(deps.storage.entries.get(APP_SETTINGS_KEY) ?? "null")).toMatchObject({
      uiBaseFontSize: 15,
      contentFontSize: 15,
    });
  });

  it("loads a persisted explicit language", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ language: "zh-CN" }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.language).toBe("zh-CN");
  });

  it("drops an unknown persisted language back to system", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ language: "klingon" }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.language).toBe("system");
  });
});

describe("saveAppSettings", () => {
  it("applies consecutive functional updates to the latest cached settings", async () => {
    const deps = makeDeps();
    const queryClient = new QueryClient();
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS);

    await Promise.all([
      saveAppSettings({
        queryClient,
        updates: (current) => ({
          sidebarNavItems: [...current.sidebarNavItems, { key: "history", visible: false }],
        }),
        deps,
      }),
      saveAppSettings({
        queryClient,
        updates: (current) => ({
          sidebarNavItems: [...current.sidebarNavItems, { key: "search", visible: true }],
        }),
        deps,
      }),
    ]);

    expect(queryClient.getQueryData(APP_SETTINGS_QUERY_KEY)).toMatchObject({
      sidebarNavItems: [
        { key: "history", visible: false },
        { key: "search", visible: true },
      ],
    });
    expect(JSON.parse(deps.storage.entries.get(APP_SETTINGS_KEY) ?? "null")).toMatchObject({
      sidebarNavItems: [
        { key: "history", visible: false },
        { key: "search", visible: true },
      ],
    });
  });

  it("reconciles legacy-only storage once for a seeded query and skips remount reads after success", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [LEGACY_SETTINGS_KEY]: JSON.stringify({ theme: "claude", uiBaseFontSize: 17 }),
      }),
    });
    const queryClient = new QueryClient();
    let loaderCalls = 0;
    const options = withFreshness(
      createAppSettingsQueryOptions({
        initialSettings: DEFAULT_CLIENT_SETTINGS,
        queryFn: ({ signal }) => {
          loaderCalls += 1;
          return loadAppSettingsFromStorage(deps, { signal });
        },
      }),
    );

    const firstDone = new Promise<void>((resolve) => {
      const observer = new QueryObserver(queryClient, options);
      const unsubscribe = observer.subscribe((result) => {
        if (!result.isFetching && result.dataUpdatedAt > 0) {
          unsubscribe();
          observer.destroy();
          resolve();
        }
      });
    });

    await firstDone;
    expect(loaderCalls).toBe(1);
    expect(queryClient.getQueryData(APP_SETTINGS_QUERY_KEY)).toMatchObject({
      theme: "claude",
      uiBaseFontSize: 17,
      contentFontSize: 17,
    });

    const remount = new QueryObserver(queryClient, options);
    const remountUnsub = remount.subscribe(() => {});
    await Promise.resolve();
    expect(loaderCalls).toBe(1);
    remountUnsub();
    remount.destroy();
  });

  it("prevents a delayed startup read from clobbering saveAppSettings or resetAppSettings", async () => {
    for (const action of ["save", "reset"] as const) {
      let releaseStartupRead: ((value: string | null) => void) | null = null;
      let startupReadStarted = false;
      let resolveStartupDone!: () => void;
      const startupDone = new Promise<void>((resolve) => {
        resolveStartupDone = resolve;
      });
      const baseStorage = createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ theme: "claude", sendBehavior: "interrupt" }),
      });
      const delayedStorage: KeyValueStorage = {
        getItem: (key) => {
          if (key === APP_SETTINGS_KEY && !startupReadStarted) {
            startupReadStarted = true;
            return new Promise<string | null>((resolve) => {
              releaseStartupRead = resolve;
            });
          }
          return baseStorage.getItem(key);
        },
        setItem: (key, value) => baseStorage.setItem(key, value),
        removeItem: (key) => baseStorage.removeItem(key),
      };
      const deps: SettingsDeps = {
        storage: delayedStorage,
        desktop: createFakeDesktopBridge(),
      };
      const queryClient = new QueryClient();
      const options = withFreshness(
        createAppSettingsQueryOptions({
          initialSettings: { ...DEFAULT_CLIENT_SETTINGS, theme: "claude" },
          queryFn: ({ signal }) =>
            loadAppSettingsFromStorage(deps, { signal }).finally(resolveStartupDone),
        }),
      );

      const observer = new QueryObserver(queryClient, options);
      const unsubscribe = observer.subscribe(() => {});
      expect(releaseStartupRead).not.toBeNull();

      const expectedTheme = action === "save" ? "light" : "system";
      const mutation =
        action === "save"
          ? saveAppSettings({ queryClient, updates: { theme: "light" }, deps })
          : resetAppSettings({ queryClient, deps });
      await mutation;

      releaseStartupRead!(JSON.stringify({ theme: "claude", sendBehavior: "interrupt" }));
      await startupDone;

      expect(queryClient.getQueryData(APP_SETTINGS_QUERY_KEY)).toMatchObject({
        theme: expectedTheme,
      });
      expect(JSON.parse(baseStorage.entries.get(APP_SETTINGS_KEY) ?? "null")).toMatchObject({
        theme: expectedTheme,
      });
      unsubscribe();
      observer.destroy();
    }
  });

  it("preserves legacy preferences when saving an edit before a delayed startup read finishes", async () => {
    let releaseStartupRead: ((value: string | null) => void) | null = null;
    let startupReadStarted = false;
    let resolveStartupDone!: () => void;
    const startupDone = new Promise<void>((resolve) => {
      resolveStartupDone = resolve;
    });
    const baseStorage = createInMemoryKeyValueStorage({
      [LEGACY_SETTINGS_KEY]: JSON.stringify({ theme: "claude", uiBaseFontSize: 17 }),
    });
    const delayedStorage: KeyValueStorage = {
      getItem: (key) => {
        if (key === APP_SETTINGS_KEY && !startupReadStarted) {
          startupReadStarted = true;
          return new Promise<string | null>((resolve) => {
            releaseStartupRead = resolve;
          });
        }
        return baseStorage.getItem(key);
      },
      setItem: (key, value) => baseStorage.setItem(key, value),
      removeItem: (key) => baseStorage.removeItem(key),
    };
    const deps: SettingsDeps = {
      storage: delayedStorage,
      desktop: createFakeDesktopBridge(),
    };
    const queryClient = new QueryClient();
    const options = withFreshness(
      createAppSettingsQueryOptions({
        initialSettings: DEFAULT_CLIENT_SETTINGS,
        queryFn: ({ signal }) =>
          loadAppSettingsFromStorage(deps, { signal }).finally(resolveStartupDone),
      }),
    );

    const observer = new QueryObserver(queryClient, options);
    const unsubscribe = observer.subscribe(() => {});
    expect(releaseStartupRead).not.toBeNull();

    await saveAppSettings({ queryClient, updates: { theme: "light" }, deps });
    releaseStartupRead!(null);
    await startupDone;

    expect(queryClient.getQueryData(APP_SETTINGS_QUERY_KEY)).toMatchObject({
      theme: "light",
      uiBaseFontSize: 17,
      contentFontSize: 17,
    });
    expect(JSON.parse(baseStorage.entries.get(APP_SETTINGS_KEY) ?? "null")).toMatchObject({
      theme: "light",
      uiBaseFontSize: 17,
      contentFontSize: 17,
    });
    unsubscribe();
    observer.destroy();
  });

  it("serializes overlapping functional updates against a zero-timestamp seed and delayed recovery", async () => {
    let releaseStartupRead: ((value: string | null) => void) | null = null;
    let startupReadStarted = false;
    let resolveStartupDone!: () => void;
    const startupDone = new Promise<void>((resolve) => {
      resolveStartupDone = resolve;
    });
    const baseStorage = createInMemoryKeyValueStorage({
      [LEGACY_SETTINGS_KEY]: JSON.stringify({ theme: "claude", uiBaseFontSize: 17 }),
    });
    const delayedStorage: KeyValueStorage = {
      getItem: (key) => {
        if (key === APP_SETTINGS_KEY && !startupReadStarted) {
          startupReadStarted = true;
          return new Promise<string | null>((resolve) => {
            releaseStartupRead = resolve;
          });
        }
        return baseStorage.getItem(key);
      },
      setItem: (key, value) => baseStorage.setItem(key, value),
      removeItem: (key) => baseStorage.removeItem(key),
    };
    const deps: SettingsDeps = {
      storage: delayedStorage,
      desktop: createFakeDesktopBridge(),
    };
    const queryClient = new QueryClient();
    const options = withFreshness(
      createAppSettingsQueryOptions({
        initialSettings: DEFAULT_CLIENT_SETTINGS,
        queryFn: ({ signal }) =>
          loadAppSettingsFromStorage(deps, { signal }).finally(resolveStartupDone),
      }),
    );

    const observer = new QueryObserver(queryClient, options);
    const unsubscribe = observer.subscribe(() => {});
    expect(releaseStartupRead).not.toBeNull();

    const saves = Promise.all([
      saveAppSettings({
        queryClient,
        updates: (current) => ({
          sidebarNavItems: [...current.sidebarNavItems, { key: "history", visible: false }],
        }),
        deps,
      }),
      saveAppSettings({
        queryClient,
        updates: (current) => ({
          sidebarNavItems: [...current.sidebarNavItems, { key: "search", visible: true }],
        }),
        deps,
      }),
    ]);

    releaseStartupRead!(null);
    await Promise.all([saves, startupDone]);

    expect(queryClient.getQueryData(APP_SETTINGS_QUERY_KEY)).toMatchObject({
      theme: "claude",
      uiBaseFontSize: 17,
      contentFontSize: 17,
      sidebarNavItems: [
        { key: "history", visible: false },
        { key: "search", visible: true },
      ],
    });
    expect(JSON.parse(baseStorage.entries.get(APP_SETTINGS_KEY) ?? "null")).toMatchObject({
      theme: "claude",
      uiBaseFontSize: 17,
      contentFontSize: 17,
      sidebarNavItems: [
        { key: "history", visible: false },
        { key: "search", visible: true },
      ],
    });
    unsubscribe();
    observer.destroy();
  });
});

describe("loadSettingsFromStorage", () => {
  it("defaults built-in daemon management to enabled when storage is empty", async () => {
    const deps = makeDeps();

    const result = await loadSettingsFromStorage(deps);

    expect(result).toEqual(DEFAULT_APP_SETTINGS);
  });

  it("defaults release channel to stable when storage is empty", async () => {
    const deps = makeDeps();

    const result = await loadSettingsFromStorage(deps);

    expect(result.releaseChannel).toBe("stable");
  });

  it("ignores renderer-owned daemon management state outside Electron", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({
          theme: "light",
          manageBuiltInDaemon: false,
        }),
      }),
    });

    const result = await loadSettingsFromStorage(deps);

    expect(result).toEqual({
      ...DEFAULT_APP_SETTINGS,
      theme: "light",
      contentFontSize: DEFAULT_UI_BASE_FONT_SIZE,
      chatDisplay: "full",
    });
  });

  it("ignores renderer-owned release channel outside Electron", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ releaseChannel: "beta" }),
      }),
    });

    const result = await loadSettingsFromStorage(deps);

    expect(result.releaseChannel).toBe("stable");
  });

  it("migrates legacy desktop-owned settings through the bridge before reading effective settings", async () => {
    const desktop = createFakeDesktopBridge({
      isElectron: true,
      settings: {
        releaseChannel: "nightly",
        updates: { mode: "automatic" },
        notifications: { playSound: true },
        daemon: { manageBuiltInDaemon: false, keepRunningAfterQuit: true },
      },
    });
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({
          theme: "light",
          manageBuiltInDaemon: false,
          releaseChannel: "nightly",
        }),
      }),
      desktop,
    });

    const result = await loadSettingsFromStorage(deps);

    expect(desktop.migrationsApplied).toEqual([
      { manageBuiltInDaemon: false, releaseChannel: "nightly" },
    ]);
    expect(result).toEqual({
      ...DEFAULT_APP_SETTINGS,
      theme: "light",
      contentFontSize: DEFAULT_UI_BASE_FONT_SIZE,
      chatDisplay: "full",
      manageBuiltInDaemon: false,
      releaseChannel: "nightly",
    });
  });

  it("does not call the desktop bridge outside Electron", async () => {
    const desktop = createFakeDesktopBridge({ isElectron: false });
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ theme: "light" }),
      }),
      desktop,
    });

    const result = await loadSettingsFromStorage(deps);

    expect(desktop.migrationsApplied).toEqual([]);
    expect(result).toEqual({
      ...DEFAULT_APP_SETTINGS,
      theme: "light",
      contentFontSize: DEFAULT_UI_BASE_FONT_SIZE,
      chatDisplay: "full",
    });
  });
});

describe("saveAppSettings", () => {
  it("round-trips fields written by a newer build", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({
          theme: "dark",
          contentFontSize: 16,
          sendBehavior: "future-mode",
          futureSetting: { enabled: true },
          sidebarRowItems: { host: false, futureRowItem: true },
        }),
      }),
    });

    await loadAppSettingsFromStorage(deps);
    await saveAppSettings({
      queryClient: new QueryClient(),
      updates: { theme: "light" },
      deps,
    });

    expect(JSON.parse(deps.storage.entries.get(APP_SETTINGS_KEY) ?? "null")).toMatchObject({
      theme: "light",
      futureSetting: { enabled: true },
      sidebarRowItems: {
        host: false,
        futureRowItem: true,
      },
    });
  });

  it("saves terminal scrollback through app settings persistence", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify(DEFAULT_CLIENT_SETTINGS),
      }),
    });
    const queryClient = new QueryClient();

    await saveAppSettings({
      queryClient,
      updates: { terminalScrollbackLines: 42_000 },
      deps,
    });

    expect(deps.storage.entries.get(APP_SETTINGS_KEY)).toBe(
      JSON.stringify({
        ...DEFAULT_CLIENT_SETTINGS,
        terminalScrollbackLines: 42_000,
      }),
    );
  });

  it("normalizes a legacy cached settings shape before saving", async () => {
    const deps = makeDeps();
    const queryClient = new QueryClient();
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
      theme: "dark",
      compactToolCalls: true,
    });

    await saveAppSettings({
      queryClient,
      updates: { theme: "light" },
      deps,
    });

    expect(JSON.parse(deps.storage.entries.get(APP_SETTINGS_KEY) ?? "null")).toEqual({
      ...DEFAULT_CLIENT_SETTINGS,
      theme: "light",
      contentFontSize: DEFAULT_UI_BASE_FONT_SIZE,
      chatDisplay: "collapseToolCalls",
    });
  });

  it("persists a selected plugin theme with its palette", async () => {
    const deps = makeDeps();
    const queryClient = new QueryClient();

    await saveAppSettings({
      queryClient,
      updates: {
        theme: "plugin",
        pluginThemeId: MOCHA_SNAPSHOT.id,
        pluginThemeSnapshot: MOCHA_SNAPSHOT,
      },
      deps,
    });

    const loaded = await loadAppSettingsFromStorage(deps);
    expect(loaded.theme).toBe("plugin");
    expect(loaded.pluginThemeId).toBe(MOCHA_SNAPSHOT.id);
    expect(loaded.pluginThemeSnapshot).toEqual(MOCHA_SNAPSHOT);
  });

  // A translated theme name is resolved without the length limit of a plain name, so the snapshot
  // must keep the resolved text as it was, or a start falls back to the default colors.
  it("keeps a plugin palette whose resolved name is long and padded", async () => {
    const deps = makeDeps();
    const queryClient = new QueryClient();
    const snapshot = {
      ...MOCHA_SNAPSHOT,
      contribution: { ...MOCHA_SNAPSHOT.contribution, name: ` ${"Catppuccin Mocha ".repeat(5)}` },
    };

    await saveAppSettings({
      queryClient,
      updates: { theme: "plugin", pluginThemeId: snapshot.id, pluginThemeSnapshot: snapshot },
      deps,
    });

    const loaded = await loadAppSettingsFromStorage(deps);
    expect(loaded.pluginThemeSnapshot).toEqual(snapshot);
  });

  it("clears pluginThemeSnapshot when switching to a built-in theme", async () => {
    const deps = makeDeps();
    const queryClient = new QueryClient();

    await saveAppSettings({
      queryClient,
      updates: {
        theme: "plugin",
        pluginThemeId: MOCHA_SNAPSHOT.id,
        pluginThemeSnapshot: MOCHA_SNAPSHOT,
      },
      deps,
    });
    await saveAppSettings({
      queryClient,
      updates: { theme: "dark" },
      deps,
    });

    const loaded = await loadAppSettingsFromStorage(deps);
    expect(loaded.theme).toBe("dark");
    expect(loaded.pluginThemeSnapshot).toBeNull();
  });

  it("drops a stored plugin palette that no longer parses and keeps the selection", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({
          theme: "plugin",
          pluginThemeId: MOCHA_SNAPSHOT.id,
          pluginThemeSnapshot: {
            ...MOCHA_SNAPSHOT,
            contribution: {
              ...MOCHA_SNAPSHOT.contribution,
              colors: { ...MOCHA_SNAPSHOT.contribution.colors, background: "mauve" },
            },
          },
        }),
      }),
    });

    const loaded = await loadAppSettingsFromStorage(deps);
    expect(loaded.theme).toBe("plugin");
    expect(loaded.pluginThemeId).toBe(MOCHA_SNAPSHOT.id);
    expect(loaded.pluginThemeSnapshot).toBeNull();
  });

  // The row items are written as one object through one strict schema, so an item the schema
  // does not know does not just fail to persist itself — it takes every sibling toggle with it.
  it.each(SIDEBAR_ROW_ITEMS)("persists the %s row item being switched off", async (item) => {
    const deps = makeDeps();
    const queryClient = new QueryClient();
    const sidebarRowItems = { ...DEFAULT_SIDEBAR_ROW_ITEMS, [item]: false };

    await saveAppSettings({ queryClient, updates: { sidebarRowItems }, deps });

    expect((await loadAppSettingsFromStorage(deps)).sidebarRowItems).toEqual(sidebarRowItems);
  });
});

describe("parseTerminalScrollbackLines", () => {
  it("clamps negative values to the minimum and rejects non-numeric strings", () => {
    expect(parseTerminalScrollbackLines("-10")).toBe(0);
    expect(parseTerminalScrollbackLines("abc")).toBeNull();
  });
});

describe("appearance settings", () => {
  it("defaults the appearance fields when an old blob omits them", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ theme: "dark" }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);

    expect(result.uiFontFamily).toBe("");
    expect(result.monoFontFamily).toBe("");
    expect(result.uiBaseFontSize).toBe(DEFAULT_UI_BASE_FONT_SIZE);
    expect(result.contentFontSize).toBe(DEFAULT_UI_BASE_FONT_SIZE);
    expect(result.codeFontSize).toBe(DEFAULT_CODE_FONT_SIZE);
    expect(result.syntaxTheme).toBe("one");
    expect(result.chatDisplay).toBe("full");
  });

  it("migrates the enabled compact tool call preference to collapsed tool calls", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ compactToolCalls: true }),
      }),
    });

    expect((await loadAppSettingsFromStorage(deps)).chatDisplay).toBe("collapseToolCalls");
  });

  it.each([
    ["overview", "collapseToolCalls"],
    ["concise", "collapseToolCalls"],
    ["detailed", "full"],
    ["unknown", "full"],
  ])("reads the %s tool call detail level as the %s chat display", async (legacy, display) => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ toolCallDetailLevel: legacy }),
      }),
    });

    expect((await loadAppSettingsFromStorage(deps)).chatDisplay).toBe(display);
  });

  it("keeps a stored chat display over the tool call detail level it replaced", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({
          chatDisplay: "collapseTurns",
          toolCallDetailLevel: "detailed",
        }),
      }),
    });

    expect((await loadAppSettingsFromStorage(deps)).chatDisplay).toBe("collapseTurns");
  });

  it("migrates a switched-off checks row item to the hidden checks display", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ sidebarRowItems: { checks: false } }),
      }),
    });

    expect((await loadAppSettingsFromStorage(deps)).sidebarChecksDisplay).toBe("none");
  });

  it("lets a stored checks display win over the row item it replaced", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({
          sidebarChecksDisplay: "icon",
          sidebarRowItems: { checks: false },
        }),
      }),
    });

    expect((await loadAppSettingsFromStorage(deps)).sidebarChecksDisplay).toBe("icon");
  });

  // Reload the settings module under each platform so the exported defaults and storage
  // path are exercised together. React Native's OS flag is the only simulated boundary.
  it.each([
    { platform: "android", ui: 13, content: 13, code: 13 },
    { platform: "ios", ui: 15, content: 16, code: 12 },
    { platform: "web", ui: 14, content: 15, code: 12 },
  ] satisfies PlatformFontDefaults[])(
    "persists $platform font defaults and preserves chosen sizes on reload",
    async ({ platform, ui, content, code }) => {
      vi.resetModules();
      vi.doMock("react-native", async (importOriginal) => {
        const actual = await importOriginal<typeof import("react-native")>();
        return { ...actual, Platform: { ...actual.Platform, OS: platform } };
      });
      try {
        const settingsModule = await import("./storage");
        const deps = makeDeps();
        const expected = {
          uiBaseFontSize: ui,
          contentFontSize: content,
          codeFontSize: code,
          sendShortcut: "enter",
        };
        expect(await settingsModule.loadAppSettingsFromStorage(deps)).toMatchObject(expected);
        expect(JSON.parse(deps.storage.entries.get(APP_SETTINGS_KEY) ?? "null")).toMatchObject(
          expected,
        );
        expect(await settingsModule.loadAppSettingsFromStorage(deps)).toMatchObject(expected);

        await settingsModule.saveAppSettings({
          queryClient: new QueryClient(),
          updates: { sendShortcut: "mod-enter" },
          deps,
        });
        const chosen = { uiBaseFontSize: 17, contentFontSize: 18, codeFontSize: 19 };
        await settingsModule.saveAppSettings({
          queryClient: new QueryClient(),
          updates: chosen,
          deps,
        });
        expect(await settingsModule.loadAppSettingsFromStorage(deps)).toMatchObject({
          ...chosen,
          sendShortcut: "mod-enter",
        });
        expect(JSON.parse(deps.storage.entries.get(APP_SETTINGS_KEY) ?? "null")).toMatchObject({
          ...chosen,
          sendShortcut: "mod-enter",
        });

        const existing = makeDeps({
          storage: createInMemoryKeyValueStorage({
            [APP_SETTINGS_KEY]: JSON.stringify({
              uiBaseFontSize: 15,
              contentFontSize: 16,
              codeFontSize: 12,
            }),
            [SETTINGS_MIGRATIONS_KEY]: JSON.stringify({
              applied: ["steer-default", "mobile-content-16"],
            }),
          }),
        });
        expect(await settingsModule.loadAppSettingsFromStorage(existing)).toMatchObject({
          uiBaseFontSize: 15,
          contentFontSize: 16,
          codeFontSize: 12,
        });
      } finally {
        vi.doUnmock("react-native");
        vi.resetModules();
      }
    },
  );

  it("derives and persists content size from an existing interface-size preference", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ uiBaseFontSize: 17 }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);
    const persisted = JSON.parse(deps.storage.entries.get(APP_SETTINGS_KEY) ?? "null");

    expect(result.contentFontSize).toBe(17);
    expect(persisted).toMatchObject({ uiBaseFontSize: 17, contentFontSize: 17 });
  });

  it("clamps the content font size into range and rejects non-numeric values", async () => {
    const high = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ contentFontSize: 999 }),
      }),
    });
    expect((await loadAppSettingsFromStorage(high)).contentFontSize).toBe(21);

    const low = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ contentFontSize: 8 }),
      }),
    });
    expect((await loadAppSettingsFromStorage(low)).contentFontSize).toBe(10);

    const bogus = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ contentFontSize: "abc" }),
      }),
    });
    expect((await loadAppSettingsFromStorage(bogus)).contentFontSize).toBe(
      DEFAULT_CONTENT_FONT_SIZE,
    );
  });

  it.each([
    { legacySize: 16, baseSize: 14 },
    { legacySize: 17, baseSize: 15 },
    { legacySize: 18, baseSize: 16 },
  ])(
    "migrates legacy interface size $legacySize to base size $baseSize",
    async ({ legacySize, baseSize }) => {
      const deps = makeDeps({
        storage: createInMemoryKeyValueStorage({
          [APP_SETTINGS_KEY]: JSON.stringify({ uiFontSize: legacySize }),
        }),
      });

      const result = await loadAppSettingsFromStorage(deps);
      const persisted = JSON.parse(deps.storage.entries.get(APP_SETTINGS_KEY) ?? "null");

      expect(result.uiBaseFontSize).toBe(baseSize);
      expect(persisted).toMatchObject({ uiBaseFontSize: baseSize });
      expect(persisted.uiFontSize).toBe(legacySize);
    },
  );

  it("lets an explicit base size win over the legacy interface scale", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ uiBaseFontSize: 16, uiFontSize: 17 }),
      }),
    });

    expect((await loadAppSettingsFromStorage(deps)).uiBaseFontSize).toBe(16);
  });

  it("falls back to a valid legacy interface scale when the explicit base size is invalid", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ uiBaseFontSize: "abc", uiFontSize: 17 }),
      }),
    });

    const result = await loadAppSettingsFromStorage(deps);
    const persisted = JSON.parse(deps.storage.entries.get(APP_SETTINGS_KEY) ?? "null");

    expect(result.uiBaseFontSize).toBe(15);
    expect(persisted).toMatchObject({ uiBaseFontSize: 15, uiFontSize: 17 });
  });

  it("clamps the UI base font size into range and rejects non-numeric values", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ uiBaseFontSize: 999 }),
      }),
    });
    expect((await loadAppSettingsFromStorage(deps)).uiBaseFontSize).toBe(21);

    const low = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ uiBaseFontSize: 8 }),
      }),
    });
    expect((await loadAppSettingsFromStorage(low)).uiBaseFontSize).toBe(10);

    const bogus = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ uiBaseFontSize: "abc" }),
      }),
    });
    expect((await loadAppSettingsFromStorage(bogus)).uiBaseFontSize).toBe(
      DEFAULT_UI_BASE_FONT_SIZE,
    );
  });

  it("clamps the code font size into range and rejects non-numeric values", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ codeFontSize: 999 }),
      }),
    });
    expect((await loadAppSettingsFromStorage(deps)).codeFontSize).toBe(22);

    const low = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ codeFontSize: 8 }),
      }),
    });
    expect((await loadAppSettingsFromStorage(low)).codeFontSize).toBe(9);

    const bogus = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ codeFontSize: "abc" }),
      }),
    });
    expect((await loadAppSettingsFromStorage(bogus)).codeFontSize).toBe(DEFAULT_CODE_FONT_SIZE);
  });

  it("trims an accepted font family", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ uiFontFamily: "  Menlo  " }),
      }),
    });

    expect((await loadAppSettingsFromStorage(deps)).uiFontFamily).toBe("Menlo");
  });

  it("keeps an explicit empty font family as the default sentinel", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ uiFontFamily: "" }),
      }),
    });

    expect((await loadAppSettingsFromStorage(deps)).uiFontFamily).toBe("");
  });

  it("rejects a font family containing CSS-breaking characters", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ uiFontFamily: "a;b{c}" }),
      }),
    });

    expect((await loadAppSettingsFromStorage(deps)).uiFontFamily).toBe("");
  });

  it("rejects an over-length font family", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ uiFontFamily: "a".repeat(201) }),
      }),
    });

    expect((await loadAppSettingsFromStorage(deps)).uiFontFamily).toBe("");
  });

  it("accepts a known syntax theme id", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ syntaxTheme: "dracula" }),
      }),
    });

    expect((await loadAppSettingsFromStorage(deps)).syntaxTheme).toBe("dracula");
  });

  it("drops a removed syntax theme id back to the default", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ syntaxTheme: "auto" }),
      }),
    });

    expect((await loadAppSettingsFromStorage(deps)).syntaxTheme).toBe("one");
  });

  it("drops an unknown syntax theme id back to the default", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ syntaxTheme: "bogus" }),
      }),
    });

    expect((await loadAppSettingsFromStorage(deps)).syntaxTheme).toBe("one");
  });
});

describe("parseClampedFontSize", () => {
  it("clamps to the bounds and rejects non-numeric strings", () => {
    expect(parseClampedFontSize(999, { min: 11, max: 24 })).toBe(24);
    expect(parseClampedFontSize(8, { min: 11, max: 24 })).toBe(11);
    expect(parseClampedFontSize("15", { min: 11, max: 24 })).toBe(15);
    expect(parseClampedFontSize("abc", { min: 11, max: 24 })).toBeNull();
  });
});

describe("content width", () => {
  it("uses the default width when no preference is saved", async () => {
    const deps = makeDeps();
    const queryClient = new QueryClient();

    await saveAppSettings({ queryClient, updates: { codeFontSize: 14 }, deps });

    const settings = await loadAppSettingsFromStorage(deps);
    expect(settings.contentWidth).toBe("default");
    expect(resolveContentMaxWidth(settings)).toBe(DEFAULT_CONTENT_MAX_WIDTH);
  });

  it.each([
    ["wide", 1200],
    ["full", undefined],
    ["default", DEFAULT_CONTENT_MAX_WIDTH],
  ] as const)("persists the %s preset and resolves its width", async (contentWidth, expected) => {
    const deps = makeDeps();
    const queryClient = new QueryClient();
    await saveAppSettings({ queryClient, updates: { contentWidth }, deps });

    const settings = await loadAppSettingsFromStorage(deps);
    expect(settings.contentWidth).toBe(contentWidth);
    expect(resolveContentMaxWidth(settings)).toBe(expected);
  });

  it("preserves a legacy custom width until a preset is picked", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ contentMaxWidth: 1600 }),
      }),
    });
    const queryClient = new QueryClient();
    const settings = await loadAppSettingsFromStorage(deps);
    expect(settings.contentWidth).toBe(1600);
    expect(resolveContentMaxWidth(settings)).toBe(1600);

    await saveAppSettings({ queryClient, updates: { codeFontSize: 14 }, deps });
    expect((await loadAppSettingsFromStorage(deps)).contentWidth).toBe(1600);

    await saveAppSettings({ queryClient, updates: { contentWidth: "default" }, deps });
    expect((await loadAppSettingsFromStorage(deps)).contentWidth).toBe("default");
  });

  it.each([
    [100_000, 4000],
    [10, 600],
    [null, "default"],
    ["wide", "default"],
  ])("normalizes legacy width %s on load", async (contentMaxWidth, expected) => {
    const settings = await loadAppSettingsFromStorage(
      makeDeps({
        storage: createInMemoryKeyValueStorage({
          [APP_SETTINGS_KEY]: JSON.stringify({ contentMaxWidth }),
        }),
      }),
    );
    expect(settings.contentWidth).toBe(expected);
  });
});

describe("font family CSS safety", () => {
  it.each(["'foo", '"foo', "Menlo, 'foo", "foo\\", "foo/*", "foo(", "foo["])(
    "rejects unfinished CSS syntax: %s",
    (value) => expect(sanitizeFontFamily(value)).toBeNull(),
  );

  it.each([
    "Menlo",
    "'Fira Code', monospace",
    '"Fira Code", monospace',
    "'Font\\'s name'",
    "Font\\ Name",
    "'Font (Mono)'",
    "'Font [Mono]'",
  ])("preserves complete font families: %s", (value) =>
    expect(sanitizeFontFamily(value)).toBe(value),
  );

  it.each(["uiFontFamily", "monoFontFamily"])(
    "recovers a persisted unmatched quote in %s",
    async (field) => {
      const deps = makeDeps({
        storage: createInMemoryKeyValueStorage({
          [APP_SETTINGS_KEY]: JSON.stringify({ [field]: "'foo" }),
        }),
      });
      expect(await loadAppSettingsFromStorage(deps)).toMatchObject({ [field]: "" });
    },
  );
});

describe("notification preferences storage", () => {
  it("defaults notifications to DEFAULT_NOTIFICATION_PREFERENCES when storage is empty", async () => {
    const deps = makeDeps();
    const settings = await loadAppSettingsFromStorage(deps);
    expect(settings.notifications).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
  });

  it("persists and reloads custom notification preferences", async () => {
    const deps = makeDeps();
    const queryClient = new QueryClient();
    const notifications = {
      enabled: true,
      hidePreviews: true,
      events: {
        agentPermission: true,
        agentError: false,
        agentFinished: true,
        terminalNeedsInput: false,
        terminalFinished: true,
      },
      plugins: {
        enabled: true,
        muted: ["ci-bot", "deploy-bot"],
      },
    };

    await saveAppSettings({ queryClient, deps, updates: { notifications } });
    expect((await loadAppSettingsFromStorage(deps)).notifications).toEqual(notifications);
  });

  it("normalizes partial and malformed notification preferences on load", async () => {
    const deps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({
          vimKeybindings: true,
          notifications: {
            enabled: "invalid",
            hidePreviews: "nope",
            events: {
              agentFinished: true,
              agentError: "nope",
            },
            plugins: {
              enabled: true,
              muted: ["  zeta ", "", 42, "alpha", "zeta"],
            },
          },
        }),
      }),
    });

    const settings = await loadAppSettingsFromStorage(deps);
    expect(settings.vimKeybindings).toBe(true);
    expect(settings.notifications).toEqual({
      enabled: true,
      hidePreviews: false,
      events: {
        ...DEFAULT_NOTIFICATION_PREFERENCES.events,
        agentFinished: true,
      },
      plugins: {
        enabled: true,
        muted: ["alpha", "zeta"],
      },
    });
  });

  it("defaults muteAudioWhileDictating to true when absent or malformed and preserves explicit false", async () => {
    const missingDeps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ vimKeybindings: true }),
      }),
    });
    const missingSettings = await loadAppSettingsFromStorage(missingDeps);
    expect(missingSettings.muteAudioWhileDictating).toBe(true);
    expect(missingSettings.vimKeybindings).toBe(true);

    const malformedDeps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ muteAudioWhileDictating: "yes" }),
      }),
    });
    expect((await loadAppSettingsFromStorage(malformedDeps)).muteAudioWhileDictating).toBe(true);

    const queryClient = new QueryClient();
    await saveAppSettings({
      queryClient,
      deps: missingDeps,
      updates: { muteAudioWhileDictating: false },
    });
    expect((await loadAppSettingsFromStorage(missingDeps)).muteAudioWhileDictating).toBe(false);
  });

  it("defaults dictationInputDeviceId to null when absent or malformed and persists saved IDs", async () => {
    const missingDeps = makeDeps({
      storage: createInMemoryKeyValueStorage({
        [APP_SETTINGS_KEY]: JSON.stringify({ vimKeybindings: true }),
      }),
    });
    const missingSettings = await loadAppSettingsFromStorage(missingDeps);
    expect(missingSettings.dictationInputDeviceId).toBeNull();
    expect(missingSettings.vimKeybindings).toBe(true);

    for (const malformed of [42, true, {}, ["android:builtin"]]) {
      const malformedDeps = makeDeps({
        storage: createInMemoryKeyValueStorage({
          [APP_SETTINGS_KEY]: JSON.stringify({ dictationInputDeviceId: malformed }),
        }),
      });
      expect((await loadAppSettingsFromStorage(malformedDeps)).dictationInputDeviceId).toBeNull();
    }

    const queryClient = new QueryClient();
    await saveAppSettings({
      queryClient,
      deps: missingDeps,
      updates: { dictationInputDeviceId: "android:bt:pixel-buds-pro-2" },
    });
    expect((await loadAppSettingsFromStorage(missingDeps)).dictationInputDeviceId).toBe(
      "android:bt:pixel-buds-pro-2",
    );

    await saveAppSettings({
      queryClient,
      deps: missingDeps,
      updates: { dictationInputDeviceId: null },
    });
    expect((await loadAppSettingsFromStorage(missingDeps)).dictationInputDeviceId).toBeNull();
  });
});
