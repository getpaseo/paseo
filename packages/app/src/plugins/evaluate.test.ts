import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
// eslint-disable-next-line no-restricted-imports -- verify plugin runtime does not leak raw ReactNative.
import * as ReactNative from "react-native";
import { describe, expect, it, vi } from "vitest";
import { useRevealedText } from "@/hooks/use-revealed-text";
import {
  OMITTED_REACT_NATIVE_EXPORTS,
  createPluginReactNativeRuntime,
  runPluginClientBundle,
  type PluginClientRuntime,
} from "./evaluate";
import type { EvaluatedPlugin } from "./types";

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

function evaluatePluginClientBundle(id: string, source: string) {
  return runPluginClientBundle({ serverId: "test-host", pluginId: id }, source, runtime);
}

/** The plugin's Command Center items that run `onSelect` rather than an action. */
function selectItems(plugin: Pick<EvaluatedPlugin, "commandCenterItems">) {
  return plugin.commandCenterItems.flatMap((item) => ("action" in item ? [] : [item]));
}

function bundle(body: string): string {
  return `(function(require) {
    const module = { exports: {} };
    module.exports.default = function(plugin) { ${body}; return function() {}; };
    return module.exports;
  })`;
}

describe("evaluatePluginClientBundle", () => {
  it("releases button registrations when client setup throws", () => {
    let active = 0;
    function addButton() {
      active++;
      return {
        update() {},
        remove() {
          active--;
        },
      };
    }
    expect(() =>
      runPluginClientBundle(
        { serverId: "test-host", pluginId: "failed-buttons" },
        bundle(`
      plugin.addHeaderButton({ id: "header", workspaceId: "workspace", button: { title: "Header", icon: "Scan", behavior: { kind: "action", onPress() {} } } });
      plugin.addComposerPill({ id: "pill", workspaceId: "workspace", agentId: "agent", button: { title: "Pill", icon: "Scan", behavior: { kind: "action", onPress() {} } } });
      throw new Error("Setup failed");
    `),
        { ...runtime, addHeaderButton: addButton, addComposerPill: addButton },
      ),
    ).toThrow("Setup failed");
    expect(active).toBe(0);
  });

  it("registers sidebar views without selecting one and removes them on cleanup", async () => {
    const plugin = evaluatePluginClientBundle(
      "sidebar",
      bundle(`
      plugin.addSidebarView({ id: "workspaces", title: "Workspaces", Component() { return null; } });
    `),
    );
    expect(plugin.sidebarViews.map((view) => view.id)).toEqual(["workspaces"]);
    await plugin.cleanup();
    expect(plugin.sidebarViews).toEqual([]);
  });
  it("rejects duplicate sidebar view ids", () => {
    expect(() =>
      evaluatePluginClientBundle(
        "sidebar",
        bundle(`
      const view = { id: "workspaces", title: "Workspaces", Component() { return null; } };
      plugin.addSidebarView(view); plugin.addSidebarView(view);
    `),
      ),
    ).toThrow("Duplicate sidebar view");
  });

  it("accepts memoized settings screens", () => {
    const plugin = evaluatePluginClientBundle(
      "settings",
      bundle(`
        const Component = require("react").memo(function Settings() { return null; });
        plugin.addSettingsScreen({ id: "display", title: "Display", icon: "Settings", Component });
      `),
    );
    expect(plugin.settingsScreens.map((screen) => screen.id)).toEqual(["display"]);
  });

  it("returns idempotent removers for every client registration", () => {
    let pillCount = 0;
    const plugin = runPluginClientBundle(
      { serverId: "test-host", pluginId: "removals" },
      bundle(`
        function Component() { return null; }
        const schema = { safeParse(value) { return { success: true, data: value }; } };
        globalThis.__pluginRemovals = [
          plugin.addScreen({ id: "main", title: "Main", Component }),
          plugin.addSettingsScreen({ id: "display", title: "Display", icon: "Settings", Component }),
          plugin.addSidebarHeaderItem({ id: "main", title: "Main", Component }),
          plugin.addSidebarFooterItem({ id: "status", title: "Status", Component }),
          plugin.addWorkspaceRowBadgeItem({ id: "status", title: "Status", icon: "Blocks", Component }),
          plugin.addComposerPillItem({ id: "pill-item", title: "Pill", Component }),
          plugin.addWorkspacePanel({ id: "panel", title: "Panel", icon: "Blocks", context: "workspace", Component }),
          plugin.addCommandCenterItem({ id: "command", title: "Command", icon: "Blocks", context: "global", onSelect() {} }),
          plugin.addSlashCommand({ name: "review", description: "Review", argumentHint: "", context: "workspace", onSubmit() {} }),
          plugin.addComposerPill({ id: "pill", workspaceId: "workspace", agentId: "agent", button: { title: "Pill", icon: "Scan", behavior: { kind: "action", onPress() {} } } }).remove,
          plugin.addAttachmentSource({ id: "issues", title: "Issues", icon: "Blocks", pickerTitle: "Attach issue", searchPlaceholder: "Search", search: { name: "issues.search", input: {}, output: {} } }),
          plugin.addTheme({ id: "night", name: "Night", appearance: "dark", colors: { background: "#000", foreground: "#fff", raised: "#111", control: "#222", border: "#333", mutedForeground: "#aaa", ring: "#555" } }),
          plugin.addChatFooterItem({ id: "footer", Component }),
          plugin.addCodeBlockRenderer({ id: "table", languages: ["csv"], render() { return null; } }),
          plugin.addTimelineTransformer({ id: "transformer", query: { itemType: "tool_call" }, transform() { return { items: [] }; } }),
          plugin.addTimelineRenderer({ kind: "card", version: 1, schema, Component }),
          plugin.onNotificationOpen(function handleOpen() {}),
          plugin.addSidebarView({ id: "view", title: "View", Component }),
          plugin.sidebarView.subscribe(function handleViewChange() {}),
          plugin.addMarkdownMatcher({ id: "issue", pattern: /\\bENG-\\d+\\b/, onPress() {} }),
        ];
      `),
      {
        ...runtime,
        addComposerPill() {
          pillCount += 1;
          return {
            update() {},
            remove() {
              pillCount -= 1;
            },
          };
        },
      },
    );
    const removals = Reflect.get(globalThis, "__pluginRemovals") as Array<() => void>;

    expect(
      [
        plugin.surfaces,
        plugin.settingsScreens,
        plugin.sidebarItems.header,
        plugin.sidebarItems.footer,
        plugin.workspaceRowBadgeItems,
        plugin.composerPillItems,
        plugin.workspacePanels,
        plugin.commandCenterItems,
        plugin.clientSlashCommands,
        plugin.attachmentSources,
        plugin.themes,
        plugin.chatFooterItems,
        plugin.codeBlockRenderers,
        plugin.timelineTransformers,
        plugin.timelineRenderers,
        plugin.notificationOpenHandlers,
        plugin.sidebarViews,
        plugin.markdownMatchers,
      ].every((items) => items.length === 1),
    ).toBe(true);
    expect(pillCount).toBe(1);
    for (const remove of removals) {
      remove();
      remove();
    }
    expect(
      [
        plugin.surfaces,
        plugin.settingsScreens,
        plugin.sidebarItems.header,
        plugin.sidebarItems.footer,
        plugin.workspaceRowBadgeItems,
        plugin.composerPillItems,
        plugin.workspacePanels,
        plugin.commandCenterItems,
        plugin.clientSlashCommands,
        plugin.attachmentSources,
        plugin.themes,
        plugin.chatFooterItems,
        plugin.codeBlockRenderers,
        plugin.timelineTransformers,
        plugin.timelineRenderers,
        plugin.notificationOpenHandlers,
        plugin.sidebarViews,
        plugin.markdownMatchers,
      ].every((items) => items.length === 0),
    ).toBe(true);
    expect(pillCount).toBe(0);
    Reflect.deleteProperty(globalThis, "__pluginRemovals");
  });

  const matcher = (fields: string) => bundle(`plugin.addMarkdownMatcher({ ${fields} });`);
  const validPattern = `id: "issue", pattern: /\\bENG-\\d+\\b/, onPress() {}`;

  it("compiles Markdown matchers and removes them on cleanup", async () => {
    const plugin = evaluatePluginClientBundle(
      "matchers",
      matcher(`${validPattern}, style: { color: "statusWarning", underline: true }`),
    );
    expect(plugin.markdownMatchers).toMatchObject([
      { id: "issue", style: { color: "statusWarning", underline: true } },
    ]);
    expect(plugin.markdownMatchers[0]?.pattern.matchesText("ENG-12")).toBe(true);
    await plugin.cleanup();
    expect(plugin.markdownMatchers).toEqual([]);
  });

  it.each(["", "null", `"issue"`])(
    "says what addMarkdownMatcher takes when it is called with (%s)",
    (contribution) => {
      expect(() =>
        evaluatePluginClientBundle(
          "matchers",
          bundle(`plugin.addMarkdownMatcher(${contribution});`),
        ),
      ).toThrow("addMarkdownMatcher takes { id, pattern, onPress }");
    },
  );

  it.each([
    [`id: "Issue", pattern: /ENG/, onPress() {}`, "Invalid Markdown matcher id: Issue"],
    [`id: "issue", pattern: /ENG/`, 'Markdown matcher "issue" has no onPress'],
    [
      `id: "issue", pattern: "ENG", onPress() {}`,
      'Markdown matcher "issue": pattern must be a RegExp',
    ],
    [`id: "issue", pattern: /ENG.*/, onPress() {}`, 'Markdown matcher "issue": '],
    [`id: "issue", pattern: /\\d+-[A-Z]+/, onPress() {}`, 'Markdown matcher "issue": '],
    [`${validPattern}, style: "bold"`, 'Markdown matcher "issue": style must be an object'],
    [
      `${validPattern}, style: { color: "#ff0000" }`,
      'Markdown matcher "issue": style.color must be a theme color name',
    ],
    [
      `${validPattern}, style: { backgroundColor: "toString" }`,
      'Markdown matcher "issue": style.backgroundColor must be a theme color name',
    ],
    [
      `${validPattern}, style: { underline: "yes" }`,
      'Markdown matcher "issue": style.underline must be a boolean',
    ],
  ])("rejects the Markdown matcher { %s }", (fields, message) => {
    expect(() => evaluatePluginClientBundle("matchers", matcher(fields))).toThrow(message);
  });

  it("rejects a duplicate Markdown matcher id", () => {
    expect(() =>
      evaluatePluginClientBundle(
        "matchers",
        bundle(`
          plugin.addMarkdownMatcher({ ${validPattern} });
          plugin.addMarkdownMatcher({ ${validPattern} });
        `),
      ),
    ).toThrow("Duplicate Markdown matcher: issue");
  });

  it.each(["tool_call", "notification", "provider_switch"])(
    "collects %s transformers and renderers",
    (itemType) => {
      const plugin = evaluatePluginClientBundle(
        "reports",
        bundle(`
        function Card() { return null; }
        const schema = { safeParse(value) { return { success: true, data: value }; } };
        plugin.addTimelineTransformer({
          id: "test-report",
          query: { itemType: "${itemType}" },
          transform() { return { items: [] }; },
        });
        plugin.addTimelineRenderer({
          kind: "test-report",
          version: 1,
          schema,
          Component: Card,
        });
      `),
      );

      expect(plugin.timelineTransformers.map(({ id, query }) => ({ id, query }))).toEqual([
        { id: "test-report", query: { itemType } },
      ]);
      expect(plugin.timelineRenderers.map(({ kind, version }) => ({ kind, version }))).toEqual([
        { kind: "test-report", version: 1 },
      ]);
    },
  );

  it("warns and skips only the timeline transformer with an unknown item type", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const plugin = evaluatePluginClientBundle(
        "reports",
        bundle(`
          plugin.addScreen({ id: "main", title: "Main", Component: function Screen() { return null; } });
          plugin.addTimelineTransformer({
            id: "bad-query",
            query: { itemType: "settled" },
            transform() { return { items: [] }; },
          });
          plugin.addTimelineTransformer({
            id: "good-query",
            query: { itemType: "tool_call" },
            transform() { return { items: [] }; },
          });
        `),
      );
      expect(plugin.surfaces.map((s) => s.id)).toEqual(["main"]);
      expect(plugin.timelineTransformers.map((t) => t.id)).toEqual(["good-query"]);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("collects screens and sidebar header and footer items", () => {
    const plugin = evaluatePluginClientBundle(
      "example",
      bundle(`
        function Screen() { return null; }
        const Item = require("react").memo(function Item() { return null; });
        plugin.addScreen({ id: "main", title: " Main ", Component: Screen });
        plugin.addScreen({ id: "bot", title: (params) => params.botId, Component: Screen });
        plugin.addSidebarHeaderItem({ id: "main", title: " Example ", Component: Item });
        plugin.addSidebarFooterItem({ id: "main", title: "Status", Component: Item });
      `),
    );

    expect(plugin.id).toBe("example");
    expect(plugin.surfaces.map((surface) => surface.id)).toEqual(["main", "bot"]);
    expect(plugin.surfaces[0]?.title).toBe("Main");
    expect(plugin.surfaces[1]?.title).toBeTypeOf("function");
    expect(plugin.sidebarItems.header.map(({ id, title }) => ({ id, title }))).toEqual([
      { id: "main", title: "Example" },
    ]);
    expect(plugin.sidebarItems.footer.map(({ id, title }) => ({ id, title }))).toEqual([
      { id: "main", title: "Status" },
    ]);
    expect(plugin.legacySidebarItems).toEqual([]);
  });

  it.each([
    [`plugin.addScreen("main", Screen);`, "addScreen takes { id, title, Component }"],
    [`plugin.addScreen({ id: "main", Component: Screen });`, "Screen main needs a title"],
    [
      `plugin.addScreen({ id: "main", title: " ", Component: Screen });`,
      "Screen main needs a title",
    ],
    [
      `plugin.addScreen({ id: "main", title: 42, Component: Screen });`,
      "Screen main needs a title",
    ],
    [
      `plugin.addScreen({ id: "main", title: "Main", Component: "Main" });`,
      "Screen main is not a component",
    ],
  ])("rejects a malformed screen: %s", (call, message) => {
    expect(() =>
      evaluatePluginClientBundle("example", bundle(`function Screen() { return null; } ${call}`)),
    ).toThrow(message);
  });

  it("rejects duplicate and malformed sidebar items within a section", () => {
    expect(() =>
      evaluatePluginClientBundle(
        "example",
        bundle(`
          function Item() { return null; }
          plugin.addSidebarFooterItem({ id: "main", title: "One", Component: Item });
          plugin.addSidebarFooterItem({ id: "main", title: "Two", Component: Item });
        `),
      ),
    ).toThrow("Duplicate sidebar footer item: main");
    expect(() =>
      evaluatePluginClientBundle(
        "example",
        bundle(`plugin.addSidebarHeaderItem({ id: "main", title: "Main", Component: "Main" });`),
      ),
    ).toThrow("Sidebar item main is not a component");
    expect(() =>
      evaluatePluginClientBundle(
        "example",
        bundle(
          `plugin.addSidebarHeaderItem({ id: "main", title: " ", Component() { return null; } });`,
        ),
      ),
    ).toThrow("Sidebar item main has no title");
  });

  it("collects workspace row badge items and rejects duplicate and malformed ones", () => {
    const plugin = evaluatePluginClientBundle(
      "example",
      bundle(`
        function Item() { return null; }
        plugin.addWorkspaceRowBadgeItem({ id: "status", title: " Status ", icon: "Blocks", Component: Item });
      `),
    );
    expect(
      plugin.workspaceRowBadgeItems.map(({ id, title, icon }) => ({ id, title, icon })),
    ).toEqual([{ id: "status", title: "Status", icon: "Blocks" }]);

    const row = (fields: string) =>
      bundle(`function Item() { return null; } plugin.addWorkspaceRowBadgeItem({ ${fields} });`);
    expect(() =>
      evaluatePluginClientBundle(
        "example",
        bundle(`
          function Item() { return null; }
          plugin.addWorkspaceRowBadgeItem({ id: "status", title: "One", icon: "Blocks", Component: Item });
          plugin.addWorkspaceRowBadgeItem({ id: "status", title: "Two", icon: "Blocks", Component: Item });
        `),
      ),
    ).toThrow("Duplicate workspace row badge item: status");
    expect(() =>
      evaluatePluginClientBundle(
        "example",
        row(`id: "status", title: " ", icon: "Blocks", Component: Item`),
      ),
    ).toThrow("Workspace row badge item status has no title");
    expect(() =>
      evaluatePluginClientBundle(
        "example",
        row(`id: "status", title: "Status", icon: "Blocks", Component: "Item"`),
      ),
    ).toThrow("Workspace row badge item status is not a component");
  });

  it("collects composer pill items, releases ids on removal, and rejects invalid or duplicate ones", () => {
    const plugin = evaluatePluginClientBundle(
      "example",
      bundle(`
        const Item = require("react").memo(function Item() { return null; });
        const remove = plugin.addComposerPillItem({ id: "inbox", title: " Inbox ", Component: Item });
        remove();
        plugin.addComposerPillItem({ id: "inbox", title: " Inbox ", Component: Item });
      `),
    );
    expect(plugin.composerPillItems.map(({ id, title }) => ({ id, title }))).toEqual([
      { id: "inbox", title: "Inbox" },
    ]);

    const item = (fields: string) =>
      bundle(`function Item() { return null; } plugin.addComposerPillItem({ ${fields} });`);
    expect(() =>
      evaluatePluginClientBundle(
        "example",
        bundle(`
          function Item() { return null; }
          plugin.addComposerPillItem({ id: "inbox", title: "One", Component: Item });
          plugin.addComposerPillItem({ id: "inbox", title: "Two", Component: Item });
        `),
      ),
    ).toThrow("Duplicate composer pill item: inbox");
    expect(() =>
      evaluatePluginClientBundle("example", item(`id: "Inbox", title: "Inbox", Component: Item`)),
    ).toThrow("Invalid composer pill item id: Inbox");
    expect(() =>
      evaluatePluginClientBundle("example", item(`id: "inbox", title: " ", Component: Item`)),
    ).toThrow("Composer pill item inbox has no title");
    expect(() =>
      evaluatePluginClientBundle("example", item(`id: "inbox", title: "Inbox", Component: "Item"`)),
    ).toThrow("Composer pill item inbox is not a component");
  });

  it("exposes the footer icon kit, validates registrations, and releases ids on cleanup", async () => {
    const plugin = evaluatePluginClientBundle(
      "footer-icon",
      bundle(`
        const ui = require("@getpaseo/plugin/client/ui");
        const remove = plugin.addSidebarFooterIcon({ id: "inbox", title: "Inbox", Component: ui.SidebarFooterIcon });
        remove();
        plugin.addSidebarFooterIcon({ id: "inbox", title: "New inbox", Component: ui.SidebarFooterIcon });
      `),
    );
    expect(plugin.sidebarItems.footer).toMatchObject([
      { id: "inbox", title: "New inbox", presentation: "icon", Component: expect.any(Function) },
    ]);
    await plugin.cleanup();
    expect(plugin.sidebarItems.footer).toEqual([]);

    const item = (fields: string) =>
      bundle(`function Item() { return null; } plugin.addSidebarFooterIcon({ ${fields} });`);
    expect(() =>
      evaluatePluginClientBundle(
        "footer-icon",
        bundle(`
          function Item() { return null; }
          plugin.addSidebarFooterIcon({ id: "inbox", title: "One", Component: Item });
          plugin.addSidebarFooterIcon({ id: "inbox", title: "Two", Component: Item });
        `),
      ),
    ).toThrow("Duplicate sidebar footer item: inbox");
    expect(() =>
      evaluatePluginClientBundle(
        "footer-icon",
        item(`id: "Inbox", title: "Inbox", Component: Item`),
      ),
    ).toThrow("Invalid sidebar footer item id: Inbox");
    expect(() =>
      evaluatePluginClientBundle("footer-icon", item(`id: "inbox", title: " ", Component: Item`)),
    ).toThrow("Sidebar item inbox has no title");
    expect(() =>
      evaluatePluginClientBundle(
        "footer-icon",
        item(`id: "inbox", title: "Inbox", Component: "Item"`),
      ),
    ).toThrow("Sidebar item inbox is not a component");
  });

  it("expands the addSurface and addSidebarItem aliases to a screen and a legacy header item", () => {
    const plugin = evaluatePluginClientBundle(
      "example",
      bundle(`
        function Surface() { return null; }
        plugin.addSurface("main", Surface);
        plugin.addSidebarItem({ id: "entry", title: "Example", icon: "Blocks", surface: "main" });
      `),
    );

    expect(plugin.surfaces.map(({ id, title }) => ({ id, title }))).toEqual([
      { id: "main", title: "main" },
    ]);
    expect(plugin.sidebarItems).toEqual({ header: [], footer: [] });
    expect(plugin.legacySidebarItems).toEqual([
      { id: "entry", title: "Example", icon: "Blocks", surface: "main" },
    ]);
  });

  it("releases an addSidebarItem alias's header id", () => {
    const plugin = evaluatePluginClientBundle(
      "example",
      bundle(`
        plugin.addScreen({ id: "main", title: "Main", Component: function Screen() { return null; } });
        const remove = plugin.addSidebarItem({ id: "entry", title: "Example", icon: "Blocks", surface: "main" });
        remove();
        plugin.addSidebarHeaderItem({ id: "entry", title: "Replacement", Component() { return null; } });
      `),
    );

    expect(plugin.sidebarItems.header.map((item) => item.title)).toEqual(["Replacement"]);
    expect(plugin.legacySidebarItems).toEqual([]);
  });

  it("rejects a header item that reuses an addSidebarItem id", () => {
    expect(() =>
      evaluatePluginClientBundle(
        "example",
        bundle(`
          plugin.addScreen({ id: "main", title: "Main", Component: function Screen() { return null; } });
          plugin.addSidebarItem({ id: "entry", title: "Example", icon: "Blocks", surface: "main" });
          plugin.addSidebarHeaderItem({ id: "entry", title: "Other", Component() { return null; } });
        `),
      ),
    ).toThrow("Duplicate sidebar header item: entry");
  });

  it("normalizes sidebar badges and republishes only when one changes", () => {
    let changes = 0;
    const plugin = runPluginClientBundle(
      { serverId: "server-1", pluginId: "badges" },
      bundle(`
        function Surface() { return null; }
        plugin.addSurface("main", Surface);
        plugin.addSidebarItem({ id: "main", title: "Todo", icon: "Blocks", surface: "main", badge: 2.7 });
        globalThis.__pluginBadgeClient = plugin;
      `),
      runtime,
      () => {
        changes += 1;
      },
    );
    const client = Reflect.get(globalThis, "__pluginBadgeClient") as {
      setSidebarBadge(id: string, badge: number | null): void;
    };

    expect(plugin.legacySidebarItems[0]?.badge).toBe(2);

    client.setSidebarBadge("main", 5);
    expect(plugin.legacySidebarItems[0]?.badge).toBe(5);
    expect(changes).toBe(1);

    client.setSidebarBadge("main", 5);
    expect(changes).toBe(1);

    client.setSidebarBadge("main", 0);
    expect(plugin.legacySidebarItems[0]?.badge).toBeUndefined();
    expect(changes).toBe(2);

    client.setSidebarBadge("main", null);
    expect(changes).toBe(2);

    expect(() => client.setSidebarBadge("missing", 1)).toThrow(
      "Sidebar item is unavailable: missing",
    );
  });

  it("collects a declarative attachment source", () => {
    const plugin = evaluatePluginClientBundle(
      "linear",
      bundle(`
        plugin.addAttachmentSource({
          id: "issues",
          title: "Linear issue",
          icon: "CircleDot",
          pickerTitle: "Attach Linear issue",
          searchPlaceholder: "Search by identifier or title",
          search: { name: "issues.search", input: {}, output: {} },
        });
      `),
    );

    expect(plugin.attachmentSources).toEqual([
      {
        id: "issues",
        title: "Linear issue",
        icon: "CircleDot",
        pickerTitle: "Attach Linear issue",
        searchPlaceholder: "Search by identifier or title",
        search: { name: "issues.search", input: {}, output: {} },
      },
    ]);
  });

  it("collects contextual workspace panels and Command Center items", () => {
    const plugin = evaluatePluginClientBundle(
      "review",
      bundle(`
        function ReviewPanel() { return null; }
        plugin.addWorkspacePanel({
          id: "review",
          title: "Review",
          icon: "Scan",
          context: "agent",
          Component: ReviewPanel,
        });
        plugin.addCommandCenterItem({
          id: "open-review",
          title: "Open review",
          icon: "Scan",
          context: "agent",
          onSelect() {},
        });
      `),
    );

    expect(
      plugin.workspacePanels.map(({ id, title, icon, context, locations }) => ({
        id,
        title,
        icon,
        context,
        locations,
      })),
    ).toEqual([
      {
        id: "review",
        title: "Review",
        icon: "Scan",
        context: "agent",
        locations: ["workspace"],
      },
    ]);
    expect(
      selectItems(plugin).map(({ id, title, icon, context }) => ({
        id,
        title,
        icon,
        context,
      })),
    ).toEqual([{ id: "open-review", title: "Open review", icon: "Scan", context: "agent" }]);
  });

  it("registers workspace and agent panels with stable aliases", () => {
    const plugin = evaluatePluginClientBundle(
      "panels",
      bundle(`
      const Component = () => null;
      plugin.addWorkspacePanel({ id: "workspace", title: "Workspace", icon: "File", Component });
      plugin.addAgentPanel({ id: "agent", title: "Agent", icon: "File", Component });
      plugin.addWorkspacePanel({ id: "legacy", title: "Legacy", icon: "File", context: "agent", Component });
    `),
    );
    expect(plugin.workspacePanels.map(({ id, context }) => ({ id, context }))).toEqual([
      { id: "workspace", context: "workspace" },
      { id: "agent", context: "agent" },
      { id: "legacy", context: "agent" },
    ]);
  });

  it("collects params schema and identity on workspace and agent panels and rejects invalid values", () => {
    const plugin = evaluatePluginClientBundle(
      "panels",
      bundle(`
      const { z } = require("zod");
      const Component = () => null;
      const schema = z.object({ prNumber: z.number() });
      const identity = (p) => String(p.prNumber);
      plugin.addWorkspacePanel({ id: "pr", title: "PR", icon: "File", params: schema, identity, Component });
      plugin.addAgentPanel({ id: "review", title: "Review", icon: "File", params: schema, identity, Component });
    `),
    );
    expect(plugin.workspacePanels[0]?.paramsSchema).toBeDefined();
    expect(plugin.workspacePanels[0]?.identity).toBeTypeOf("function");
    expect(plugin.workspacePanels[1]?.paramsSchema).toBeDefined();
    expect(plugin.workspacePanels[1]?.identity).toBeTypeOf("function");

    expect(() =>
      evaluatePluginClientBundle(
        "panels",
        bundle(`
        plugin.addWorkspacePanel({ id: "bad-schema", title: "Bad", icon: "File", params: {}, Component: () => null });
      `),
      ),
    ).toThrow("Workspace panel bad-schema has invalid params schema");

    expect(() =>
      evaluatePluginClientBundle(
        "panels",
        bundle(`
        plugin.addWorkspacePanel({ id: "bad-identity", title: "Bad", icon: "File", identity: "nope", Component: () => null });
      `),
      ),
    ).toThrow("Workspace panel bad-identity has invalid identity function");
  });

  it("registers inline SVG and component icons", () => {
    const svg = '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M4 4h16v16H4z" /></svg>';
    const plugin = evaluatePluginClientBundle(
      "review",
      bundle(`
        function ReviewPanel() { return null; }
        function BadgeIcon() { return null; }
        plugin.addWorkspacePanel({
          id: "review",
          title: "Review",
          icon: { svg: ${JSON.stringify(`  ${svg}\n`)} },
          context: "workspace",
          Component: ReviewPanel,
        });
        plugin.addCommandCenterItem({
          id: "open-review",
          title: "Open review",
          icon: BadgeIcon,
          context: "global",
          onSelect() {},
        });
        plugin.addAttachmentSource({
          id: "issues",
          title: "Issues",
          icon: { svg: ${JSON.stringify(svg)} },
          pickerTitle: "Attach issue",
          searchPlaceholder: "Search",
          search: { name: "issues.search", input: {}, output: {} },
        });
      `),
    );

    expect(plugin.workspacePanels[0]?.icon).toEqual({ svg });
    expect(selectItems(plugin)[0]?.icon).toHaveProperty("name", "BadgeIcon");
    expect(plugin.attachmentSources[0]?.icon).toEqual({ svg });
  });

  it.each([
    [
      "workspace panel",
      `plugin.addWorkspacePanel({ id: "review", title: "Review", icon: ICON, context: "workspace", Component() { return null; } })`,
      "Workspace panel review has an invalid icon: script elements are not allowed",
    ],
    [
      "Command Center item",
      `plugin.addCommandCenterItem({ id: "review", title: "Review", icon: ICON, context: "global", onSelect() {} })`,
      "Command Center item review has an invalid icon: script elements are not allowed",
    ],
    [
      "settings screen",
      `plugin.addSettingsScreen({ id: "review", title: "Review", icon: ICON, Component() { return null; } })`,
      "Settings screen review has an invalid icon: script elements are not allowed",
    ],
    [
      "attachment source",
      `plugin.addAttachmentSource({ id: "review", title: "Review", icon: ICON, pickerTitle: "Pick", searchPlaceholder: "Search", search: { name: "issues.search", input: {}, output: {} } })`,
      "Attachment source review has an invalid icon: script elements are not allowed",
    ],
  ])("fails the plugin when a %s registers an unsafe SVG", (_kind, registration, message) => {
    const icon = JSON.stringify({ svg: "<svg><script>run()</script></svg>" });

    expect(() =>
      evaluatePluginClientBundle("review", bundle(registration.replace("ICON", icon))),
    ).toThrow(message);
  });

  it("normalizes, filters unknown, and validates workspace panel locations", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const plugin = evaluatePluginClientBundle(
        "review",
        bundle(`
          function ReviewPanel() { return null; }
          plugin.addWorkspacePanel({
            id: "review",
            title: "Review",
            icon: "Scan",
            context: "agent",
            locations: ["workspace", "explorer"],
            Component: ReviewPanel,
          });
          plugin.addWorkspacePanel({
            id: "partial",
            title: "Partial",
            icon: "Scan",
            context: "workspace",
            locations: ["workspace", "sidebar"],
            Component: ReviewPanel,
          });
          plugin.addWorkspacePanel({
            id: "future-only",
            title: "Future only",
            icon: "Scan",
            context: "workspace",
            locations: ["sidebar"],
            Component: ReviewPanel,
          });
        `),
      );
      expect(plugin.workspacePanels.map((p) => [p.id, p.locations])).toEqual([
        ["review", ["workspace", "explorer"]],
        ["partial", ["workspace"]],
      ]);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }

    for (const [locations, message] of [
      ["[]", "must support at least one location"],
      ['["explorer", "explorer"]', "has duplicate locations"],
    ] as const) {
      expect(() =>
        evaluatePluginClientBundle(
          "review",
          bundle(`
            function ReviewPanel() { return null; }
            plugin.addWorkspacePanel({
              id: "review",
              title: "Review",
              icon: "Scan",
              context: "agent",
              locations: ${locations},
              Component: ReviewPanel,
            });
          `),
        ),
      ).toThrow(message);
    }
  });

  it("validates minWidth on addWorkspacePanel and addAgentPanel", () => {
    const plugin = evaluatePluginClientBundle(
      "panels",
      bundle(`
        const Component = () => null;
        plugin.addWorkspacePanel({ id: "wide", title: "Wide", icon: "File", locations: ["explorer"], minWidth: 480, Component });
        plugin.addAgentPanel({ id: "agent-wide", title: "Agent", icon: "File", locations: ["explorer"], minWidth: 520, Component });
        plugin.addWorkspacePanel({ id: "default-width", title: "Default", icon: "File", Component });
      `),
    );
    expect(plugin.workspacePanels.map(({ id, minWidth }) => ({ id, minWidth }))).toEqual([
      { id: "wide", minWidth: 480 },
      { id: "agent-wide", minWidth: 520 },
      { id: "default-width", minWidth: undefined },
    ]);

    for (const invalid of ["0", "-10", "NaN", "Infinity", "-Infinity", '"480"', "null"]) {
      expect(() =>
        evaluatePluginClientBundle(
          "panels",
          bundle(
            `plugin.addWorkspacePanel({ id: "bad", title: "Bad", icon: "File", minWidth: ${invalid}, Component: () => null });`,
          ),
        ),
      ).toThrow("minWidth");
      expect(() =>
        evaluatePluginClientBundle(
          "panels",
          bundle(
            `plugin.addAgentPanel({ id: "bad", title: "Bad", icon: "File", minWidth: ${invalid}, Component: () => null });`,
          ),
        ),
      ).toThrow("minWidth");
    }
  });

  it("keeps legacy commands with invalid shortcuts and validates/normalizes Forge client providers", () => {
    const cmd = evaluatePluginClientBundle(
      "review",
      bundle(
        `plugin.addCommandCenterItem({ id: "open", title: "Open", icon: "File", context: "global", shortcut: "Mod+", onSelect() {} });`,
      ),
    );
    expect(cmd.commandCenterItems).toEqual([
      expect.objectContaining({ id: "open", context: "global", title: "Open" }),
    ]);
    expect(cmd.keybindings).toEqual([]);

    const forgeDef = (extra = "") =>
      `{ id: "acme", displayName: " Acme ", changeRequestAbbrev: "MR", changeRequestNoun: "merge request", changeRequestNumberPrefix: "!", issueNumberPrefix: "#", signIn: null, ${extra} }`;

    const valid = evaluatePluginClientBundle(
      "acme",
      bundle(`
        plugin.addForgeClientProvider({
          definition: { ...${forgeDef()}, id: " 1.acme_forge ", cloudHosts: [" Code.Acme.Test. ", "ssh.code.acme.test"] },
          facts: { family: " 2.shared_facts ", schema: { safeParse: (v) => ({ success: true, data: v }) } },
          view: { icon: { kind: "svg-path", viewBox: [0, 0, 24, 24], path: "M0 0h24v24H0z" }, brandColor: { light: "#ff6a00", dark: "#ff6a00" } },
        });
      `),
    );
    expect(valid.forgeClientProviders?.[0]?.definition).toMatchObject({
      id: "1.acme_forge",
      displayName: "Acme",
      cloudHosts: ["code.acme.test", "ssh.code.acme.test"],
    });
    expect(valid.forgeClientProviders?.[0]?.facts?.family).toBe("2.shared_facts");

    expect(() =>
      evaluatePluginClientBundle(
        "acme",
        bundle(
          `plugin.addForgeClientProvider({ definition: ${forgeDef('cloudHosts: ["Code.Acme.Test.", "code.acme.test"]')} });`,
        ),
      ),
    ).toThrow("duplicate cloud hosts");

    expect(() =>
      evaluatePluginClientBundle(
        "acme",
        bundle(
          `plugin.addForgeClientProvider({ definition: ${forgeDef()}, view: { icon: { kind: "svg-path", viewBox: [0, 0, 0, 24], path: "M0 0" } } });`,
        ),
      ),
    ).toThrow("invalid SVG path icon");
  });

  it("rejects duplicate workspace panel and Command Center ids", () => {
    expect(() =>
      evaluatePluginClientBundle(
        "review",
        bundle(`
          function Panel() { return null; }
          const panel = { id: "review", title: "Review", icon: "Scan", context: "workspace", Component: Panel };
          plugin.addWorkspacePanel(panel);
          plugin.addWorkspacePanel(panel);
        `),
      ),
    ).toThrow("Duplicate workspace panel: review");

    expect(() =>
      evaluatePluginClientBundle(
        "review",
        bundle(`
          const item = { id: "review", title: "Review", icon: "Scan", context: "global", onSelect() {} };
          plugin.addCommandCenterItem(item);
          plugin.addCommandCenterItem(item);
        `),
      ),
    ).toThrow("Duplicate Command Center item: review");
  });

  it("collects composer items and releases an id on removal", () => {
    const plugin = evaluatePluginClientBundle(
      "review",
      bundle(`
        function Item() { return null; }
        const remove = plugin.addComposerItem({ id: "flag", Component: Item });
        remove();
        plugin.addComposerItem({ id: "flag", Component: Item });
      `),
    );
    expect(plugin.composerItems.map((item) => item.id)).toEqual(["flag"]);
  });

  it("rejects duplicate and non-component composer items", () => {
    expect(() =>
      evaluatePluginClientBundle(
        "review",
        bundle(`
          function Item() { return null; }
          plugin.addComposerItem({ id: "flag", Component: Item });
          plugin.addComposerItem({ id: "flag", Component: Item });
        `),
      ),
    ).toThrow("Duplicate composer item: flag");
    expect(() =>
      evaluatePluginClientBundle(
        "review",
        bundle(`plugin.addComposerItem({ id: "flag", Component: "nope" })`),
      ),
    ).toThrow("Composer item flag is not a component");
  });

  it("runs the client entry with the full runtime context", () => {
    const plugin = evaluatePluginClientBundle(
      "review",
      bundle(`
        if (!plugin.paseo || !plugin.rpc || !plugin.openSurface || !plugin.openPanel || !plugin.addComposerPill) {
          throw new Error("missing client runtime");
        }
      `),
    );
    expect(plugin.id).toBe("review");
  });

  it("rejects duplicate attachment source ids", () => {
    expect(() =>
      evaluatePluginClientBundle(
        "linear",
        bundle(`
          const source = {
            id: "issues",
            title: "Linear issue",
            icon: "CircleDot",
            pickerTitle: "Attach Linear issue",
            searchPlaceholder: "Search",
            search: { name: "issues.search", input: {}, output: {} },
          };
          plugin.addAttachmentSource(source);
          plugin.addAttachmentSource(source);
        `),
      ),
    ).toThrow("Duplicate attachment source: issues");
  });

  it("collects a contributed theme", () => {
    const plugin = evaluatePluginClientBundle(
      "catppuccin",
      bundle(`
        plugin.addTheme({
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
        });
      `),
    );

    expect(plugin.themes.map((theme) => [theme.id, theme.name])).toEqual([
      ["mocha", "Catppuccin Mocha"],
    ]);
    expect(plugin.themes[0]?.colors.accent).toBe("#cba6f7");
  });

  it("warns and skips an unsupported theme without crashing the plugin, and strips unknown theme keys", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const plugin = evaluatePluginClientBundle(
        "catppuccin",
        bundle(`
          plugin.addScreen({ id: "main", title: "Main", Component: function Screen() { return null; } });
          plugin.addTheme({
            id: "bad-hex",
            name: "Bad Hex",
            appearance: "dark",
            colors: {
              background: "rebeccapurple",
              foreground: "#cdd6f4",
              raised: "#313244",
              control: "#45475a",
              border: "#45475a",
              mutedForeground: "#a6adc8",
              ring: "#6c7086",
            },
          });
          plugin.addTheme({
            id: "future-appearance",
            name: "High Contrast",
            appearance: "high-contrast",
            colors: {
              background: "#000000",
              foreground: "#ffffff",
              raised: "#111111",
              control: "#222222",
              border: "#333333",
              mutedForeground: "#aaaaaa",
              ring: "#ffffff",
            },
          });
          plugin.addTheme({
            id: "mocha",
            name: "Mocha",
            appearance: "dark",
            extraTop: true,
            colors: {
              background: "#1e1e2e",
              foreground: "#cdd6f4",
              raised: "#313244",
              control: "#45475a",
              border: "#45475a",
              mutedForeground: "#a6adc8",
              ring: "#6c7086",
              futureToken: "#ffffff",
            },
          });
        `),
      );
      expect(plugin.surfaces.map((s) => s.id)).toEqual(["main"]);
      expect(plugin.themes.map((t) => t.id)).toEqual(["mocha"]);
      expect(plugin.themes[0]).not.toHaveProperty("extraTop");
      expect(plugin.themes[0]?.colors).not.toHaveProperty("futureToken");
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("rejects duplicate theme ids", () => {
    expect(() =>
      evaluatePluginClientBundle(
        "catppuccin",
        bundle(`
          const theme = {
            id: "mocha",
            name: "Catppuccin Mocha",
            appearance: "dark",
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
          plugin.addTheme(theme);
          plugin.addTheme(theme);
        `),
      ),
    ).toThrow("Duplicate theme: mocha");
  });

  it("rejects a sidebar placement whose surface does not exist", () => {
    expect(() =>
      evaluatePluginClientBundle(
        "example",
        bundle(`
          plugin.addSidebarItem({ id: "main", title: "Example", icon: "Blocks", surface: "missing" });
        `),
      ),
    ).toThrow("references missing surface missing");
  });

  it("rejects a bundle without a default contribution function", () => {
    expect(() => evaluatePluginClientBundle("example", `(function() { return {}; })`)).toThrow(
      "must default export a function",
    );
  });

  it("requires a cleanup function", () => {
    expect(() =>
      evaluatePluginClientBundle("example", `(function() { return { default: function() {} }; })`),
    ).toThrow("must return a cleanup function");
  });

  it("provides the host Icon component through @getpaseo/plugin/client/ui", () => {
    const plugin = evaluatePluginClientBundle(
      "example",
      `(function(require) {
        const { Icon } = require("@getpaseo/plugin/client/ui");
        const module = { exports: {} };
        module.exports.default = function(plugin) {
          plugin.addScreen({ id: "main", title: "Main", Component: function Surface() {
            return Icon({ name: "Settings", size: 18, color: "#123456" });
          } });
          return function() {};
        };
        return module.exports;
      })`,
    );

    const Component = plugin.surfaces[0]?.Component;
    expect(Component).toBeTypeOf("function");
    const element = (Component as (props: never) => { props: unknown })({} as never);
    expect(element).toMatchObject({ props: { size: 18, color: "#123456" } });
  });

  it("provides Paseo UI through @getpaseo/plugin/client/ui", () => {
    const plugin = evaluatePluginClientBundle(
      "example",
      `(function(require) {
        const { Icon, ProjectIcon, ProviderIcon, Modal, useToast, SettingsSection, SidebarRow, ComposerPill, StreamedText, HtmlFrame } = require("@getpaseo/plugin/client/ui");
        const module = { exports: {} };
        module.exports.default = function(plugin) {
          if (typeof Icon !== "function" || typeof ProjectIcon !== "function" || typeof ProviderIcon !== "function" || typeof Modal !== "function" || typeof Modal.Content !== "function" || typeof useToast !== "function" || typeof SettingsSection !== "function" || typeof SidebarRow !== "function" || typeof ComposerPill !== "function" || typeof StreamedText !== "function" || !HtmlFrame || typeof HtmlFrame.render !== "function") {
            throw new Error("React Native plugin UI is incomplete");
          }
          plugin.addSurface("main", function Surface() { return null; });
          return function() {};
        };
        return module.exports;
      })`,
    );

    expect(plugin.surfaces.map((surface) => surface.id)).toEqual(["main"]);
  });

  it("keeps the host reveal hook on the deprecated client/react-native entry", () => {
    const plugin = evaluatePluginClientBundle(
      "legacy-reveal",
      bundle(`
        const legacy = require("@getpaseo/plugin/client/react-native");
        const ui = require("@getpaseo/plugin/client/ui");
        if (typeof legacy.useRevealedText !== "function") throw new Error("Missing legacy reveal hook");
        if (legacy.StreamedText !== ui.StreamedText) throw new Error("Missing current UI exports");
        if ("useRevealedText" in ui) throw new Error("Legacy hook leaked into current UI");
        plugin.addScreen({ id: "reveal", title: "Reveal", Component: legacy.useRevealedText });
      `),
    );
    expect(plugin.surfaces[0]?.Component).toBe(useRevealedText);
  });

  it("keeps shared and client runtime exports separate", () => {
    expect(() =>
      evaluatePluginClientBundle(
        "example",
        `(function(require) {
      const shared = require("@getpaseo/plugin");
      const client = require("@getpaseo/plugin/client");
      const { AgentChat, ExternalLink, Loading, Markdown } = require("@getpaseo/plugin/client/ui");
      if (typeof AgentChat !== "function") throw new Error("AgentChat");
      if (typeof Markdown !== "function") throw new Error("Markdown");
      if (typeof ExternalLink !== "function") throw new Error("ExternalLink");
      if (typeof Loading !== "function") throw new Error("Loading");
      for (const name of ["usePaseo", "useRpc", "useSettings", "useAgent", "useWorkspace", "openExternalUrl", "useFileText", "useFileBytes", "useFileUrl", "PluginFileConflictError", "PluginFileDeletedError"]) {
        if (name in shared || typeof client[name] !== "function") throw new Error(name);
      }
      if ("Icon" in shared || typeof shared.PluginAttachmentItemSchema.parse !== "function") throw new Error("shared exports");
      return { default() { return () => {}; } };
    })`,
      ),
    ).not.toThrow();
  });

  it.each([
    "@getpaseo/plugin/server",
    "@getpaseo/plugin/server/provider",
    "@getpaseo/plugin/server/acp",
    "@getpaseo/plugin/server/forge-toolkit",
    "@getpaseo/plugin/client/host",
    "@getpaseo/plugin/react-native",
    "@getpaseo/plugin/ui",
    "@getpaseo/plugin/host",
    "@paseo/plugin",
  ])("rejects %s in the client loader", (specifier) => {
    expect(() =>
      evaluatePluginClientBundle(
        "example",
        `(function(require) { require("${specifier}"); return {}; })`,
      ),
    ).toThrow("not available in plugin client code");
  });

  it("resolves shared RPC helpers from @getpaseo/plugin", () => {
    const plugin = evaluatePluginClientBundle(
      "example",
      `(function(require) {
        const { defineRpc, defineAttachmentSource } = require("@getpaseo/plugin");
        const search = defineRpc({ name: "issues.search", input: {}, output: {} });
        const module = { exports: {} };
        module.exports.default = function(plugin) {
          plugin.addAttachmentSource(defineAttachmentSource({
            id: "issues",
            title: "Issue",
            icon: "CircleDot",
            pickerTitle: "Attach issue",
            searchPlaceholder: "Search",
            search,
          }));
          return function() {};
        };
        return module.exports;
      })`,
    );

    expect(plugin.attachmentSources.map((source) => source.search.name)).toEqual(["issues.search"]);
  });

  it("provides Forge helpers through the shared SDK runtime", () => {
    const plugin = evaluatePluginClientBundle(
      "acme",
      `(function(require) {
        const shared = require("@getpaseo/plugin");
        const definition = shared.defineForgeClientProvider({
          definition: {
            id: "acme",
            displayName: "Acme",
            changeRequestAbbrev: "CR",
            changeRequestNoun: "change request",
            changeRequestNumberPrefix: "!",
            issueNumberPrefix: "#",
            signIn: null,
          },
        });
        return { default: function(plugin) {
          plugin.addForgeClientProvider(definition);
          return function() {};
        } };
      })`,
    );

    expect(plugin.forgeClientProviders?.[0]?.definition.displayName).toBe("Acme");
  });

  it("rejects modules that are not part of the client runtime", () => {
    expect(() =>
      evaluatePluginClientBundle(
        "example",
        `(function(require) {
          require("fs");
          const module = { exports: {} };
          module.exports.default = function() { return function() {}; };
          return module.exports;
        })`,
      ),
    ).toThrow('Module "fs" is not available in plugin client code');
  });

  it("does not publish partial contributions when setup fails", () => {
    expect(() =>
      evaluatePluginClientBundle(
        "example",
        `(function() { return { default: function(plugin) {
          plugin.addSurface("main", function() { return null; });
          throw new Error("setup exploded");
        } }; })`,
      ),
    ).toThrow("setup exploded");
  });

  it("omits PushNotificationIOS, default, and non-enumerable getters while keeping other exports lazy", () => {
    let platformReads = 0;
    let pushReads = 0;
    let nativeModulesReads = 0;
    let asyncStorageReads = 0;
    const raw = {
      get Platform() {
        platformReads += 1;
        return { OS: "ios" };
      },
      get PushNotificationIOS() {
        pushReads += 1;
        throw new Error("`new NativeEventEmitter()` requires a non-null argument.");
      },
      get NativeModules() {
        nativeModulesReads += 1;
        return { CustomModule: true };
      },
    };
    const interopNamespace = Object.defineProperties(
      {},
      {
        Platform: Object.getOwnPropertyDescriptor(raw, "Platform")!,
        PushNotificationIOS: Object.getOwnPropertyDescriptor(raw, "PushNotificationIOS")!,
        NativeModules: Object.getOwnPropertyDescriptor(raw, "NativeModules")!,
        AsyncStorage: {
          configurable: true,
          enumerable: false,
          get() {
            asyncStorageReads += 1;
            throw new Error("AsyncStorage has been removed from react-native core.");
          },
        },
        default: { enumerable: true, value: raw },
      },
    );

    const safe = createPluginReactNativeRuntime(interopNamespace);

    expect(platformReads).toBe(0);
    expect(pushReads).toBe(0);
    expect(nativeModulesReads).toBe(0);
    expect(asyncStorageReads).toBe(0);
    expect(Object.getOwnPropertyNames(safe)).toEqual(["Platform", "NativeModules"]);
    expect("PushNotificationIOS" in safe).toBe(false);
    expect("AsyncStorage" in safe).toBe(false);
    expect("default" in safe).toBe(false);
    expect(Object.assign({}, safe)).toEqual({
      Platform: { OS: "ios" },
      NativeModules: { CustomModule: true },
    });
    expect(platformReads).toBe(1);
    expect(nativeModulesReads).toBe(1);
    expect(pushReads).toBe(0);
    expect(asyncStorageReads).toBe(0);
  });

  it("wires require('react-native') to the filtered runtime instead of the raw namespace", () => {
    let exposed: Record<string, unknown> | undefined;
    const plugin = evaluatePluginClientBundle(
      "rn-safe",
      `(function(require) {
        const rn = require("react-native");
        return {
          default: function(plugin) {
            plugin.addSurface("probe", function() { return null; });
            globalThis.__testPluginRn = rn;
            return function() {};
          },
        };
      })`,
    );
    exposed = (globalThis as Record<string, unknown>).__testPluginRn as
      | Record<string, unknown>
      | undefined;
    delete (globalThis as Record<string, unknown>).__testPluginRn;

    expect(plugin.id).toBe("rn-safe");
    expect(exposed).toBeDefined();
    expect(exposed).not.toBe(ReactNative);
    const expectedKeys = Object.keys(ReactNative)
      .filter((key) => !OMITTED_REACT_NATIVE_EXPORTS.has(key))
      .sort();
    expect(Object.getOwnPropertyNames(exposed!).sort()).toEqual(expectedKeys);
    expect("PushNotificationIOS" in exposed!).toBe(false);
    expect("default" in exposed!).toBe(false);
    expect(exposed!.Platform).toBe(ReactNative.Platform);
    expect(exposed!.NativeModules).toBe(ReactNative.NativeModules);
  });

  it("excludes PushNotificationIOS and checks enumerable react-native/index.js getters for invariant throws", () => {
    const require = createRequire(import.meta.url);
    const rnIndexPath = require.resolve("react-native/index.js");
    const rnIndexSource = readFileSync(rnIndexPath, "utf8");
    const getterBodies = new Map<string, string>();
    const getterPattern = /get\s+([A-Za-z0-9_$]+)\s*\(\)\s*\{([\s\S]*?)\n\s*\},/g;
    for (const match of rnIndexSource.matchAll(getterPattern)) {
      getterBodies.set(match[1]!, match[2]!);
    }
    expect(getterBodies.size).toBeGreaterThan(0);
    expect(getterBodies.has("PushNotificationIOS")).toBe(true);
    expect(OMITTED_REACT_NATIVE_EXPORTS.has("PushNotificationIOS")).toBe(true);

    for (const [name, body] of getterBodies) {
      if (OMITTED_REACT_NATIVE_EXPORTS.has(name)) continue;
      expect(body, `throwing enumerable getter ${name} in react-native/index.js`).not.toContain(
        "invariant(",
      );
    }
  });
});

