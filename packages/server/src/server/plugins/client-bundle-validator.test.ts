import { stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { BuiltinPluginLoader } from "./builtin/index.js";
import { validateClientBundle } from "./client-bundle-validator.js";
import { compilePlugin } from "./compiler.js";
import { createPluginTestService } from "./test-fixtures/plugin-service-harness.js";

function bundle(body: string): string {
  return `(function(require) {
    const module = { exports: {} };
    module.exports.default = function(client) { ${body}; return function() {}; };
    return module.exports;
  })`;
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../");
const hostOnlyExamples = [
  "agent-chat",
  "buttons",
  "catppuccin",
  "chat-footer-items",
  "composer-controls",
  "diff-watch",
  "hosts",
  "inline-thinking",
  "linear",
  "local-plugin",
  "media-stream",
  "modal-ui",
  "new-workspace-issues",
  "notifications",
  "pdf-panel",
  "provider-direct",
  "settings",
  "shortcuts",
  "sidebar-footer-icons",
  "sidebar-views",
  "timeline-items",
  "translations",
  "workspace-layout",
  "workspace-row-badges",
] as const;

describe("validateClientBundle", () => {
  it.each([
    [
      "addScreen",
      (id: string) => `client.addScreen({ id: ${JSON.stringify(id)}, title: "T", Component: C })`,
      "screen id",
    ],
    ["addSurface", (id: string) => `client.addSurface(${JSON.stringify(id)}, C)`, "screen id"],
    [
      "addSidebarView",
      (id: string) =>
        `client.addSidebarView({ id: ${JSON.stringify(id)}, title: "T", Component: C })`,
      "sidebar view id",
    ],
    [
      "addSidebarHeaderItem",
      (id: string) =>
        `client.addSidebarHeaderItem({ id: ${JSON.stringify(id)}, title: "T", Component: C })`,
      "sidebar header item id",
    ],
    [
      "addSidebarFooterItem",
      (id: string) =>
        `client.addSidebarFooterItem({ id: ${JSON.stringify(id)}, title: "T", Component: C })`,
      "sidebar footer item id",
    ],
    [
      "addSidebarFooterIcon",
      (id: string) =>
        `client.addSidebarFooterIcon({ id: ${JSON.stringify(id)}, title: "T", Component: C })`,
      "sidebar footer item id",
    ],
    [
      "addSidebarItem (id)",
      (id: string) =>
        `client.addSidebarItem({ id: ${JSON.stringify(id)}, title: "T", icon: "Blocks", surface: "main" })`,
      "sidebar item id",
    ],
    [
      "addSidebarItem (surface)",
      (id: string) =>
        `client.addSidebarItem({ id: "entry", title: "T", icon: "Blocks", surface: ${JSON.stringify(id)} })`,
      "sidebar surface id",
    ],
    [
      "addCommandCenterItem",
      (id: string) =>
        `client.addCommandCenterItem({ id: ${JSON.stringify(id)}, title: "T", icon: "Blocks", context: "global", onSelect() {} })`,
      "Command Center item id",
    ],
    [
      "addSettingsScreen",
      (id: string) =>
        `client.addSettingsScreen({ id: ${JSON.stringify(id)}, title: "T", icon: "Settings", Component: C })`,
      "settings screen id",
    ],
    [
      "addWorkspacePanel",
      (id: string) =>
        `client.addWorkspacePanel({ id: ${JSON.stringify(id)}, title: "T", icon: "File", Component: C })`,
      "workspace panel id",
    ],
    [
      "addAgentPanel",
      (id: string) =>
        `client.addAgentPanel({ id: ${JSON.stringify(id)}, title: "T", icon: "File", Component: C })`,
      "workspace panel id",
    ],
    [
      "addFilePanel",
      (id: string) =>
        `client.addFilePanel({ id: ${JSON.stringify(id)}, title: "T", icon: "File", files: { extensions: ["md"] }, Component: C })`,
      "file panel id",
    ],
    [
      "addComposerItem",
      (id: string) => `client.addComposerItem({ id: ${JSON.stringify(id)}, Component: C })`,
      "composer item id",
    ],
    [
      "addComposerPillItem",
      (id: string) =>
        `client.addComposerPillItem({ id: ${JSON.stringify(id)}, title: "T", Component: C })`,
      "composer pill item id",
    ],
    [
      "addNewWorkspaceItem",
      (id: string) => `client.addNewWorkspaceItem({ id: ${JSON.stringify(id)}, Component: C })`,
      "New workspace item id",
    ],
    [
      "addWorkspaceRowBadgeItem",
      (id: string) =>
        `client.addWorkspaceRowBadgeItem({ id: ${JSON.stringify(id)}, title: "T", icon: "Blocks", Component: C })`,
      "workspace row badge item id",
    ],
    [
      "addChatFooterItem",
      (id: string) => `client.addChatFooterItem({ id: ${JSON.stringify(id)}, Component: C })`,
      "chat footer item id",
    ],
    [
      "addSlashCommand",
      (id: string) =>
        `client.addSlashCommand({ name: ${JSON.stringify(id)}, description: "D", argumentHint: "", context: "workspace", onSubmit() {} })`,
      "client slash command name",
    ],
    [
      "addAttachmentSource",
      (id: string) =>
        `client.addAttachmentSource({ id: ${JSON.stringify(id)}, title: "T", icon: "Blocks", pickerTitle: "P", searchPlaceholder: "S", search: { name: "issues.search", input: {}, output: {} } })`,
      "attachment source id",
    ],
    [
      "addTheme",
      (id: string) =>
        `client.addTheme({ id: ${JSON.stringify(id)}, name: "Theme", appearance: "dark", colors: {} })`,
      "theme id",
    ],
    [
      "addTimelineTransformer",
      (id: string) =>
        `client.addTimelineTransformer({ id: ${JSON.stringify(id)}, query: { itemType: "tool_call" }, transform() { return { items: [] }; } })`,
      "timeline transformer id",
    ],
    [
      "addTimelineRenderer",
      (id: string) =>
        `client.addTimelineRenderer({ kind: ${JSON.stringify(id)}, version: 1, schema: { safeParse(v) { return { success: true, data: v }; } }, Component: C })`,
      "timeline renderer kind",
    ],
    [
      "addHeaderButton",
      (id: string) =>
        `client.addHeaderButton({ id: ${JSON.stringify(id)}, workspaceId: "ws", button: { title: "T", icon: "Scan", behavior: { kind: "action", onPress() {} } } })`,
      "plugin button id",
    ],
    [
      "addComposerPill",
      (id: string) =>
        `client.addComposerPill({ id: ${JSON.stringify(id)}, workspaceId: "ws", agentId: "ag", button: { title: "T", icon: "Scan", behavior: { kind: "action", onPress() {} } } })`,
      "plugin button id",
    ],
  ])("rejects invalid IDs in %s", (_api, makeCall, label) => {
    for (const invalidId of ["team-collab.bots.learning", "my.sidebar", "bad_id", "UpperCase"]) {
      const code = bundle(`function C() { return null; } ${makeCall(invalidId)}`);
      expect(() => validateClientBundle(code)).toThrow(`Invalid ${label}: ${invalidId}`);
    }
  });

  it("rejects non-component registrations, duplicates, missing legacy surfaces, unsafe SVG, empty titles, and invalid actions", () => {
    expect(() =>
      validateClientBundle(
        bundle(`client.addScreen({ id: "main", title: "Main", Component: "nope" })`),
      ),
    ).toThrow("Screen main is not a component");
    expect(() =>
      validateClientBundle(
        bundle(`client.addSidebarView({ id: "main", title: "Main", Component: {} })`),
      ),
    ).toThrow("Sidebar view main is not a component");
    expect(() =>
      validateClientBundle(
        bundle(
          `client.addWorkspacePanel({ id: "main", title: "Main", icon: "File", Component: {} })`,
        ),
      ),
    ).toThrow("Workspace panel main is not a component");
    expect(() =>
      validateClientBundle(
        bundle(
          `client.addFilePanel({ id: "md", title: "MD", icon: "File", files: { extensions: ["md"] }, Component: {} })`,
        ),
      ),
    ).toThrow("File panel md is not a component");

    expect(() =>
      validateClientBundle(
        bundle(`
          function C() { return null; }
          client.addScreen({ id: "main", title: "Main", Component: C });
          client.addScreen({ id: "main", title: "Main 2", Component: C });
        `),
      ),
    ).toThrow("Duplicate screen: main");
    expect(() =>
      validateClientBundle(
        bundle(`
          function C() { return null; }
          client.addSidebarView({ id: "main", title: "Main", Component: C });
          client.addSidebarView({ id: "main", title: "Main 2", Component: C });
        `),
      ),
    ).toThrow("Duplicate sidebar view: main");
    expect(() =>
      validateClientBundle(
        bundle(`
          function C() { return null; }
          client.addWorkspacePanel({ id: "main", title: "Main", icon: "File", Component: C });
          client.addWorkspacePanel({ id: "main", title: "Main 2", icon: "File", Component: C });
        `),
      ),
    ).toThrow("Duplicate workspace panel: main");

    expect(() =>
      validateClientBundle(
        bundle(
          `client.addSidebarItem({ id: "entry", title: "Entry", icon: "Blocks", surface: "missing" })`,
        ),
      ),
    ).toThrow("Sidebar item entry references missing surface missing");

    expect(() =>
      validateClientBundle(
        bundle(
          `client.addWorkspacePanel({ id: "panel", title: "Panel", icon: { svg: "<svg><script>run()</script></svg>" }, Component() { return null; } })`,
        ),
      ),
    ).toThrow("Workspace panel panel has an invalid icon: script elements are not allowed");

    expect(() =>
      validateClientBundle(
        bundle(`client.addScreen({ id: "main", title: "   ", Component() { return null; } })`),
      ),
    ).toThrow("Screen main needs a title");

    expect(() =>
      validateClientBundle(
        bundle(`client.addAction({ id: "Open/Now", title: "Open", context: "global" })`),
      ),
    ).toThrow("Invalid action id: Open/Now");
  });

  it("allows dotted action and keybinding IDs and releases IDs when removed during setup", () => {
    expect(() =>
      validateClientBundle(
        bundle(`
          function C() { return null; }
          const removeScreen = client.addScreen({ id: "main", title: "Main", Component: C });
          removeScreen();
          client.addScreen({ id: "main", title: "Main 2", Component: C });
          client.addAction({ id: "decision.next", title: "Next decision", context: "global" });
          client.addKeybinding({ action: "decision.next", id: "decision.next.alt", combo: "J", when: { scope: "list.view" } });
        `),
      ),
    ).not.toThrow();
  });

  it("accepts a full compiled client plugin with JSX, hooks, SDK modules, runtime proxies, and timers", async () => {
    const directory = await createTempDir("paseo-valid-client-smoke-");
    const entry = path.join(directory, "index.client.tsx");
    await writeFile(
      entry,
      `import React, { forwardRef, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
import { defineAttachmentSource, defineRpc, defineSettings } from "@getpaseo/plugin";
import { defineTranslations, getPaseoClient, useHosts } from "@getpaseo/plugin/client";
import { Icon, Modal, SidebarRow } from "@getpaseo/plugin/client/ui";
import { z } from "zod";

const messages = defineTranslations({
  resources: { en: { title: "Learning" } },
});
const searchRpc = defineRpc({
  name: "team_collab.bots.search",
  input: z.object({ query: z.string() }),
  output: z.object({ items: z.array(z.string()) }),
});
const settings = defineSettings({
  id: "learning_prefs",
  scope: "device",
  version: 1,
  schema: z.object({ enabled: z.boolean() }),
});
const attachments = defineAttachmentSource({
  id: "learning-items",
  title: messages.message("title"),
  icon: "BookOpen",
  pickerTitle: "Attach learning item",
  searchPlaceholder: "Search items",
  search: searchRpc,
});
const styles = StyleSheet.create({
  root: { flex: 1, padding: Platform.select({ ios: 12, default: 16 }) },
});

const Inner = forwardRef(function Inner() {
  const [count, setCount] = useState(0);
  const ref = useRef(null);
  const hosts = useHosts();
  const label = useMemo(() => String(count + hosts.length + Platform.OS.length), [count, hosts.length]);
  const bump = useCallback(() => setCount((n) => n + 1), []);
  useEffect(() => {
    void bump;
    void ref;
  }, [bump]);
  return (
    <View style={styles.root}>
      <Icon name="BookOpen" size={16} color="#fff" />
      <Text>{label}</Text>
      <Modal title="Details" open={false} onOpenChange={() => {}}>
        <Modal.Content>
          <Text>Body</Text>
        </Modal.Content>
      </Modal>
    </View>
  );
});

const Screen = memo(Inner);

function SidebarItem() {
  return <SidebarRow icon="BookOpen" onPress={() => {}} />;
}

export default function contribute(client) {
  void settings;
  void getPaseoClient("host-a");
  void client.hosts.subscribe(() => {});
  void client.rpc(searchRpc, { query: "" });
  void client.paseo.agents.list({ subscribe: {} }).then(() => undefined).catch(() => undefined);
  const timer = setInterval(() => {
    throw new Error("interval must not fire");
  }, 1);
  const timeout = setTimeout(() => {
    throw new Error("timeout must not fire");
  }, 1);
  client.addScreen({ id: "team-collab-learning", title: messages.message("title"), Component: Screen });
  client.addSidebarHeaderItem({ id: "team-collab-learning", title: messages.message("title"), Component: SidebarItem });
  client.addSidebarView({ id: "learning-view", title: messages.message("title"), Component: Screen });
  client.addWorkspacePanel({ id: "learning-panel", title: messages.message("title"), icon: "BookOpen", Component: () => <Screen /> });
  client.addCommandCenterItem({ id: "open-learning", title: messages.message("title"), icon: "BookOpen", context: "global", onSelect() {} });
  client.addSettingsScreen({ id: "learning-settings", title: messages.message("title"), icon: "Settings", Component: Screen });
  client.addFilePanel({ id: "learning-file", title: messages.message("title"), icon: "File", files: { extensions: ["md"] }, Component: () => <Screen /> });
  client.addAttachmentSource(attachments);
  client.onNotificationOpen(() => {});
  return () => {
    clearInterval(timer);
    clearTimeout(timeout);
    throw new Error("cleanup error must be isolated");
  };
}`,
    );

    const { clientBundle } = await compilePlugin({ client: entry, server: null });
    expect(clientBundle).toContain("team-collab-learning");
  });

  it("isolates globalThis mutations and invokes cleanup in finally", () => {
    const key = "__paseoSmokeLeakCheck";
    expect(key in globalThis).toBe(false);
    let cleaned = false;
    Reflect.set(globalThis, "__paseoSmokeCleanupSignal", () => {
      cleaned = true;
    });
    try {
      validateClientBundle(
        bundle(`
          globalThis.${key} = true;
          const notify = globalThis.__paseoSmokeCleanupSignal;
          const timer = setInterval(() => { throw new Error("should never run"); }, 1);
          void timer;
          return () => notify();
        `).replace("return function() {};", ""),
      );
      expect(key in globalThis).toBe(false);
      expect(cleaned).toBe(true);
    } finally {
      Reflect.deleteProperty(globalThis, "__paseoSmokeCleanupSignal");
    }
  });

  it.each(hostOnlyExamples)(
    "compiles official example %s without false positives",
    async (name) => {
      const directory = path.join(repoRoot, "plugin-examples", name);
      const tsxEntry = path.join(directory, "index.client.tsx");
      const tsEntry = path.join(directory, "index.client.ts");
      const entry = (await stat(tsxEntry).catch(() => null))?.isFile() ? tsxEntry : tsEntry;
      const { clientBundle } = await compilePlugin({ client: entry, server: null });
      expect(clientBundle).toBeTruthy();
    },
  );

  it("supports default imports from react and react-native", async () => {
    const directory = await createTempDir("paseo-default-imports-smoke-");
    const entry = path.join(directory, "index.client.tsx");
    await writeFile(
      entry,
      `import React from "react";
import RN from "react-native";

const styles = RN.StyleSheet.create({ box: { flex: RN.Platform.OS === "ios" ? 1 : 2 } });
const Screen = React.memo(function Screen() {
  return <RN.View style={styles.box} />;
});

export default function contribute(client: any) {
  client.addScreen({ id: "default-imports", title: "Default Imports", Component: Screen });
  return () => undefined;
}`,
    );

    const { clientBundle } = await compilePlugin({ client: entry, server: null });
    expect(clientBundle).toContain("default-imports");
  });

  it("defines __DEV__ as false without throwing ReferenceError", async () => {
    const directory = await createTempDir("paseo-dev-flag-smoke-");
    const entry = path.join(directory, "index.client.tsx");
    await writeFile(
      entry,
      `if (__DEV__ || globalThis.__DEV__) {
  throw new Error("should not run in smoke");
}
export default function contribute(client: any) {
  client.addScreen({ id: "dev-flag-ok", title: "OK", Component: () => null });
  return () => undefined;
}`,
    );

    const { clientBundle } = await compilePlugin({ client: entry, server: null });
    expect(clientBundle).toContain("dev-flag-ok");
  });

  it("isolates fetch, process, and unhandled promise rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      validateClientBundle(
        bundle(`
          if (Object.keys(process.env).length !== 0) {
            throw new Error("host process.env leaked");
          }
          process.exit(1);
          process.nextTick(() => {
            throw new Error("nextTick must not run");
          });
          void fetch("https://invalid.example").then((response) => response.json());
          void globalThis.fetch("https://invalid.example");
          void Promise.reject(new Error("boom"));
          void Promise.resolve().then(() => {
            throw new Error("boom2");
          });
          client.addScreen({ id: "isolated-direct", title: "OK", Component: () => null });
        `),
      );

      const directory = await createTempDir("paseo-isolation-smoke-");
      const entry = path.join(directory, "index.client.tsx");
      await writeFile(
        entry,
        `export default function contribute(client: any) {
  if (Object.keys(process.env).length !== 0) {
    throw new Error("host process.env leaked");
  }
  process.exit(1);
  process.nextTick(() => {
    throw new Error("nextTick must not run");
  });
  void fetch("https://invalid.example").then((response) => response.json());
  void globalThis.fetch("https://invalid.example");
  void Promise.reject(new Error("boom"));
  void Promise.resolve().then(() => {
    throw new Error("boom2");
  });
  client.addScreen({ id: "isolated-ok", title: "OK", Component: () => null });
  return () => undefined;
}`,
      );

      const { clientBundle } = await compilePlugin({ client: entry, server: null });
      expect(clientBundle).toContain("isolated-ok");
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("PluginService reload with invalid client contribution ID", () => {
  it.each([
    [
      "addScreen",
      `client.addScreen({ id: "team-collab.bots.learning", title: "Learning", Component: () => null });`,
      "Invalid screen id: team-collab.bots.learning",
      `client.addScreen({ id: "team-collab-bots-learning", title: "Learning", Component: () => null });`,
    ],
    [
      "addSidebarView",
      `client.addSidebarView({ id: "my.sidebar", title: "Sidebar", Component: () => null });`,
      "Invalid sidebar view id: my.sidebar",
      `client.addSidebarView({ id: "my-sidebar", title: "Sidebar", Component: () => null });`,
    ],
  ])(
    "fails reload, records ERROR for listPlugins, and recovers once fixed (%s)",
    async (_case, invalidRegistration, expectedError, fixedRegistration) => {
      const directory = await createTempDir("paseo-plugin-client-reload-");
      const id = "smoke-reload";
      await writeFile(path.join(directory, "paseo-plugin.json"), JSON.stringify({ id }));
      await writeFile(
        path.join(directory, "index.client.tsx"),
        `export default function contribute(client: any) {
  ${fixedRegistration}
  return () => undefined;
}`,
      );
      const service = createPluginTestService(
        directory,
        { [id]: { source: "directory", path: directory } },
        { builtinPlugins: new BuiltinPluginLoader(directory, []) },
      );
      try {
        await service.start();
        expect(await service.listPlugins()).toMatchObject([{ id, status: "running" }]);
        expect(service.catalog().map((item) => item.id)).toEqual([id]);

        await writeFile(
          path.join(directory, "index.client.tsx"),
          `export default function contribute(client: any) {
  ${invalidRegistration}
  return () => undefined;
}`,
        );
        await expect(service.reloadPlugin(id)).rejects.toThrow(expectedError);
        expect(service.catalog()).toEqual([]);
        expect(await service.listPlugins()).toMatchObject([
          expect.objectContaining({ id, status: "failed", error: expectedError }),
        ]);
        expect(service.getLogs(id).map((entry) => entry.message)).toContainEqual(
          expect.stringContaining(`[paseo] Plugin failed to load: ${expectedError}`),
        );

        await writeFile(
          path.join(directory, "index.client.tsx"),
          `export default function contribute(client: any) {
  ${fixedRegistration}
  return () => undefined;
}`,
        );
        const reloaded = await service.reloadPlugin(id);
        expect(reloaded).toMatchObject({ id, status: "running" });
        expect(reloaded.error).toBeUndefined();
        expect(service.catalog().map((item) => item.id)).toEqual([id]);
      } finally {
        await service.stopAllPlugins();
      }
    },
    20_000,
  );
});
