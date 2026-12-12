import { execFileSync, fork } from "node:child_process";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pino from "pino";
import { afterEach, expect, test } from "vitest";
import type { PluginLogEntry } from "@getpaseo/protocol/messages";
import { DaemonConfigStore } from "../../daemon-config-store.js";
import { PluginCompileTimeoutError, PluginCompiler, compilePlugin } from "../compiler.js";
import { PluginService } from "../index.js";
import { readPluginManifest } from "../manifest.js";
import { PluginRuntime } from "../runtime.js";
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
    startBuiltinPlugin: async (plugin, breaker) => {
      const attempt = (attemptsByPlugin.get(plugin.id) ?? 0) + 1;
      attemptsByPlugin.set(plugin.id, attempt);
      attemptOrder.push(plugin.id);
      append(plugin.id, "stdout", "[paseo] Loading plugin");
      try {
        const compile = () => onStart(plugin, attempt);
        await (breaker ? breaker.guard(compile) : compile());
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
      message: "[paseo] Retrying plugin on a fresh compiler after compilation timeout",
    },
    { stream: "stdout", message: "[paseo] Loading plugin" },
    { stream: "stdout", message: "[paseo] Plugin ready" },
  ]);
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

const TIMED_OUT = "[paseo] Plugin failed to load: Plugin compilation timed out after 2 seconds";
const SKIPPED = "[paseo] Plugin skipped after 2 consecutive plugin compilation timeouts";
const RETRYING = "[paseo] Retrying plugin on a fresh compiler after compilation timeout";
const LOADING = "[paseo] Loading plugin";
const READY = "[paseo] Plugin ready";

/** Real service, runtime and compiler queue; only the compiler worker processes are scripted. */
async function createStartupFixture(input: {
  builtins?: readonly string[];
  plugins: readonly string[];
  required?: readonly string[];
  stalledWorkers: number;
}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-plugin-startup-stall-"));
  roots.push(root);
  const stalled = path.join(root, "stalled-compiler.cjs");
  const responsive = path.join(root, "responsive-compiler.cjs");
  await writeFile(stalled, `process.on("message", () => {}); setInterval(() => {}, 60_000);`);
  await writeFile(
    responsive,
    `process.on("message", (task) => process.send({
      kind: "result",
      value: { manifest: {}, clientBundle: task.directory, serverBundle: null },
    }));`,
  );
  let spawned = 0;
  const compiler = new PluginCompiler({
    compileTimeoutMs: 2_000,
    forkWorker: (_modulePath, _args, options) => {
      spawned += 1;
      return fork(spawned <= input.stalledWorkers ? stalled : responsive, [], {
        ...options,
        execArgv: [],
      });
    },
  });

  const plugins = Object.fromEntries(
    await Promise.all(
      input.plugins.map(async (id) => [
        id,
        {
          source: "directory" as const,
          path: await fixture(root, id),
          enabled: true,
          required: input.required?.includes(id) ?? false,
        },
      ]),
    ),
  );
  const store = new DaemonConfigStore(root, {
    mcp: { injectIntoAgents: true },
    browserTools: { enabled: false },
    providers: {},
    metadataGeneration: { providers: [] },
    autoArchiveAfterMerge: false,
    enableTerminalAgentHooks: false,
    appendSystemPrompt: "",
    pluginsEnabled: true,
    plugins,
  });
  const logger = pino({ level: "silent" });
  const service = new PluginService(logger, store, "0.9.2", {
    runtime: new PluginRuntime(logger, "0.9.2", {
      compileDirectory: (directory, version, builtinId, breaker) =>
        compiler.run({ kind: "directory", directory, version, builtinId }, undefined, breaker),
    }),
    builtinPlugins: new BuiltinPluginLoader(root, input.builtins ?? []),
  });

  return {
    service,
    spawnedWorkers: () => spawned,
    messages: (pluginId: string) => service.getLogs(pluginId).map(({ message }) => message),
    statuses: async () =>
      Object.fromEntries((await service.listPlugins()).map(({ id, status }) => [id, status])),
  };
}