it("binds imported getters to each originating installation across delayed callbacks", async () => {
  const calls: string[] = [];
  const hostRuntime = (installation: string): PluginClientRuntime => ({
    ...runtime,
    hosts: {
      getSnapshot: () => [],
      subscribe: () => () => {},
      getPaseoClient(serverId) {
        calls.push(`${installation}/${serverId}`);
        return runtime.paseo;
      },
    },
  });
  const source = bundle(`
    const { getPaseoClient } = require("@getpaseo/plugin/client");
    getPaseoClient("entry-host");
    plugin.addCommandCenterItem({
      id: "read", title: "Read", icon: "Server", context: "global",
      onSelect: async () => { await Promise.resolve(); getPaseoClient("target-host"); },
    });
  `);
  const first = runPluginClientBundle(
    { serverId: "first", pluginId: "same-id" },
    source,
    hostRuntime("first"),
  );
  const second = runPluginClientBundle(
    { serverId: "second", pluginId: "same-id" },
    source,
    hostRuntime("second"),
  );
  // Both callbacks run after the second bundle has evaluated.
  await selectItems(first)[0].onSelect({} as never);
  await selectItems(second)[0].onSelect({} as never);
  expect(calls).toEqual([
    "first/entry-host",
    "second/entry-host",
    "first/target-host",
    "second/target-host",
  ]);
  await first.cleanup();
  await second.cleanup();
});

