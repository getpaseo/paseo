import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pino from "pino";
import { afterEach, expect, test } from "vitest";
import type { PluginLogEntry } from "@getpaseo/protocol/messages";
import { DaemonConfigStore } from "../../daemon-config-store.js";
import { PluginCompileTimeoutError, compilePlugin } from "../compiler.js";
import { PluginService } from "../index.js";
import { readPluginManifest } from "../manifest.js";
import { DaemonClient } from "../../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../../test-utils/paseo-daemon.js";
import { BuiltinPluginLoader, builtinPlugins, resolveBuiltinPluginsRoot } from "./index.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(root: string, id: string, client = false): Promise<string> {
  const directory = path.join(root, id);
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({ id, requirements: { paseo: ">=0.9.2" } }),
  );
  await writeFile(
    path.join(directory, "index.server.ts"),
    "export default function contribute() { return () => {}; }",
  );
  if (client) {
    await writeFile(
      path.join(directory, "index.client.tsx"),
      "export default function contribute() { const marker = 'builtin-client-marker'; void marker; return () => {}; }",
    );
  }
  return directory;
}

test("listed built-ins resolve to matching manifests and compile", async () => {
  const root = resolveBuiltinPluginsRoot();
  for (const id of builtinPlugins) {
    const directory = path.join(root, id);
    expect((await readPluginManifest(directory)).id).toBe(id);
    const findEntry = async (names: string[]) => {
      for (const name of names) {
        const entry = path.join(directory, name);
        if ((await stat(entry).catch(() => null))?.isFile()) return entry;
      }
      return null;
    };
    const bundles = await compilePlugin({
      server: await findEntry(["index.server.ts", "index.server.tsx"]),
      client: await findEntry(["index.client.ts", "index.client.tsx"]),
    });
    expect(bundles.serverBundle).toBeTruthy();
  }
});