test("a stalled compiler skips the remaining user plugins instead of timing out each one", async () => {
  const startup = await createStartupFixture({
    plugins: ["alpha", "beta", "gamma", "delta"],
    stalledWorkers: 2,
  });

  await startup.service.start();

  expect(startup.spawnedWorkers()).toBe(2);
  expect(await startup.statuses()).toEqual({
    alpha: "failed",
    beta: "failed",
    delta: "failed",
    gamma: "failed",
  });
  expect(startup.messages("alpha")).toEqual([LOADING, TIMED_OUT, RETRYING, LOADING, SKIPPED]);
  expect(startup.messages("beta")).toEqual([LOADING, TIMED_OUT]);
  expect(startup.messages("gamma")).toEqual([LOADING, SKIPPED]);
  expect(startup.messages("delta")).toEqual([LOADING, SKIPPED]);

  // The skip lasts for startup only: a reload reaches the compiler again.
  await startup.service.reloadPlugin("gamma");
  expect((await startup.statuses()).gamma).toBe("running");
  await startup.service.stopAllPlugins();
}, 30_000);

test("built-ins that stall the compiler leave later built-ins and user plugins uncompiled", async () => {
  const startup = await createStartupFixture({
    builtins: ["first-builtin", "second-builtin"],
    plugins: ["alpha", "beta"],
    stalledWorkers: 2,
  });

  await startup.service.start();

  expect(startup.spawnedWorkers()).toBe(2);
  expect(startup.service.catalog()).toEqual([]);
  expect(startup.messages("first-builtin")).toEqual([
    LOADING,
    TIMED_OUT,
    RETRYING,
    LOADING,
    TIMED_OUT,
  ]);
  for (const skipped of ["second-builtin", "alpha", "beta"]) {
    expect(startup.messages(skipped)).toEqual([LOADING, SKIPPED]);
  }
  expect((await startup.service.listPlugins()).map(({ error }) => error)).toEqual([
    "Plugin skipped after 2 consecutive plugin compilation timeouts",
    "Plugin skipped after 2 consecutive plugin compilation timeouts",
  ]);
}, 30_000);

test("a required plugin still compiles after the stalled compiler skipped other plugins", async () => {
  const startup = await createStartupFixture({
    plugins: ["alpha", "beta", "gamma", "delta"],
    required: ["delta"],
    stalledWorkers: 2,
  });

  await startup.service.start();

  expect(startup.spawnedWorkers()).toBe(3);
  expect(startup.messages("gamma")).toEqual([LOADING, SKIPPED]);
  expect(startup.messages("delta")).toEqual([LOADING, READY]);
  // The required plugin's successful compile shows the compiler recovered, so the queued retry runs.
  expect(startup.messages("alpha")).toEqual([LOADING, TIMED_OUT, RETRYING, LOADING, READY]);
  expect(await startup.statuses()).toEqual({
    alpha: "running",
    beta: "failed",
    delta: "running",
    gamma: "failed",
  });
  await startup.service.stopAllPlugins();
}, 30_000);

test("a required plugin whose compile keeps timing out stops startup with the timeout", async () => {
  const startup = await createStartupFixture({
    plugins: ["alpha", "beta", "gamma"],
    required: ["gamma"],
    stalledWorkers: 10,
  });

  await expect(startup.service.start()).rejects.toThrow(
    'Required plugin failed to start: gamma (Plugin compilation timed out after 2 seconds). Fix the plugin, or clear the required flag with "paseo plugin unrequire gamma --offline" or in config.json.',
  );

  expect(startup.spawnedWorkers()).toBe(4);
  expect(startup.messages("gamma")).toEqual([LOADING, TIMED_OUT, RETRYING, LOADING, TIMED_OUT]);
  expect(startup.messages("alpha")).toEqual([LOADING, TIMED_OUT, RETRYING, LOADING, SKIPPED]);
}, 30_000);

test("a one-off stall on a user plugin retries it and loads every user plugin", async () => {
  const startup = await createStartupFixture({
    plugins: ["alpha", "beta"],
    stalledWorkers: 1,
  });

  await startup.service.start();

  expect(await startup.statuses()).toEqual({ alpha: "running", beta: "running" });
  expect(startup.messages("alpha")).toEqual([LOADING, TIMED_OUT, RETRYING, LOADING, READY]);
  expect(startup.messages("beta")).toEqual([LOADING, READY]);
  await startup.service.stopAllPlugins();
}, 30_000);