describe("file panels", () => {
  const panel =
    '{ id: "pdf", title: "PDF", icon: "FileText", files: { extensions: ["pdf"] }, Component() { return null; } }';
  it("registers a panel and removes it on cleanup", async () => {
    const plugin = evaluatePluginClientBundle("files", bundle(`plugin.addFilePanel(${panel})`));
    expect(plugin.filePanels.map(({ id, title, files }) => ({ id, title, files }))).toEqual([
      { id: "pdf", title: "PDF", files: { extensions: ["pdf"] } },
    ]);
    await plugin.cleanup();
    expect(plugin.filePanels).toEqual([]);
  });
  it("warns and ignores unknown matcher keys, and skips only the file panel when no known matcher remains", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const plugin = evaluatePluginClientBundle(
        "files",
        bundle(`
          plugin.addScreen({ id: "main", title: "Main", Component: function Screen() { return null; } });
          plugin.addFilePanel({
            id: "future-only",
            title: "Future",
            icon: "FileText",
            files: { pattern: "*.pdf" },
            Component() { return null; },
          });
          plugin.addFilePanel({
            id: "mixed",
            title: "Mixed",
            icon: "FileText",
            files: { extensions: ["pdf"], glob: ["*.pdf"] },
            Component() { return null; },
          });
        `),
      );
      expect(plugin.surfaces.map((s) => s.id)).toEqual(["main"]);
      expect(plugin.filePanels.map((p) => ({ id: p.id, files: p.files }))).toEqual([
        { id: "mixed", files: { extensions: ["pdf"] } },
      ]);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ['files: { extensions: ["pdf"] }', 'files: { extensions: [".pdf"] }', "selector"],
    ['files: { extensions: ["pdf"] }', 'files: { extensions: ["*"] }', "selector"],
    ['files: { extensions: ["pdf"] }', 'files: { extensions: ["foo/bar"] }', "selector"],
    ['files: { extensions: ["pdf"] }', "files: { extensions: [] }", "selector"],
    ['files: { extensions: ["pdf"] }', 'files: { extensions: [], filenames: ["a/b"] }', "selector"],
    ['id: "pdf"', 'id: "Bad"', "file panel id"],
    ['title: "PDF"', 'title: " "', "title"],
    ["Component() { return null; }", "Component: {}", "component"],
    ['icon: "FileText"', 'icon: ""', "icon"],
  ])("rejects invalid registration %s → %s", (from, to, error) => {
    expect(() =>
      evaluatePluginClientBundle(
        "files",
        bundle(`plugin.addFilePanel(${panel.replace(from, to)})`),
      ),
    ).toThrow(error);
  });
  it("accepts filename selectors and rejects duplicate IDs", () => {
    const source = panel.replace(
      'extensions: ["pdf"]',
      'extensions: [], filenames: ["Dockerfile"]',
    );
    const plugin = evaluatePluginClientBundle("files", bundle(`plugin.addFilePanel(${source})`));
    expect(plugin.filePanels[0]?.files).toEqual({ extensions: [], filenames: ["Dockerfile"] });
    expect(() =>
      evaluatePluginClientBundle(
        "files",
        bundle(`plugin.addFilePanel(${source}); plugin.addFilePanel(${source})`),
      ),
    ).toThrow("Duplicate file panel");
  });

  it("validates minWidth on addFilePanel", () => {
    const withMinWidth = panel.replace(
      'files: { extensions: ["pdf"] }',
      'files: { extensions: ["pdf"] }, minWidth: 480',
    );
    const plugin = evaluatePluginClientBundle(
      "files",
      bundle(`plugin.addFilePanel(${withMinWidth})`),
    );
    expect(plugin.filePanels[0]?.minWidth).toBe(480);

    for (const invalid of ["0", "-5", "NaN", "Infinity", '"480"', "null"]) {
      const bad = panel.replace(
        'files: { extensions: ["pdf"] }',
        `files: { extensions: ["pdf"] }, minWidth: ${invalid}`,
      );
      expect(() =>
        evaluatePluginClientBundle("files", bundle(`plugin.addFilePanel(${bad})`)),
      ).toThrow("minWidth");
    }
  });
});

