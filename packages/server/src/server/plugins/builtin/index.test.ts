import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pino from "pino";
import { afterEach, expect, onTestFinished, test } from "vitest";
import { compileDirectoryPlugin, compilePlugin } from "../compiler.js";
import { readPluginManifest } from "../manifest.js";
import { PluginRuntime } from "../runtime.js";
import { createTestSessionHost } from "../test-fixtures/test-session-host.js";
import { DaemonClient } from "../../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../../test-utils/paseo-daemon.js";
import { onDiskDirectory } from "../../../runtime-assets/index.js";
import { BuiltinPluginLoader, builtinPlugins, prebuildBuiltinPlugin } from "./index.js";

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

const CONTRIBUTING_SERVER_SOURCE = `
import { z } from "zod";
export default function contribute(server) {
  server.registerProvider({
    id: "fixture-provider",
    label: "Fixture Provider",
    icon: "icon.svg",
    async connect() { throw new Error("unused"); },
  });
  server.registerUsageSource({
    id: "fixture-usage",
    label: "Fixture Usage",
    icon: "icon.svg",
    input: z.object({}),
    async discover() { return []; },
    async fetch() { throw new Error("unused"); },
  });
  server.registerTunnelProvider({
    id: "fixture-tunnel",
    label: "Fixture Tunnel",
    async status() { return { status: "available" }; },
    async open() {},
  });
  return () => {};
}`;

async function prebuiltFixture(client = false): Promise<{ id: string; directory: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-builtin-prebuilt-"));
  roots.push(root);
  return { id: "prebuilt", directory: await fixture(root, "prebuilt", client) };
}

async function contributingFixture(): Promise<{ id: string; directory: string }> {
  const plugin = await prebuiltFixture(true);
  const { directory } = plugin;
  await writeFile(path.join(directory, "index.server.ts"), CONTRIBUTING_SERVER_SOURCE);
  await writeFile(
    path.join(directory, "icon.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/></svg>',
  );
  return plugin;
}

/** A runtime that counts how often a built-in is handed to the compiler. */
function countingRuntime(plugin: { directory: string }) {
  const compiled: string[] = [];
  const runtime = new PluginRuntime(pino({ level: "silent" }), "0.9.2", {
    dataDirectory: path.join(path.dirname(plugin.directory), "data"),
    compileBuiltinSource: (directory, version, builtinId) => {
      compiled.push(directory);
      return compileDirectoryPlugin(directory, version, builtinId);
    },
    sessionHost: createTestSessionHost("0.9.2"),
  });
  onTestFinished(() => runtime.stopAll());
  return { runtime, compiled };
}

async function startAndDescribe(plugin: { id: string; directory: string }) {
  const { runtime, compiled } = countingRuntime(plugin);
  await runtime.startBuiltinPlugin(plugin);
  return {
    compiled,
    contributions: {
      catalog: runtime.catalog(),
      providers: runtime.getProviderRegistrations(plugin.id),
      usageSources: runtime.getUsageSourceRegistrations(plugin.id),
      tunnelProviders: runtime.getTunnelProviderRegistrations(plugin.id),
    },
  };
}

test("a prebuilt built-in contributes what its source does without reaching the compiler", async () => {
  const plugin = await contributingFixture();
  const fromSource = await startAndDescribe(plugin);

  await prebuildBuiltinPlugin(plugin, "0.9.2");
  const prebuilt = await startAndDescribe(plugin);

  expect(fromSource.compiled).toEqual([plugin.directory]);
  expect(prebuilt.compiled).toEqual([]);
  expect(prebuilt.contributions).toEqual(fromSource.contributions);
  expect(prebuilt.contributions.catalog[0]?.clientBundle).toContain("builtin-client-marker");
  expect(prebuilt.contributions.providers.map(({ id }) => id)).toEqual(["fixture-provider"]);
  expect(prebuilt.contributions.usageSources.map(({ id }) => id)).toEqual(["fixture-usage"]);
  expect(prebuilt.contributions.tunnelProviders.map(({ id }) => id)).toEqual(["fixture-tunnel"]);
});

test.each([
  { name: "truncated", contents: '{"serverBundle":', error: /Invalid prebuilt plugin bundle/ },
  { name: "misshapen", contents: "{}", error: /Invalid prebuilt plugin bundle/ },
  {
    name: "unrunnable",
    contents: JSON.stringify({ serverBundle: "(function(", clientBundle: null }),
    error: SyntaxError,
  },
])("a $name prebuilt bundle fails instead of compiling the source", async (prebuilt) => {
  const plugin = await prebuiltFixture();
  await writeFile(path.join(plugin.directory, "paseo-plugin.bundles.json"), prebuilt.contents);
  const { runtime, compiled } = countingRuntime(plugin);

  await expect(runtime.startBuiltinPlugin(plugin)).rejects.toThrow(prebuilt.error);
  expect(compiled).toEqual([]);
  expect(runtime.catalog()).toEqual([]);
});

test.each([
  {
    name: "an unsatisfied requirement",
    manifest: { id: "prebuilt", requirements: { paseo: ">=99.0.0" } },
    error: /99\.0\.0/,
  },
  {
    name: "another plugin's ID",
    manifest: { id: "other", requirements: { paseo: ">=0.9.2" } },
    error: /Built-in plugin prebuilt has manifest ID other/,
  },
])("a prebuilt built-in with $name is rejected like a compiled one", async (invalid) => {
  const plugin = await prebuiltFixture();
  await prebuildBuiltinPlugin(plugin, "0.9.2");
  await writeFile(
    path.join(plugin.directory, "paseo-plugin.json"),
    JSON.stringify(invalid.manifest),
  );
  const { runtime, compiled } = countingRuntime(plugin);

  await expect(runtime.startBuiltinPlugin(plugin)).rejects.toThrow(invalid.error);
  expect(compiled).toEqual([]);
});

test("a built-in without a server entry fails the build as it fails to start", async () => {
  const plugin = await prebuiltFixture(true);
  await rm(path.join(plugin.directory, "index.server.ts"));
  const { runtime } = countingRuntime(plugin);
  const needsServerEntry = /Built-in plugin prebuilt needs a server entry/;

  await expect(prebuildBuiltinPlugin(plugin, "0.9.2")).rejects.toThrow(needsServerEntry);
  await expect(runtime.startBuiltinPlugin(plugin)).rejects.toThrow(needsServerEntry);
});

test("starts every built-in at once and hands out publish turns in list order", async () => {
  const ids = ["first", "second", "third"];
  const gates = new Map(ids.map((id) => [id, Promise.withResolvers<void>()]));
  const begun: string[] = [];
  const published: string[] = [];
  const loading = new BuiltinPluginLoader("/builtin", ids).load(async ({ id }, publishTurn) => {
    begun.push(id);
    await gates.get(id)!.promise;
    await publishTurn;
    published.push(id);
  });

  expect(begun).toEqual(ids);
  gates.get("third")!.resolve();
  gates.get("second")!.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  expect(published).toEqual([]);
  gates.get("first")!.resolve();
  await loading;
  expect(published).toEqual(ids);
});

test("listed built-ins resolve to matching manifests and compile", async () => {
  const root = onDiskDirectory("builtin-plugins");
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
