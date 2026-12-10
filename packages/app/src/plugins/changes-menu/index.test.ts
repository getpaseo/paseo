import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { defineTranslations } from "@getpaseo/plugin/client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runPluginClientBundle, type PluginClientRuntime } from "../evaluate";
import type { InstalledPlugin } from "../types";
import { resolveChangesComparison, resolvePluginChangesMenuItems } from "./model";

const runtime = {
  paseo: {},
  async rpc() {},
  openSettings() {},
  openScreen() {},
  openSurface() {},
  openPanel() {},
  addHeaderButton() {
    return { update() {}, remove() {} };
  },
  addComposerPill() {
    return { update() {}, remove() {} };
  },
} as unknown as PluginClientRuntime;

function bundle(body: string): string {
  return `(function() {
    const module = { exports: {} };
    module.exports.default = function(plugin) { ${body}; return function() {}; };
    return module.exports;
  })`;
}

function makePlugin(
  id: string,
  serverId: string,
  changesMenuItems: InstalledPlugin["changesMenuItems"],
  overrides: Partial<InstalledPlugin> = {},
): InstalledPlugin {
  return {
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    id,
    serverId,
    clientBundle: "bundle",
    queryClient: new QueryClient(),
    paseo: createPaseoApi(
      new DaemonClient({
        url: "ws://127.0.0.1:1",
        clientId: `changes-menu-test-${id}`,
        reconnect: { enabled: false },
      }),
    ),
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    cleanup: () => undefined,
    settingsScreens: [],
    surfaces: [],
    sidebarViews: [],
    sidebarItems: { header: [], footer: [] },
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
    chatFooterItems: [],
    timelineTransformers: [],
    timelineRenderers: [],
    notificationOpenHandlers: [],
    changesMenuItems,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("resolveChangesComparison", () => {
  it("computes endpoints and mergeBase for uncommitted, base, and all modes", () => {
    expect(resolveChangesComparison("uncommitted", "origin/main")).toEqual({
      mode: "uncommitted",
      base: { kind: "rev", rev: "HEAD" },
      head: { kind: "worktree" },
      mergeBase: false,
    });
    expect(resolveChangesComparison("base", " origin/main ")).toEqual({
      mode: "base",
      base: { kind: "rev", rev: "origin/main" },
      head: { kind: "rev", rev: "HEAD" },
      mergeBase: true,
    });
    expect(resolveChangesComparison("all", "refs/heads/main")).toEqual({
      mode: "all",
      base: { kind: "rev", rev: "refs/heads/main" },
      head: { kind: "worktree" },
      mergeBase: true,
    });
    expect(resolveChangesComparison("all", undefined)).toBeNull();
    expect(resolveChangesComparison("base", "   ")).toBeNull();
  });
});

describe("evaluate addChangesMenuItem", () => {
  it("registers valid contributions, cleans up idempotently, and warns+skips invalid ones without crashing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const plugin = runPluginClientBundle(
      { serverId: "srv-1", pluginId: "review" },
      bundle(`
        globalThis.__removers = [
          plugin.addChangesMenuItem(null),
          plugin.addChangesMenuItem({ id: "INVALID ID", title: "Bad", onPress() {} }),
          plugin.addChangesMenuItem({ id: "empty-title", title: "   ", onPress() {} }),
          plugin.addChangesMenuItem({ id: "bad-icon", title: "Bad icon", icon: "NotARealLucideIcon", onPress() {} }),
          plugin.addChangesMenuItem({ id: "comp-icon", title: "Comp", icon: function() { return null; }, onPress() {} }),
          plugin.addChangesMenuItem({ id: "bad-when", title: "Bad when", when: "yes", onPress() {} }),
          plugin.addChangesMenuItem({ id: "no-press", title: "No press" }),
          plugin.addChangesMenuItem({
            id: "open-review",
            title: "  Open review  ",
            icon: "GitCompare",
            onPress() {},
          }),
          plugin.addChangesMenuItem({
            id: "open-review",
            title: "Duplicate",
            onPress() {},
          }),
        ];
      `),
      runtime,
    );

    try {
      expect(plugin.changesMenuItems).toHaveLength(1);
      expect(plugin.changesMenuItems[0]).toMatchObject({
        id: "open-review",
        title: "Open review",
        icon: "GitCompare",
      });
      expect(warn).toHaveBeenCalledTimes(8);

      const removers = Reflect.get(globalThis, "__removers") as Array<() => void>;
      for (const remove of removers) {
        remove();
        remove();
      }
      expect(plugin.changesMenuItems).toEqual([]);
    } finally {
      Reflect.deleteProperty(globalThis, "__removers");
      await plugin.cleanup();
    }
  });
});

describe("resolvePluginChangesMenuItems", () => {
  it("scopes by serverId, filters with when(), resolves PluginText, and isolates throwing callbacks", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const translations = defineTranslations({
      resources: {
        en: { open: "Open review" },
        "zh-CN": { open: "打开审查" },
      },
    });

    const hostAPlugin = makePlugin(
      "review",
      "srv-a",
      [
        {
          id: "translated",
          title: translations.message("open"),
          icon: "GitCompare",
          when: (ctx) => ctx.comparison.mode === "all",
          onPress() {},
        },
        {
          id: "hidden",
          title: "Hidden",
          when: () => false,
          onPress() {},
        },
        {
          id: "throwing-when",
          title: "Broken",
          when: () => {
            throw new Error("when failed");
          },
          onPress() {},
        },
      ],
      { locale: "zh-CN" },
    );
    const hostBPlugin = makePlugin("other", "srv-b", [
      {
        id: "wrong-host",
        title: "Wrong host",
        onPress() {},
      },
    ]);

    const comparison = resolveChangesComparison("all", "origin/main");
    expect(comparison).not.toBeNull();
    const items = resolvePluginChangesMenuItems({
      plugins: [hostAPlugin, hostBPlugin],
      serverId: "srv-a",
      context: { workspaceId: "ws-1", cwd: "/repo", comparison: comparison! },
    });

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      pluginId: "review",
      itemId: "translated",
      title: "打开审查",
      icon: "GitCompare",
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