describe("actions and keybindings", () => {
  const OPEN = `plugin.addAction({ id: "open", title: "Open Inbox", icon: "Inbox", context: "global", run() {} })`;

  it("collects actions and keybindings, the first binding taking the action's id", () => {
    const plugin = evaluatePluginClientBundle(
      "inbox",
      bundle(`
        ${OPEN};
        plugin.addAction({ id: "decision.next", title: "Next decision", context: "global" });
        plugin.addKeybinding({ action: "open", combo: "Mod+Shift+I" });
        plugin.addKeybinding({ action: "open", combo: "Mod+Shift+O", id: "open.alternate" });
        plugin.addKeybinding({ action: "decision.next", combo: "J", when: { scope: "list" } });
      `),
    );

    expect(plugin.actions.map((action) => [action.id, action.context])).toEqual([
      ["open", "global"],
      ["decision.next", "global"],
    ]);
    expect(plugin.keybindings).toEqual([
      { id: "open", action: "open", combo: "Mod+Shift+I" },
      { id: "open.alternate", action: "open", combo: "Mod+Shift+O" },
      { id: "decision.next", action: "decision.next", combo: "J", scope: "list" },
    ]);
  });

  it("refuses a keybinding the user could never keep", () => {
    const cases: Array<[string, string]> = [
      [`plugin.addKeybinding({ action: "missing", combo: "J" })`, 'Unknown action "missing"'],
      [
        `${OPEN}; plugin.addKeybinding({ action: "open", combo: "J" }); plugin.addKeybinding({ action: "open", combo: "K" })`,
        "needs its own id",
      ],
      [`${OPEN}; plugin.addKeybinding({ action: "open", combo: "Mod+Nope" })`, "Invalid combo"],
      [
        `${OPEN}; plugin.addKeybinding({ action: "open", combo: "J", when: { scope: "Bad Scope" } })`,
        "Invalid",
      ],
    ];
    for (const [body, message] of cases) {
      expect(() => evaluatePluginClientBundle("inbox", bundle(body))).toThrow(message);
    }
  });

  it("warns and skips a keybinding with unknown when predicate keys instead of firing unconditionally or crashing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const plugin = evaluatePluginClientBundle(
        "inbox",
        bundle(`
          ${OPEN};
          plugin.addKeybinding({ action: "open", combo: "J", when: { editable: false } });
          plugin.addKeybinding({ action: "open", combo: "K", id: "open.scoped", when: { scope: "list", platform: "desktop" } });
          plugin.addKeybinding({ action: "open", combo: "Mod+Shift+I" });
        `),
      );
      expect(plugin.actions.map((a) => a.id)).toEqual(["open"]);
      expect(plugin.keybindings).toEqual([{ id: "open", action: "open", combo: "Mod+Shift+I" }]);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("warns and skips contributions with unknown context or unknown Lucide icon without aborting setup", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const plugin = evaluatePluginClientBundle(
        "inbox",
        bundle(`
          function Panel() { return null; }
          plugin.addScreen({ id: "main", title: "Main", Component: Panel });
          plugin.addWorkspacePanel({ id: "bad-ctx", title: "Bad", icon: "Scan", context: "terminal", Component: Panel });
          plugin.addAction({ id: "term-action", title: "Term", context: "terminal", run() {} });
          plugin.addKeybinding({ action: "term-action", combo: "J" });
          plugin.addCommandCenterItem({ id: "cc-term", action: "term-action" });
          plugin.addCommandCenterItem({ id: "cc-manual", title: "Manual", icon: "FutureIcon", context: "terminal", onSelect() {} });
          plugin.addSlashCommand({ name: "term-cmd", description: "Term", context: "terminal", onSubmit() {} });
          plugin.addAction({ id: "ok-action", title: "Ok", icon: "FutureLucideIcon", context: "global", run() {} });
        `),
      );
      expect(plugin.surfaces.map((s) => s.id)).toEqual(["main"]);
      expect(plugin.workspacePanels).toEqual([]);
      expect(plugin.actions.map((a) => [a.id, a.icon])).toEqual([
        ["ok-action", "FutureLucideIcon"],
      ]);
      expect(plugin.keybindings).toEqual([]);
      expect(plugin.commandCenterItems).toEqual([]);
      expect(plugin.clientSlashCommands).toEqual([]);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("refuses an invalid or duplicate action", () => {
    expect(() => evaluatePluginClientBundle("inbox", bundle(`${OPEN}; ${OPEN}`))).toThrow(
      "Duplicate action: open",
    );
    expect(() =>
      evaluatePluginClientBundle(
        "inbox",
        bundle(`plugin.addAction({ id: "Open/Now", title: "Open", context: "global" })`),
      ),
    ).toThrow("Invalid action id");
    expect(() =>
      evaluatePluginClientBundle(
        "inbox",
        bundle(`plugin.addAction({ id: "open", title: "Open", context: 123 })`),
      ),
    ).toThrow("Action open has invalid context");
  });

  it("frees an action's and a keybinding's id on removal", () => {
    const plugin = evaluatePluginClientBundle(
      "inbox",
      bundle(`
        const removeAction = plugin.addAction({ id: "open", title: "Open", context: "global" });
        const removeBinding = plugin.addKeybinding({ action: "open", combo: "J" });
        removeBinding();
        removeAction();
        ${OPEN};
        plugin.addKeybinding({ action: "open", combo: "K" });
      `),
    );
    expect(plugin.keybindings).toEqual([{ id: "open", action: "open", combo: "K" }]);
  });

  it("adds a Command Center item that runs an action", () => {
    const plugin = evaluatePluginClientBundle(
      "inbox",
      bundle(
        `${OPEN}; plugin.addCommandCenterItem({ id: "open-inbox", action: "open", keywords: [" decisions "] })`,
      ),
    );
    expect(plugin.commandCenterItems).toEqual([
      { id: "open-inbox", action: "open", keywords: ["decisions"] },
    ]);

    expect(() =>
      evaluatePluginClientBundle(
        "inbox",
        bundle(`plugin.addCommandCenterItem({ id: "open-inbox", action: "missing" })`),
      ),
    ).toThrow('Unknown action "missing"');
    expect(() =>
      evaluatePluginClientBundle(
        "inbox",
        bundle(
          `${OPEN}; plugin.addCommandCenterItem({ id: "open-inbox", action: "open", context: "global", onSelect() {} })`,
        ),
      ),
    ).toThrow("Command Center item open-inbox runs an action");
  });

  it("refuses a handler or badge for an action the plugin did not add", () => {
    expect(() =>
      evaluatePluginClientBundle(
        "inbox",
        bundle(`require("@getpaseo/plugin/client").useActionHandler("missing", () => {})`),
      ),
    ).toThrow('Unknown action "missing"');
    expect(() =>
      evaluatePluginClientBundle(
        "inbox",
        bundle(`require("@getpaseo/plugin/client/ui").Shortcut({ action: "missing" })`),
      ),
    ).toThrow('Unknown action "missing"');
  });

  it("accepts wrapped memo and forwardRef chat footer item components and rejects duplicates", () => {
    const plugin = evaluatePluginClientBundle(
      "wrapped-footers",
      bundle(`
        const React = require("react");
        const MemoFooter = React.memo(function MemoFooter() { return null; });
        const RefFooter = React.forwardRef(function RefFooter() { return null; });
        plugin.addChatFooterItem({ id: "memo", Component: MemoFooter });
        plugin.addChatFooterItem({ id: "ref", Component: RefFooter });
      `),
    );
    expect(plugin.chatFooterItems.map((entry) => entry.id)).toEqual(["memo", "ref"]);
    expect(() =>
      evaluatePluginClientBundle(
        "wrapped-footers",
        bundle(`
          function Footer() { return null; }
          plugin.addChatFooterItem({ id: "dup", Component: Footer });
          plugin.addChatFooterItem({ id: "dup", Component: Footer });
        `),
      ),
    ).toThrow("Duplicate chat footer item: dup");
  });
});

describe("code block renderer registration", () => {
  it("registers a code block renderer with its own copy of the fence languages", () => {
    const plugin = evaluatePluginClientBundle(
      "tables",
      bundle(`
        const languages = ["CSV", "tsv"];
        plugin.addCodeBlockRenderer({ id: "table", languages, render() { return null; } });
        languages.push("json");
      `),
    );
    expect(plugin.codeBlockRenderers).toEqual([
      { id: "table", languages: ["CSV", "tsv"], render: expect.any(Function) },
    ]);
  });

  const NEEDS_LANGUAGES = "Code block renderer table needs languages";
  it.each([
    [`id: "Table", languages: ["csv"], render`, "Invalid code block renderer id: Table"],
    [`id: " ", languages: ["csv"], render`, "Invalid code block renderer id"],
    [`id: "table", render`, NEEDS_LANGUAGES],
    [`id: "table", languages: "csv", render`, NEEDS_LANGUAGES],
    [`id: "table", languages: [], render`, NEEDS_LANGUAGES],
    [`id: "table", languages: ["csv", ""], render`, NEEDS_LANGUAGES],
    [`id: "table", languages: ["   "], render`, NEEDS_LANGUAGES],
    [`id: "table", languages: [1], render`, NEEDS_LANGUAGES],
    [`id: "table", languages: Array(1), render`, NEEDS_LANGUAGES],
    [`id: "table", languages: ["csv", , "tsv"], render`, NEEDS_LANGUAGES],
    [`id: "table", languages: ["csv"]`, "Code block renderer table has no render function"],
    [
      `id: "table", languages: ["csv"], render: "table"`,
      "Code block renderer table has no render function",
    ],
  ])("rejects a malformed code block renderer: %s", (fields, message) => {
    expect(() =>
      evaluatePluginClientBundle(
        "tables",
        bundle(`function render() { return null; } plugin.addCodeBlockRenderer({ ${fields} });`),
      ),
    ).toThrow(message);
  });

  it("rejects a code block renderer id until the one holding it is removed", () => {
    const register = `plugin.addCodeBlockRenderer({ id: "table", languages: ["csv"], render() { return null; } })`;
    expect(() => evaluatePluginClientBundle("tables", bundle(`${register}; ${register};`))).toThrow(
      "Duplicate code block renderer: table",
    );
    const plugin = evaluatePluginClientBundle(
      "tables",
      bundle(`const remove = ${register}; remove(); ${register};`),
    );
    expect(plugin.codeBlockRenderers.map((renderer) => renderer.id)).toEqual(["table"]);
  });
});