test("listed client bundle is published while plugins are disabled; unlisted directory is inert", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-builtin-fixture-"));
  roots.push(root);
  await fixture(root, "listed", true);
  await fixture(root, "unlisted", true);
  const daemon = await createTestPaseoDaemon({
    daemonVersion: "0.9.2",
    pluginsEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(root, ["listed"]),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.9.2" });
  try {
    await client.connect();
    expect(await client.listPlugins()).toEqual([]);
    const catalog = await client.getPluginCatalog();
    expect(catalog.map(({ id }) => id)).toEqual(["listed"]);
    expect(catalog[0]?.clientBundle).toContain("builtin-client-marker");
  } finally {
    await client.close();
    await daemon.close();
  }
}, 60_000);

test("a repeated catalog fetch leaves out the client bundle the client already holds", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-builtin-catalog-cache-"));
  roots.push(root);
  const directory = await fixture(root, "large", true);
  // About the size of a real plugin client bundle.
  await writeFile(
    path.join(directory, "index.client.tsx"),
    `const payload = ${JSON.stringify("x".repeat(1_000_000))};
export default function contribute() { void payload; return () => {}; }`,
  );
  const daemon = await createTestPaseoDaemon({
    daemonVersion: "0.9.2",
    pluginsEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(root, ["large"]),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.9.2" });
  const responseBytes: number[] = [];
  const unsubscribe = client.subscribeRawMessages((message) => {
    if (message.type === "plugin.catalog.get.response") {
      responseBytes.push(JSON.stringify(message).length);
    }
  });
  try {
    await client.connect();
    const first = await client.getPluginCatalog();
    const second = await client.getPluginCatalog();

    expect(second).toEqual(first);
    expect(second[0]?.clientBundle).toContain("x".repeat(1_000_000));
    expect(responseBytes).toHaveLength(2);
    expect(responseBytes[0]).toBeGreaterThan(1_000_000);
    expect(responseBytes[1]).toBeLessThan(500);
  } finally {
    unsubscribe();
    await client.close();
    await daemon.close();
  }
}, 60_000);

test("directory, Git, and npm installs reject a reserved ID", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-builtin-install-"));
  roots.push(root);
  const directory = await fixture(root, "reserved");
  const gitDirectory = await fixture(root, "git-source");
  await writeFile(
    path.join(gitDirectory, "paseo-plugin.json"),
    JSON.stringify({ id: "reserved", requirements: { paseo: ">=0.9.2" } }),
  );
  execFileSync("git", ["init", "-q", gitDirectory]);
  execFileSync("git", [
    "-C",
    gitDirectory,
    "-c",
    "user.name=Paseo Tests",
    "-c",
    "user.email=paseo@example.test",
    "add",
    ".",
  ]);
  execFileSync("git", [
    "-C",
    gitDirectory,
    "-c",
    "user.name=Paseo Tests",
    "-c",
    "user.email=paseo@example.test",
    "commit",
    "-qm",
    "fixture",
  ]);
  const daemon = await createTestPaseoDaemon({
    daemonVersion: "0.9.2",
    pluginsEnabled: false,
    builtinPlugins: new BuiltinPluginLoader(root, ["reserved"]),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.9.2" });
  try {
    await client.connect();
    await expect(client.installDirectoryPlugin(directory)).rejects.toThrow(
      /reserved for a built-in/,
    );
    await expect(
      client.installPluginSource({ source: pathToFileURL(gitDirectory).href }),
    ).rejects.toThrow(/reserved for a built-in/);
    await expect(
      client.installPluginSource({ source: "npm:unused-fixture", id: "reserved" }),
    ).rejects.toThrow(/reserved for a built-in/);
    // "paseo/<panel>" names Paseo's own panels, so no plugin can take the id.
    await expect(client.installDirectoryPlugin(gitDirectory, "paseo")).rejects.toThrow(
      /reserved for Paseo/,
    );
    await expect(
      client.installPluginSource({ source: "npm:unused-fixture", id: "paseo" }),
    ).rejects.toThrow(/reserved for Paseo/);
    expect(await client.listPlugins()).toEqual([]);
  } finally {
    await client.close();
    await daemon.close();
  }
}, 60_000);

type TestPluginRuntime = NonNullable<
  NonNullable<ConstructorParameters<typeof PluginService>[3]>["runtime"]
>;

async function createBuiltinServiceFixture(
  ids: readonly string[],
  onStart: (plugin: { id: string; directory: string }, attempt: number) => Promise<void>,
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-builtin-startup-"));
  roots.push(root);
  const logs = new Map<string, PluginLogEntry[]>();
  const started: string[] = [];
  const attemptsByPlugin = new Map<string, number>();
  const attemptOrder: string[] = [];

  const append = (pluginId: string, stream: PluginLogEntry["stream"], message: string) => {
    const entries = logs.get(pluginId) ?? [];
    entries.push({
      sequence: entries.length + 1,
      timestamp: "2026-12-08T00:00:00.000Z",
      stream,
      message,
    });
    logs.set(pluginId, entries);
  };

  const runtime: TestPluginRuntime = {
    catalog: () => started.map((id) => ({ id, clientBundle: "", clientBundleHash: "" })),
    invoke: async () => undefined,
    startSubscription: () => {
      throw new Error("No subscriptions in this test");
    },
    getLogs: (pluginId) => logs.get(pluginId) ?? [],
    recordLog: append,
    clearLogs: (pluginId) => {
      logs.delete(pluginId);
    },
    getUsageSourceRegistrations: () => [],
    fetchUsage: async () => undefined,
    discoverUsage: async () => [],
    connectProvider: () => {
      throw new Error("No providers in this test");
    },
    startPlugin: async () => undefined,
    startBuiltinPlugin: async (plugin) => {
      const attempt = (attemptsByPlugin.get(plugin.id) ?? 0) + 1;
      attemptsByPlugin.set(plugin.id, attempt);
      attemptOrder.push(plugin.id);
      append(plugin.id, "stdout", "[paseo] Loading plugin");
      try {
        await onStart(plugin, attempt);
        started.push(plugin.id);
        append(plugin.id, "stdout", "[paseo] Plugin ready");
      } catch (error) {
        append(
          plugin.id,
          "stderr",
          `[paseo] Plugin failed to load: ${error instanceof Error ? error.message : String(error)}`,
        );
        throw error;
      }
    },
    stopPluginById: async () => false,
    stopAll: async () => undefined,
    subscribe: () => () => undefined,
    bindPaseoSessionHost: () => undefined,
  };

  const store = new DaemonConfigStore(root, {
    mcp: { injectIntoAgents: true },
    browserTools: { enabled: false },
    providers: {},
    metadataGeneration: { providers: [] },
    autoArchiveAfterMerge: false,
    enableTerminalAgentHooks: false,
    appendSystemPrompt: "",
    pluginsEnabled: false,
    plugins: {},
  });

  const service = new PluginService(pino({ level: "silent" }), store, "0.9.2", {
    runtime,
    builtinPlugins: new BuiltinPluginLoader(root, ids),
  });

  return { service, attemptOrder };
}

test("retries a built-in plugin once after a compilation timeout and loads remaining built-ins", async () => {
  const { service, attemptOrder } = await createBuiltinServiceFixture(
    ["first-builtin", "second-builtin"],
    async (plugin, attempt) => {
      if (plugin.id === "first-builtin" && attempt === 1) {
        throw new PluginCompileTimeoutError(30_000);
      }
    },
  );

  await service.start();

  expect(attemptOrder).toEqual(["first-builtin", "first-builtin", "second-builtin"]);
  expect(service.catalog().map(({ id }) => id)).toEqual(["first-builtin", "second-builtin"]);
  expect(
    service.getLogs("first-builtin").map(({ stream, message }) => ({ stream, message })),
  ).toEqual([
    { stream: "stdout", message: "[paseo] Loading plugin" },
    {
      stream: "stderr",
      message: "[paseo] Plugin failed to load: Plugin compilation timed out after 30 seconds",
    },
    {
      stream: "stderr",
      message: "[paseo] Retrying built-in plugin on a fresh compiler after compilation timeout",
    },
    { stream: "stdout", message: "[paseo] Loading plugin" },
    { stream: "stdout", message: "[paseo] Plugin ready" },
  ]);
});

test("skips remaining built-in compiles after two consecutive timeouts and records failure and skip logs", async () => {
  const { service, attemptOrder } = await createBuiltinServiceFixture(
    ["first-builtin", "second-builtin", "third-builtin"],
    async () => {
      throw new PluginCompileTimeoutError(30_000);
    },
  );

  await service.start();

  expect(attemptOrder).toEqual(["first-builtin", "first-builtin"]);
  expect(service.catalog()).toEqual([]);
  expect(
    service.getLogs("first-builtin").map(({ stream, message }) => ({ stream, message })),
  ).toEqual([
    { stream: "stdout", message: "[paseo] Loading plugin" },
    {
      stream: "stderr",
      message: "[paseo] Plugin failed to load: Plugin compilation timed out after 30 seconds",
    },
    {
      stream: "stderr",
      message: "[paseo] Retrying built-in plugin on a fresh compiler after compilation timeout",
    },
    { stream: "stdout", message: "[paseo] Loading plugin" },
    {
      stream: "stderr",
      message: "[paseo] Plugin failed to load: Plugin compilation timed out after 30 seconds",
    },
  ]);
  for (const skippedId of ["second-builtin", "third-builtin"]) {
    expect(service.getLogs(skippedId).map(({ stream, message }) => ({ stream, message }))).toEqual([
      {
        stream: "stderr",
        message: "[paseo] Plugin skipped: Skipped after 2 consecutive plugin compilation timeouts",
      },
    ]);
  }
});

test("does not retry non-timeout built-in failures and resets consecutive timeout tracking", async () => {
  const { service, attemptOrder } = await createBuiltinServiceFixture(
    ["timeout-then-syntax", "non-timeout", "healthy"],
    async (plugin, attempt) => {
      if (plugin.id === "timeout-then-syntax") {
        if (attempt === 1) throw new PluginCompileTimeoutError(30_000);
        throw new Error("bad syntax");
      }
      if (plugin.id === "non-timeout") {
        throw new Error("runtime boom");
      }
    },
  );

  await service.start();

  expect(attemptOrder).toEqual([
    "timeout-then-syntax",
    "timeout-then-syntax",
    "non-timeout",
    "healthy",
  ]);
  expect(service.catalog().map(({ id }) => id)).toEqual(["healthy"]);
  expect(service.getLogs("non-timeout").map(({ message }) => message)).toEqual([
    "[paseo] Loading plugin",
    "[paseo] Plugin failed to load: runtime boom",
  ]);
});
