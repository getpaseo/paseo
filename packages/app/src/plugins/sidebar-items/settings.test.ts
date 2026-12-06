import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it } from "vitest";
import { clearAsyncStorageStub } from "../../../test-stubs/async-storage";
import {
  APP_SETTINGS_QUERY_KEY,
  DEFAULT_CLIENT_SETTINGS,
  type AppSettings,
} from "@/hooks/use-settings/storage";
import { createPluginSidebarItems } from "./settings";
import type { InstalledPlugin } from "../types";

function installed(pluginId: string): InstalledPlugin {
  return {
    id: pluginId,
    cleanup: () => undefined,
    serverId: "host-a",
    clientBundle: "host-a",
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    queryClient: new QueryClient(),
    paseo: {} as InstalledPlugin["paseo"],
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    settingsScreens: [],
    surfaces: [],
    sidebarViews: [],
    sidebarItems: {
      header: [{ id: "inbox", title: "Inbox", Component: () => null }],
      footer: [],
    },
    legacySidebarItems: [],
    workspaceRowBadgeItems: [],
    filePanels: [],
    composerItems: [],
    composerPillItems: [],
    newWorkspaceItems: [],
    workspacePanels: [],
    actions: [],
    keybindings: [],
    commandCenterItems: [],
    clientSlashCommands: [],
    attachmentSources: [],
    themes: [],
    timelineTransformers: [],
    timelineRenderers: [],
    notificationOpenHandlers: [],
  };
}

function createSources(initial: InstalledPlugin[] = []) {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const queryClient = new QueryClient();
  queryClient.setQueryData<AppSettings>(APP_SETTINGS_QUERY_KEY, { ...DEFAULT_CLIENT_SETTINGS });
  return {
    queryClient,
    plugins: {
      getSnapshot: () => snapshot,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    install(plugin: InstalledPlugin) {
      snapshot = [...snapshot, plugin];
      for (const listener of listeners) listener();
    },
  };
}

beforeEach(() => {
  clearAsyncStorageStub();
});

describe("createPluginSidebarItems", () => {
  it("lists Paseo's rows and plugin rows in display order", () => {
    const sources = createSources([installed("example")]);
    const items = createPluginSidebarItems(new AbortController().signal, sources);

    expect(items.get()).toEqual({
      header: [
        { key: "new-workspace", visible: true },
        { key: "history", visible: true },
        { key: "search", visible: true },
        { key: "schedules", visible: true },
        { key: "plugin:example:inbox", visible: true },
      ],
      footer: [{ key: "usage", visible: true }],
    });
    expect(items.get()).toBe(items.get());
  });

  it("hides a row as the settings switch does and notifies subscribers", async () => {
    const sources = createSources();
    const items = createPluginSidebarItems(new AbortController().signal, sources);
    let calls = 0;
    items.subscribe(() => calls++);

    await items.setVisible("new-workspace", false);

    expect(items.get().header[0]).toEqual({ key: "new-workspace", visible: false });
    expect(
      sources.queryClient.getQueryData<AppSettings>(APP_SETTINGS_QUERY_KEY)?.sidebarNavItems,
    ).toContainEqual({ key: "new-workspace", visible: false });
    expect(calls).toBe(1);
  });

  it("writes a footer row to the footer setting", async () => {
    const sources = createSources();
    const items = createPluginSidebarItems(new AbortController().signal, sources);

    await items.setVisible("usage", false);

    const settings = sources.queryClient.getQueryData<AppSettings>(APP_SETTINGS_QUERY_KEY);
    expect(settings?.sidebarFooterItems).toEqual([{ key: "usage", visible: false }]);
    expect(settings?.sidebarNavItems).toEqual([]);
  });

  it("rejects a key no section has", async () => {
    const items = createPluginSidebarItems(new AbortController().signal, createSources());

    await expect(items.setVisible("plugin:missing:row", false)).rejects.toThrow(
      "No sidebar row has the key plugin:missing:row",
    );
  });

  it("notifies when a plugin adds a row, and stops when the plugin stops", () => {
    const sources = createSources();
    const lifetime = new AbortController();
    const items = createPluginSidebarItems(lifetime.signal, sources);
    let calls = 0;
    items.subscribe(() => calls++);

    sources.install(installed("example"));
    expect(calls).toBe(1);
    expect(items.get().header.at(-1)).toEqual({ key: "plugin:example:inbox", visible: true });

    lifetime.abort();
    sources.install(installed("other"));
    expect(calls).toBe(1);
  });
});
