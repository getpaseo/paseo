import { measureMainThreadWork } from "../../test-utils/main-thread-work.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pino from "pino";
import { createPaseoDaemon } from "../bootstrap.js";
import { BuiltinPluginLoader } from "./builtin/index.js";
import { loadConfig } from "../config.js";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { EventEmitter, once } from "node:events";
import { resolveDaemonVersion } from "../daemon-version.js";
import { getHostName } from "../host-name.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { z } from "zod";
import {
  createPaseoApi,
  createPaseoClient,
  type PaseoProviderSubagentEvent,
} from "@getpaseo/client";
import type { AgentStreamEvent } from "../agent/agent-sdk-types.js";
import type { CurrentPullRequestStatus, ForgeService } from "../../services/forge-service.js";
import { defaultForgeRegistry } from "../../services/forge-registry.js";
import { createGitFixture } from "../../test-utils/git-fixture.js";
import { addGitRemote, checkoutNewBranch } from "../../test-utils/seed-git-repo.js";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTestAgentClient, createTestAgentClients } from "../test-utils/fake-agent-client.js";

test.each(["React Native", "native"])(
  "provider readiness works with %s AbortController",
  async (runtime) => {
    const require = createRequire(import.meta.url);
    const reactNativeRequire = createRequire(require.resolve("react-native/package.json"));
    const { AbortController: ReactNativeAbortController } = reactNativeRequire(
      "abort-controller/dist/abort-controller",
    );
    const bundle = await build({
      entryPoints: [fileURLToPath(new URL("../../../../client/src/index.ts", import.meta.url))],
      bundle: true,
      write: false,
      format: "iife",
      globalName: "paseoSdk",
      platform: "browser",
    });
    // A separate runtime starts with React Native's real abort implementation.
    // Node's globals and the daemon's runtime remain unchanged.
    const sdk: typeof import("@getpaseo/client") = runInNewContext(
      `${bundle.outputFiles[0]!.text}\npaseoSdk`,
      {
        AbortController: runtime === "React Native" ? ReactNativeAbortController : AbortController,
        setTimeout,
        clearTimeout,
        queueMicrotask,
        TextEncoder,
        TextDecoder,
      },
    );
    const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    const api = sdk.createPaseoApi(client);
    try {
      await client.connect();
      const snapshot = await api.providers.waitForReady({ cwd: daemon.workDir });
      expect(snapshot.entries.length).toBeGreaterThan(0);
      expect(snapshot.entries.every((entry) => entry.status !== "loading")).toBe(true);
      const waiting = api.providers.waitForReady({ cwd: daemon.workDir });
      const canceled = expect(waiting).rejects.toThrow(/disposed|released/);
      await api.dispose();
      await canceled;
      const { diagnostic } = await client.collectDiagnostics();
      expect(diagnostic).toContain("Source registrations: 0");
      expect(diagnostic).toContain("Producer listeners: 0");
      expect(() => api.providers.waitForReady()).toThrow("disposed");
    } finally {
      await api.dispose();
      await client.close();
      await daemon.close();
    }
  },
);

test("plugin handlers create workspaces and agents through their Paseo API", async () => {
  const pluginDirectory = await createTempDir("paseo-api-plugin-");
  const workspaceDirectory = await createTempDir("paseo-api-workspace-");
  await writeFile(
    path.join(pluginDirectory, "paseo-plugin.json"),
    JSON.stringify({
      id: "paseo-api",
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(
    path.join(pluginDirectory, "index.server.ts"),
    `import { defineRpc } from "@getpaseo/plugin";
import { type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const create = defineRpc({
  name: "create",
  input: z.object({ path: z.string().optional() }),
  output: z.object({ workspaceId: z.string(), agentId: z.string() }),
});

const list = defineRpc({
  name: "list",
  input: z.object({}),
  output: z.object({ agentIds: z.array(z.string()) }),
});

const append = defineRpc({
  name: "append",
  input: z.object({ agentId: z.string(), status: z.string() }),
  output: z.object({ seq: z.number(), epoch: z.string() }),
});

const patchWorkspaceMetadata = defineRpc({
  name: "patch-workspace-metadata",
  input: z.object({ workspaceId: z.string() }),
  output: z.object({
    before: z.record(z.string(), z.unknown()).nullable(),
    after: z.record(z.string(), z.unknown()).nullable(),
  }),
});

export default function contribute(server: PluginServerContext) {
  server.handle(
    defineRpc({ name: "refresh", input: z.string(), output: z.string().nullable() }),
    async (agentId, { paseo }) => (await paseo.agents.ref(agentId).refresh())?.agent.id ?? null,
  );
  server.handle(create, async ({ path }, { paseo }) => {
    const workspace = await paseo.workspaces.create({
      source: path ? { kind: "directory", path } : { kind: "managed_directory" },
      idempotencyKey: path ? undefined : "plugin-create",
      title: "Plugin workspace",
      metadata: {
        issues: ["https://github.com/getpaseo/paseo/issues/1"],
        draft: true,
      },
    });
    const agent = await workspace.agents.create({
      config: { provider: "pi/test" },
      prompt: "Created by a plugin handler",
    });
    return { workspaceId: workspace.id, agentId: agent.id };
  });
  server.handle(list, async (_input, { paseo }) => {
    const result = await paseo.agents.list({ page: { limit: 100 } });
    return { agentIds: result.entries.map((entry) => entry.agent.id) };
  });
  server.handle(append, ({ agentId, status }, { paseo }) =>
    paseo.agents.ref(agentId).timeline.append({
      type: "plugin",
      id: "review-1",
      kind: "review",
      version: 1,
      data: { status },
    }),
  );
  server.handle(patchWorkspaceMetadata, async ({ workspaceId }, { paseo }) => {
    const handle = paseo.workspaces.ref(workspaceId);
    await handle.refresh();
    const before = handle.metadata;
    await handle.setMetadata({
      issues: [
        "https://github.com/getpaseo/paseo/issues/1",
        "https://github.com/getpaseo/paseo/issues/2",
      ],
      body: "Updated via plugin handle",
      draft: null,
    });
    return { before, after: handle.metadata };
  });
  return () => undefined;
}`,
  );

  const daemon = await createTestPaseoDaemon({
    agentClients: { ...createTestAgentClients(), pi: createTestAgentClient("pi") },
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.4.0",
    capabilities: { projectless_workspaces: true },
  });

  try {
    await client.connect();
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await expect(client.installDirectoryPlugin(pluginDirectory)).resolves.toMatchObject({
      id: "paseo-api",
      status: "running",
    });

    const created = await client.invokePluginRpc("paseo-api", "create", {
      path: workspaceDirectory,
    });

    expect(created).toEqual({
      workspaceId: expect.stringMatching(/^wks_/),
      agentId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    if (typeof created !== "object" || created === null) {
      throw new Error("Plugin returned an invalid creation result");
    }
    const { workspace } = await client.createWorkspace({
      source: { kind: "managed_directory" },
    });
    const existing = await client.createAgent({
      workspaceId: workspace!.id,
      cwd: workspace!.workspaceDirectory,
      provider: "pi",
    });
    await expect(client.invokePluginRpc("paseo-api", "refresh", existing.id)).resolves.toBe(
      existing.id,
    );
    const managed = z
      .object({ workspaceId: z.string(), agentId: z.string() })
      .parse(await client.invokePluginRpc("paseo-api", "create", {}));
    expect((await client.fetchWorkspaces()).entries).toContainEqual(
      expect.objectContaining({ id: managed.workspaceId, projectId: null }),
    );
    const listed = await client.invokePluginRpc("paseo-api", "list", {});
    expect(listed).toEqual({
      agentIds: expect.arrayContaining([Reflect.get(created, "agentId"), managed.agentId]),
    });
    const agentId = Reflect.get(created, "agentId");
    await expect(
      client.invokePluginRpc("paseo-api", "append", { agentId, status: "running" }),
    ).resolves.toEqual({ seq: expect.any(Number), epoch: expect.any(String) });
    await client.invokePluginRpc("paseo-api", "append", { agentId, status: "complete" });
    const timeline = await client.fetchAgentTimeline(agentId, { projection: "projected" });
    expect(timeline.entries.filter((entry) => entry.item.type === "plugin")).toEqual([
      expect.objectContaining({
        item: expect.objectContaining({
          type: "plugin",
          id: "review-1",
          pluginId: "paseo-api",
          data: { status: "complete" },
        }),
      }),
    ]);
    const workspaceId = Reflect.get(created, "workspaceId");
    await expect(
      client.invokePluginRpc("paseo-api", "patch-workspace-metadata", { workspaceId }),
    ).resolves.toEqual({
      before: {
        issues: ["https://github.com/getpaseo/paseo/issues/1"],
        draft: true,
      },
      after: {
        issues: [
          "https://github.com/getpaseo/paseo/issues/1",
          "https://github.com/getpaseo/paseo/issues/2",
        ],
        body: "Updated via plugin handle",
      },
    });
    await client.removePlugin("paseo-api");
    const workspaces = await client.fetchWorkspaces();
    const agents = await client.fetchAgents();
    expect(workspaces.entries).toContainEqual(
      expect.objectContaining({
        id: workspaceId,
        metadata: {
          issues: [
            "https://github.com/getpaseo/paseo/issues/1",
            "https://github.com/getpaseo/paseo/issues/2",
          ],
          body: "Updated via plugin handle",
        },
      }),
    );
    expect(agents.entries.map((entry) => entry.agent.id)).toContain(
      Reflect.get(created, "agentId"),
    );
  } finally {
    await client.close().catch(() => undefined);
    await daemon.close();
  }
}, 60_000);

/** Installs a server-only plugin on a fresh daemon. `close` shuts down the client and daemon. */
async function installServerPlugin({ id, source }: { id: string; source: string }) {
  const pluginDirectory = await createTempDir(`${id}-plugin-`);
  await writeFile(
    path.join(pluginDirectory, "paseo-plugin.json"),
    JSON.stringify({
      id,
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(path.join(pluginDirectory, "index.server.ts"), source);

  const daemon = await createTestPaseoDaemon({ mcpEnabled: false });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.4.0",
  });
  const close = async () => {
    await client.close();
    await daemon.close();
  };
  try {
    await client.connect();
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await expect(client.installDirectoryPlugin(pluginDirectory)).resolves.toMatchObject({
      status: "running",
    });
  } catch (error) {
    await close();
    throw error;
  }
  return { pluginDirectory, daemon, client, close };
}

test("a server plugin reads its host and keeps its data directory across its lifecycle", async () => {
  const source = `import { appendFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const remember = defineRpc({ name: "remember", input: z.object({ note: z.string() }), output: z.object({}) });
const inspect = defineRpc({ name: "inspect", input: z.object({}), output: z.json() });

export default async function contribute(server) {
  const read = (name) => readFile(path.join(server.dataDir, name), "utf8").catch(() => "");
  // Fails the load unless the directory exists before contribute runs.
  await appendFile(path.join(server.dataDir, "starts.txt"), "start\\n");
  const startedWith = await read("note.txt");
  server.handle(remember, async ({ note }) => {
    await writeFile(path.join(server.dataDir, "note.txt"), note);
    return {};
  });
  server.handle(inspect, async (_input, { paseo }) => ({
    host: server.host,
    self: (await paseo.hosts.list()).self,
    dataDir: server.dataDir,
    startedWith,
    starts: (await read("starts.txt")).split("\\n").filter(Boolean).length,
    stops: (await read("stops.txt")).split("\\n").filter(Boolean).length,
  }));
  return () => appendFile(path.join(server.dataDir, "stops.txt"), "stop\\n");
}`;

  const { pluginDirectory, daemon, client, close } = await installServerPlugin({
    id: "data-dir",
    source,
  });
  const inspect = () => client.invokePluginRpc("data-dir", "inspect", {});

  try {
    const host = {
      id: client.getLastServerInfoMessage()?.serverId,
      label: getHostName(),
    };
    const dataDir = path.join(daemon.paseoHome, "plugin-data", "data-dir");
    await expect(inspect()).resolves.toEqual({
      host,
      self: { serverId: host.id, label: host.label },
      dataDir,
      startedWith: "",
      starts: 1,
      stops: 0,
    });
    await client.invokePluginRpc("data-dir", "remember", { note: "kept" });

    await client.reloadPlugin("data-dir");
    await expect(inspect()).resolves.toMatchObject({ startedWith: "kept", starts: 2, stops: 1 });

    await client.disablePlugin("data-dir");
    await client.enablePlugin("data-dir");
    await expect(inspect()).resolves.toMatchObject({ startedWith: "kept", starts: 3, stops: 2 });

    await client.removePlugin("data-dir");
    await client.installDirectoryPlugin(pluginDirectory);
    await expect(inspect()).resolves.toMatchObject({ startedWith: "kept", starts: 4, stops: 3 });
  } finally {
    await close();
  }
}, 60_000);

test("a call-scoped context.paseo kept after its handler returns says so", async () => {
  const source = `import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const retain = defineRpc({ name: "retain", input: z.object({}), output: z.object({}) });
const reuse = defineRpc({ name: "reuse", input: z.object({}), output: z.record(z.string(), z.string()) });

export default function contribute(server) {
  let retained;
  let agent;
  let derived;
  server.handle(retain, async (_input, { paseo }) => {
    retained = paseo;
    agent = paseo.agents.ref("agent");
    derived = await paseo.hosts.client((await paseo.hosts.list()).self.serverId);
    return {};
  });
  server.handle(reuse, async () => {
    const calls = {
      list: () => retained.agents.list(),
      queue: () => retained.agents.ref("agent").send("hi", { activeTurnBehavior: "queue" }),
      retainedHandle: () => agent.send("hi", { activeTurnBehavior: "queue" }),
      observedList: () => retained.agents.list({ subscribe: {} }),
      events: () => retained.observeEvents(["project.update"]),
      listener: () => retained.projects.subscribe(() => {}),
      hosts: () => retained.hosts.list(),
      createWorkspace: () => retained.workspaces.create({ source: { kind: "directory", path: "/tmp" } }),
      config: () => retained.config.get(),
      providers: () => retained.providers.waitForReady(),
      accounts: () => retained.access.accounts.list(),
      createWithId: () => retained.workspaces.create({ source: { kind: "directory", path: "/tmp" }, workspaceId: "wks_chosen" }),
      derivedHosts: () => derived.hosts.list(),
      derivedConfig: () => derived.config.get(),
    };
    const failures = {};
    for (const [name, call] of Object.entries(calls)) {
      try {
        await call();
        failures[name] = "resolved";
      } catch (error) {
        failures[name] = error.message;
      }
    }
    // The plugin's own client outlives every call.
    await server.paseo.agents.list();
    return failures;
  });
  return () => {};
}`;

  const { client, close } = await installServerPlugin({ id: "retained-paseo", source });

  try {
    await client.invokePluginRpc("retained-paseo", "retain", {});

    const disposed =
      "Caller-scoped context.paseo cannot be used after its handler returned; use the current handler's context.paseo or server.paseo.";
    const failures = await client.invokePluginRpc("retained-paseo", "reuse", {});
    expect(failures).toEqual({
      list: disposed,
      queue: disposed,
      retainedHandle: disposed,
      observedList: disposed,
      events: disposed,
      listener: disposed,
      hosts: disposed,
      createWorkspace: disposed,
      config: disposed,
      providers: disposed,
      accounts: disposed,
      createWithId: disposed,
      derivedHosts: disposed,
      derivedConfig: disposed,
    });
  } finally {
    await close();
  }
}, 60_000);

test("password-protected config reload preserves startup auth and session construction does not read config", async () => {
  const home = await createTempDir("paseo-protected-config-reload-");
  const password = "synthetic-audit-password";
  const config = loadConfig(home, { env: { PASEO_PASSWORD: password, PASEO_RELAY_ENABLED: "0" } });
  const daemon = await createPaseoDaemon(
    {
      ...config,
      listen: "127.0.0.1:0",
      mcpEnabled: false,
      agentClients: createTestAgentClients(),
    },
    pino({ level: "silent" }),
    {
      builtinPlugins: new BuiltinPluginLoader(undefined, []),
      lazyTerminalWorker: true,
    },
  );
  await daemon.start();
  const target = daemon.getListenTarget();
  if (target?.type !== "tcp") throw new Error("Expected TCP daemon");
  const connect = () =>
    new DaemonClient({ url: `ws://127.0.0.1:${target.port}/ws`, password, appVersion: "0.4.0" });
  const client = connect();
  const replacement = connect();
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    const configPath = path.join(home, "config.json");
    await writeFile(configPath, JSON.stringify({ daemon: { browserTools: { enabled: true } } }));
    const { result: reloaded, blockingMs } = await measureMainThreadWork(
      "daemon config reload main-thread work",
      () => client.reloadDaemonConfig(),
    );
    expect(reloaded.appliedPaths).toContain("daemon.browserTools.enabled");
    expect(blockingMs).toBeLessThan(50);
    expect((await client.getDaemonConfig()).config.browserTools.enabled).toBe(true);
    // A new physical session uses ready daemon state; corrupt config is reported only by an explicit read.
    await writeFile(configPath, "invalid JSON");
    await replacement.connect();
    await replacement.fetchAgents({ subscribe: {} });
    await expect(replacement.reloadDaemonConfig()).rejects.toThrow("Invalid JSON");
  } finally {
    await Promise.all([client.close(), replacement.close()]);
    await daemon.stop();
  }
}, 60_000);

test("daemon config reload enables and disables configured plugins without restarting", async () => {
  const pluginDirectory = await createTempDir("paseo-reload-plugin-");
  const paseoHomeRoot = await createTempDir("paseo-reload-home-");
  const paseoHome = path.join(paseoHomeRoot, ".paseo");
  await writeFile(
    path.join(pluginDirectory, "paseo-plugin.json"),
    JSON.stringify({
      id: "reloadable-plugin",
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(
    path.join(pluginDirectory, "index.server.ts"),
    `export default function contribute(server: unknown) {
  void server;
  return () => undefined;
    }`,
  );

  const plugins = {
    "reloadable-plugin": { source: "directory" as const, path: pluginDirectory, enabled: true },
  };
  await mkdir(paseoHome, { recursive: true });
  await writeFile(
    path.join(paseoHome, "config.json"),
    `${JSON.stringify({ version: 1, pluginsEnabled: false, plugins }, null, 2)}\n`,
  );
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot,
    cleanup: false,
    pluginsEnabled: false,
    plugins,
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.4.0",
  });
  const configPath = path.join(daemon.paseoHome, "config.json");
  const catalogChanges = new EventEmitter();

  async function setPluginsEnabled(enabled: boolean): Promise<void> {
    const config = JSON.parse(await readFile(configPath, "utf8"));
    await writeFile(
      configPath,
      `${JSON.stringify({ ...config, pluginsEnabled: enabled }, null, 2)}\n`,
    );
  }

  try {
    await client.connect();
    const catalog = client.observeEvents(["status.plugin_catalog_changed"]);
    catalog.subscribe({
      snapshot: () => undefined,
      update: (message) => {
        if (
          message.type === "status" &&
          message.payload.status === "plugin_catalog_changed" &&
          message.payload.pluginId === "reloadable-plugin"
        ) {
          catalogChanges.emit("changed");
        }
      },
    });
    await catalog.ready;
    await expect(client.listPlugins()).resolves.toEqual([
      expect.objectContaining({ id: "reloadable-plugin", status: "disabled" }),
    ]);

    const enabled = once(catalogChanges, "changed");
    await setPluginsEnabled(true);
    await expect(client.reloadDaemonConfig()).resolves.toMatchObject({
      requestId: expect.any(String),
      appliedPaths: expect.arrayContaining(["pluginsEnabled"]),
      restartRequiredPaths: [],
      overrideControlledPaths: [],
    });
    await enabled;
    expect((await client.listPlugins()).find(({ id }) => id === "reloadable-plugin")).toMatchObject(
      { enabled: true, status: "running" },
    );

    const disabled = once(catalogChanges, "changed");

    await setPluginsEnabled(false);
    await expect(client.reloadDaemonConfig()).resolves.toEqual({
      requestId: expect.any(String),
      appliedPaths: ["pluginsEnabled"],
      restartRequiredPaths: [],
      overrideControlledPaths: [],
    });
    await disabled;
    expect((await client.listPlugins()).find(({ id }) => id === "reloadable-plugin")).toMatchObject(
      { enabled: true, status: "disabled" },
    );
    await catalog.release();
  } finally {
    await client.close().catch(() => undefined);
    await daemon.close();
  }
}, 60_000);

const ReconnectingPluginStateSchema = z.object({
  snapshots: z.array(z.string()),
  names: z.array(z.string()),
});

async function readReconnectingPluginState(client: DaemonClient) {
  return ReconnectingPluginStateSchema.parse(
    await client.invokePluginRpc("reconnecting", "state", {}),
  );
}

test("plugin host APIs and observations recover after repeated daemon-side socket closes", async () => {
  const pluginDirectory = await createTempDir("paseo-reconnecting-plugin-");
  const workspaceDirectory = await createTempDir("paseo-reconnecting-workspace-");
  await writeFile(
    path.join(pluginDirectory, "paseo-plugin.json"),
    JSON.stringify({ id: "reconnecting", requirements: { paseo: ">=0.8.0" } }),
  );
  await writeFile(
    path.join(pluginDirectory, "index.server.ts"),
    `
import { defineRpc } from "@getpaseo/plugin";
import { type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

export default function contribute(server: PluginServerContext) {
  const snapshots: string[] = [];
  const names: string[] = [];
  const snapshotWaiters = new Map<number, (id: string) => void>();
  const nameWaiters = new Map<string, (name: string) => void>();
  let reconnected = Promise.resolve();
  let release: (() => Promise<void>) | undefined;
  server.handle(defineRpc({ name: "observe", input: z.object({}), output: z.string() }), async () => {
    const { subscription } = await server.paseo.workspaces.list({ subscribe: {} });
    subscription.subscribe({
      snapshot: (snapshot) => {
        const id = snapshot.subscriptionId!;
        snapshots.push(id);
        snapshotWaiters.get(snapshots.length)?.(id);
        snapshotWaiters.delete(snapshots.length);
      },
      update: (message) => {
        if (message.type === "workspace_update" && message.payload.kind === "upsert") {
          const name = message.payload.workspace.name;
          names.push(name);
          nameWaiters.get(name)?.(name);
          nameWaiters.delete(name);
        }
      },
    });
    release = () => subscription.release();
    return subscription.subscriptionId!;
  });
  server.handle(defineRpc({ name: "wait-snapshot", input: z.object({ count: z.number().int().positive() }), output: z.string() }), ({ count }) => {
    const id = snapshots[count - 1];
    return id ?? new Promise<string>((resolve) => snapshotWaiters.set(count, resolve));
  });
  server.handle(defineRpc({ name: "wait-name", input: z.object({ name: z.string() }), output: z.string() }), ({ name }) => {
    return names.includes(name) ? name : new Promise<string>((resolve) => nameWaiters.set(name, resolve));
  });
  server.handle(defineRpc({ name: "state", input: z.object({}), output: z.object({ snapshots: z.array(z.string()), names: z.array(z.string()) }) }), () => ({ snapshots, names }));
  server.handle(defineRpc({ name: "probe", input: z.object({}), output: z.object({ pid: z.number(), projectIds: z.array(z.string()) }) }), async () => {
    await reconnected;
    return { pid: process.pid, projectIds: (await server.paseo.projects.list()).projects.map((project) => project.projectId) };
  });
  server.handle(defineRpc({ name: "release", input: z.object({}), output: z.null() }), async () => {
    await release?.();
    return null;
  });
  server.handle(defineRpc({ name: "disconnect", input: z.object({}), output: z.null() }), () => new Promise((resolve) => {
    // Inject a protocol violation through real IPC. The real daemon closes the
    // active socket, and the worker's normal transport must observe that close.
    function closed(message: { type: string; callScopeId?: string }) {
      if (message.type !== "paseo_close" || message.callScopeId !== undefined) return;
      process.off("message", closed);
      resolve(null);
    }
    process.on("message", closed);
    reconnected = new Promise<void>((connected) => {
      function ready(message: { type: string; data?: unknown; callScopeId?: string }) {
        if (message.type !== "paseo_frame" || message.callScopeId !== undefined || typeof message.data !== "string") return;
        const frame = JSON.parse(message.data);
        if (frame.type !== "session" || frame.message.type !== "status" || frame.message.payload.status !== "server_info") return;
        process.off("message", ready);
        connected();
      }
      process.on("message", ready);
    });
    process.send!({ type: "paseo_frame", isBinary: false, data: JSON.stringify({
      type: "hello", clientId: "plugin:reconnecting", clientType: "cli", protocolVersion: 1,
    }) });
  }));
  return async () => { await release?.(); };
}`,
  );
  const daemon = await createTestPaseoDaemon();
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  let projectId: string | undefined;
  try {
    await client.connect();
    const opened = await client.openProject(workspaceDirectory);
    if (!opened.workspace) throw new Error(opened.error ?? "Workspace did not open");
    projectId = opened.workspace.projectId;
    const workspaceId = opened.workspace.id;
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(pluginDirectory);
    const original = await client.invokePluginRpc("reconnecting", "probe", {});
    expect(original).toEqual({ pid: expect.any(Number), projectIds: [projectId] });
    const initialId = await client.invokePluginRpc("reconnecting", "observe", {});
    const app = await client.fetchWorkspaces({ subscribe: {} });
    const appUpdates = new EventEmitter();
    app.subscription.subscribe({
      snapshot: () => undefined,
      update: (message) => {
        if (message.type === "workspace_update" && message.payload.kind === "upsert") {
          appUpdates.emit(message.payload.workspace.name);
        }
      },
    });
    await client.setWorkspaceTitle(workspaceId, "Before disconnect");
    await expect(
      client.invokePluginRpc("reconnecting", "wait-name", { name: "Before disconnect" }),
    ).resolves.toBe("Before disconnect");
    const ids = [initialId];
    for (const name of ["First recovery", "Second recovery"]) {
      await client.invokePluginRpc("reconnecting", "disconnect", {});
      const id = await client.invokePluginRpc("reconnecting", "wait-snapshot", {
        count: ids.length + 1,
      });
      ids.push(id);
      expect((await readReconnectingPluginState(client)).snapshots).toEqual(ids);
      expect(new Set(ids).size).toBe(ids.length);
      expect(app.subscription.subscriptionId).toBe(app.subscriptionId);
      const appUpdate = once(appUpdates, name);
      await client.setWorkspaceTitle(workspaceId, name);
      await expect(client.invokePluginRpc("reconnecting", "wait-name", { name })).resolves.toBe(
        name,
      );
      await appUpdate;
      expect(await client.invokePluginRpc("reconnecting", "probe", {})).toEqual(original);
    }
    await client.invokePluginRpc("reconnecting", "release", {});
    const releasedState = await client.invokePluginRpc("reconnecting", "state", {});
    await client.invokePluginRpc("reconnecting", "disconnect", {});
    expect(await client.invokePluginRpc("reconnecting", "probe", {})).toEqual(original);
    const appUpdateAfterRelease = once(appUpdates, "After release");
    await client.setWorkspaceTitle(workspaceId, "After release");
    await appUpdateAfterRelease;
    await client.invokePluginRpc("reconnecting", "probe", {});
    expect(await client.invokePluginRpc("reconnecting", "state", {})).toEqual(releasedState);
    await app.subscription.release();
    // Removal while reconnect is scheduled must stop the child, not reload it.
    await client.invokePluginRpc("reconnecting", "disconnect", {});
    await client.removePlugin("reconnecting");
    expect(await client.listPlugins()).toEqual([]);
    await expect(client.invokePluginRpc("reconnecting", "probe", {})).rejects.toThrow(
      "Plugin is not available",
    );
  } finally {
    if (projectId) await client.removeProject(projectId);
    await client.close();
    await daemon.close();
  }
}, 60_000);

test("server.paseo, ctx.paseo and the client SDK see the same provider subagent archive", async () => {
  const pluginDirectory = await createTempDir("paseo-subagents-plugin-");
  const workspaceDirectory = await createTempDir("paseo-subagents-workspace-");
  await writeFile(
    path.join(pluginDirectory, "paseo-plugin.json"),
    JSON.stringify({
      id: "subagents",
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(
    path.join(pluginDirectory, "index.server.ts"),
    `import { defineRpc } from "@getpaseo/plugin";
import { type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const input = z.object({ agentId: z.string() });
const follow = defineRpc({ name: "follow", input, output: z.null() });
const followed = defineRpc({ name: "followed", input: z.object({}), output: z.array(z.unknown()) });
const archive = defineRpc({ name: "archive", input, output: z.array(z.unknown()) });

export default function contribute(server: PluginServerContext) {
  const events: unknown[] = [];
  server.handle(follow, async ({ agentId }) => {
    const { providerSubagents } = server.paseo.agents.ref(agentId);
    await providerSubagents.subscribe((event) => events.push(event)).ready;
    return null;
  });
  server.handle(followed, () => events);
  server.handle(archive, async ({ agentId }, { paseo }) => {
    const { providerSubagents } = paseo.agents.ref(agentId);
    const seen: unknown[] = [];
    let arrived = () => {};
    const first = new Promise<void>((resolve) => { arrived = resolve; });
    await providerSubagents.subscribe((event) => {
      seen.push(event);
      arrived();
    }).ready;
    await providerSubagents.archive();
    await first;
    return seen;
  });
  return () => undefined;
}`,
  );

  // The fake provider never spawns subagents, so the test reports one through its session.
  const sessions: Array<{ emit: (event: AgentStreamEvent) => void }> = [];
  const provider = createTestAgentClient("claude", {
    onSession: (session) => sessions.push(session),
  });
  const daemon = await createTestPaseoDaemon({ agentClients: { claude: provider } });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const client = new DaemonClient({ url });
  const sdk = createPaseoClient({ url });

  try {
    await client.connect();
    await sdk.connect();
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(pluginDirectory);
    const agent = await client.createAgent({
      config: { provider: "claude", cwd: workspaceDirectory },
    });
    await client.sendMessage(agent.id, "spawn a subagent");
    await client.waitForFinish(agent.id);
    for (const session of sessions) {
      session.emit({
        type: "provider_subagent",
        provider: "claude",
        event: {
          type: "upsert",
          id: "researcher",
          status: "completed",
          timestamp: new Date().toISOString(),
        },
      });
    }
    const { providerSubagents } = sdk.agents.ref(agent.id);
    await expect
      .poll(async () => (await providerSubagents.list()).subagents.map((entry) => entry.id), {
        timeout: 10_000,
      })
      .toEqual(["researcher"]);

    const sdkEvents: PaseoProviderSubagentEvent[] = [];
    await providerSubagents.subscribe((event) => sdkEvents.push(event)).ready;
    await client.invokePluginRpc("subagents", "follow", { agentId: agent.id });
    const callerEvents = await client.invokePluginRpc("subagents", "archive", {
      agentId: agent.id,
    });

    const archived = {
      type: "upsert",
      subagent: expect.objectContaining({ id: "researcher", archivedAt: expect.any(String) }),
    };
    await expect.poll(() => sdkEvents, { timeout: 10_000 }).toEqual([archived]);
    expect(callerEvents).toEqual(sdkEvents);
    await expect
      .poll(() => client.invokePluginRpc("subagents", "followed", {}), { timeout: 10_000 })
      .toEqual(sdkEvents);
  } finally {
    await sdk.close();
    await client.close();
    await daemon.close();
  }
}, 60_000);

test("keeps reload and enable responsive while compiling a real plugin", async () => {
  const directory = await createTempDir("paseo-responsive-plugin-");
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      "tsx",
      fileURLToPath(new URL("./test-fixtures/compile-responsiveness.e2e.ts", import.meta.url)),
      directory,
    ],
    { timeout: 20_000 },
  );
  process.stderr.write(stderr);
  const results = z
    .array(z.object({ blockingMs: z.number() }))
    .length(2)
    .parse(JSON.parse(stdout));
  for (const result of results) expect(result.blockingMs).toBeLessThan(20);
});

/** Plugin source for waiting on an event without polling. */
const WITHIN_SOURCE = `/** Waits for an event that is already being recorded; a missing one is reported by name. */
async function within(arrival, name) {
  let timer;
  const missing = new Promise((_, fail) => {
    timer = setTimeout(() => fail(new Error("Never received: " + name)), 15_000);
  });
  try {
    return await Promise.race([arrival, missing]);
  } finally {
    clearTimeout(timer);
  }
}`;

test("a server plugin manages scripts, labels, attention and recovery of a workspace", async () => {
  const source = `import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const run = defineRpc({
  name: "run",
  input: z.object({ workspaceId: z.string(), agentId: z.string() }),
  output: z.json(),
});

${WITHIN_SOURCE}

export default function contribute(server) {
  server.handle(run, async ({ workspaceId, agentId }, { paseo }) => {
    const workspace = paseo.workspaces.ref(workspaceId);
    const agent = paseo.agents.ref(agentId);

    const summarize = (script) => [script.scriptName, script.lifecycle];
    const listed = (await workspace.scripts.list()).map(summarize);
    const started = summarize(await workspace.scripts.start("greet"));
    const stopped = summarize(await workspace.scripts.stop("greet"));

    const updates = [];
    let onRemoval;
    const removal = new Promise((resolve) => {
      onRemoval = resolve;
    });
    const subscription = paseo.workspaces.labels.subscribe((update) => {
      updates.push(update);
      if (update.type === "remove") onRemoval();
    });
    await subscription.ready;
    await workspace.setLabel("Urgent", { assigned: true, color: "sky" });
    await workspace.setLabel("urgent", { assigned: true, color: "red" });
    const catalog = (await paseo.workspaces.labels.list()).labels;
    const renamed = await paseo.workspaces.labels.update({
      name: "Urgent",
      newName: "Later",
      color: "amber",
    });
    const inspected = await paseo.workspaces.labels.inspectDelete("Later");
    const deleted = await paseo.workspaces.labels.delete("Later");
    await within(removal, "the label remove update");
    await subscription.release();

    await workspace.markUnread();
    const unread = (await agent.refresh()).agent.requiresAttention;
    await workspace.clearAttention();
    const cleared = (await agent.refresh()).agent.requiresAttention;

    await workspace.archive();
    const archived = (await paseo.workspaces.listArchived({ workspaceId })).workspaces.map(
      (entry) => entry.workspaceId,
    );
    const recovery = await workspace.inspectRecovery();
    await workspace.restore();
    const afterRestore = await workspace.inspectRecovery();

    return {
      scripts: { listed, started, stopped },
      labels: { catalog, renamed, inspected, deleted, updates },
      attention: { unread, cleared },
      recovery: { archived, recovery, afterRestore },
    };
  });
  return () => {};
}`;

  const directory = await createTempDir("workspace-sdk-directory-");
  await writeFile(
    path.join(directory, "paseo.json"),
    JSON.stringify({
      scripts: { greet: { command: `node -e "setInterval(() => {}, 1000)"` } },
    }),
  );
  const { client, close } = await installServerPlugin({ id: "workspace-sdk", source });
  try {
    const created = await client.createWorkspace({
      source: { kind: "directory", path: directory },
    });
    const workspaceId = created.workspace!.id;
    const agent = await client.createAgent({ workspaceId, provider: "codex", cwd: directory });

    await expect(
      client.invokePluginRpc("workspace-sdk", "run", { workspaceId, agentId: agent.id }),
    ).resolves.toEqual({
      scripts: {
        listed: [["greet", "stopped"]],
        started: ["greet", "running"],
        stopped: ["greet", "stopped"],
      },
      labels: {
        catalog: [{ name: "Urgent", color: "sky" }],
        renamed: { label: { name: "Later", color: "amber" }, affectedWorkspaceCount: 1 },
        inspected: { affectedWorkspaceCount: 1 },
        deleted: { affectedWorkspaceCount: 1 },
        updates: [
          { type: "upsert", label: { name: "Urgent", color: "sky" } },
          { type: "upsert", label: { name: "Later", color: "amber" }, previousName: "Urgent" },
          { type: "remove", name: "Later" },
        ],
      },
      attention: { unread: true, cleared: false },
      recovery: {
        archived: [workspaceId],
        recovery: expect.objectContaining({ kind: "recoverable", action: "unarchive" }),
        afterRestore: expect.objectContaining({
          kind: "unavailable",
          reason: "workspace_not_archived",
        }),
      },
    });
    expect((await client.fetchWorkspaces()).entries.map((entry) => entry.id)).toContain(
      workspaceId,
    );
  } finally {
    await close();
  }
}, 60_000);

test("plugins and SDK clients refresh a change request and see each other's result", async () => {
  const source = `import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const input = z.object({ workspaceId: z.string() });
const follow = defineRpc({ name: "follow", input: input.extend({ title: z.string() }), output: z.null() });
const followed = defineRpc({ name: "followed", input: z.object({}), output: z.json() });
const refresh = defineRpc({ name: "refresh", input, output: z.json() });

${WITHIN_SOURCE}

export default function contribute(server) {
  let arrival;
  server.handle(follow, async ({ workspaceId, title }) => {
    arrival = new Promise((resolve) => {
      server.paseo.workspaces.ref(workspaceId).subscribe((update) => {
        const changeRequest = update.kind === "upsert" && update.workspace.changeRequest;
        if (changeRequest?.value?.title === title) resolve(changeRequest);
      });
    });
    await server.paseo.workspaces.list({ subscribe: {} });
    return null;
  });
  server.handle(followed, () => within(arrival, "the change request another session refreshed"));
  server.handle(refresh, async ({ workspaceId }, { paseo }) => {
    const refreshed = await paseo.workspaces.ref(workspaceId).refreshChangeRequest();
    const { entries } = await paseo.workspaces.list();
    const listed = entries.find((entry) => entry.id === workspaceId).changeRequest;
    return { refreshed, listed };
  });
  return () => {};
}`;

  const repo = await createGitFixture({ branch: "main" });
  checkoutNewBranch(repo.dir, "feature");
  addGitRemote(repo.dir, "origin", "https://forge.example.test/acme/app.git");
  let current: CurrentPullRequestStatus | null = null;
  const opened: CurrentPullRequestStatus = {
    number: 42,
    url: "https://forge.example.test/acme/app/pulls/42",
    title: "Add the feature",
    state: "open",
    baseRefName: "main",
    headRefName: "feature",
    headSha: repo.headOid,
    isMerged: false,
    isDraft: true,
    mergeable: "CONFLICTING",
    reviewDecision: "changes_requested",
    checksStatus: "failure",
    checks: [{ name: "build", status: "failure", url: "https://ci.example.test/1" }],
  };
  const unregisterForge = defaultForgeRegistry.register("example-forge", {
    matchesHost: (host) => host === "forge.example.test",
    createService: () => createChangeRequestForge(async () => current),
  });
  const { client, close } = await installServerPlugin({ id: "change-request-sdk", source });
  try {
    const created = await client.createWorkspace({
      source: { kind: "directory", path: repo.dir },
    });
    const workspaceId = created.workspace!.id;
    const app = createPaseoApi(client).workspaces;
    const listed = async () =>
      (await app.list()).entries.find((entry) => entry.id === workspaceId)?.changeRequest;
    await expect.poll(listed, { timeout: 10_000 }).toMatchObject({
      status: "ready",
      value: null,
    });

    // Without an open change request, no session polls this checkout. The plugin can only
    // learn about the new one from the refresh another session asks for.
    await client.invokePluginRpc("change-request-sdk", "follow", {
      workspaceId,
      title: opened.title,
    });
    current = opened;
    const refreshed = await app.ref(workspaceId).refreshChangeRequest();

    expect(refreshed).toEqual({
      status: "ready",
      forge: "example-forge",
      host: "forge.example.test",
      checkedAt: expect.any(String),
      value: {
        number: 42,
        url: "https://forge.example.test/acme/app/pulls/42",
        title: "Add the feature",
        repository: "acme/app",
        state: "open",
        isDraft: true,
        base: { ref: "main" },
        head: { ref: "feature", sha: repo.headOid },
        mergeable: "conflicting",
        reviewDecision: "changes_requested",
        checks: {
          status: "failure",
          items: [{ name: "build", status: "failure", url: "https://ci.example.test/1" }],
        },
      },
    });
    expect(await client.invokePluginRpc("change-request-sdk", "followed", {})).toEqual(refreshed);
    expect(await listed()).toEqual(refreshed);
    expect(await client.invokePluginRpc("change-request-sdk", "refresh", { workspaceId })).toEqual({
      refreshed,
      listed: refreshed,
    });
  } finally {
    await close();
    unregisterForge();
  }
}, 60_000);

/** A forge that knows one change request and offers nothing else. */
function createChangeRequestForge(
  getCurrentPullRequestStatus: () => Promise<CurrentPullRequestStatus | null>,
): ForgeService {
  const unsupported = async () => {
    throw new Error("The example forge only reports the current change request");
  };
  return {
    isAuthenticated: async () => true,
    getCurrentPullRequestStatus,
    invalidate: () => {},
    listPullRequests: async () => [],
    listIssues: async () => [],
    searchIssuesAndPrs: unsupported,
    getPullRequest: unsupported,
    getPullRequestHeadRef: unsupported,
    getPullRequestCheckoutTarget: unsupported,
    getPullRequestTimeline: unsupported,
    getCheckDetails: unsupported,
    createPullRequest: unsupported,
    mergePullRequest: unsupported,
    enablePullRequestAutoMerge: unsupported,
    disablePullRequestAutoMerge: unsupported,
  };
}

test("a server plugin renames a terminal and streams its output until it exits", async () => {
  // Answers one line of input, then stays alive until it is killed.
  const program = `process.stdin.once("data", (line) => process.stdout.write("echo:" + String(line).trim()));
setInterval(() => {}, 1000);`;
  const source = `import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const run = defineRpc({
  name: "run",
  input: z.object({ workspaceId: z.string() }),
  output: z.json(),
});

${WITHIN_SOURCE}

function follow(terminal, options) {
  const events = [];
  const decoder = new TextDecoder();
  let text = "";
  let onEcho;
  let onExit;
  const echoed = new Promise((resolve) => {
    onEcho = resolve;
  });
  const exited = new Promise((resolve) => {
    onExit = resolve;
  });
  const stream = terminal.subscribe((event) => {
    events.push(event);
    if (event.type === "exit") onExit();
    const bytes = event.type === "replay" ? event.replay.data : event.data;
    if (!bytes) return;
    text += decoder.decode(bytes, { stream: true });
    if (text.includes("echo:hello")) onEcho();
  }, options);
  return { events, stream, echoed, exited };
}

export default function contribute(server) {
  server.handle(run, async ({ workspaceId }, { paseo }) => {
    const terminal = await paseo.terminals.create({
      workspaceId,
      command: process.execPath,
      args: ["-e", ${JSON.stringify(program)}],
    });
    await terminal.rename("  build  ");
    const renamed = terminal.current()?.title;
    const listed = (await terminal.refresh())?.title;

    const live = follow(terminal, { restore: { mode: "live" } });
    await live.stream.ready;
    terminal.write("hello\\r");
    await within(live.echoed, "the live output");

    const restored = follow(terminal);
    await within(restored.echoed, "the replayed output");

    await terminal.kill();
    await within(Promise.all([live.exited, restored.exited]), "the terminal exit");
    await live.stream.release();
    await restored.stream.release();

    return {
      titles: { renamed, listed },
      live: {
        types: [...new Set(live.events.map((event) => event.type))],
        keys: [...new Set(live.events.flatMap((event) => Object.keys(event)))].sort(),
      },
      restored: {
        replayed: restored.events.some((event) => event.type === "replay"),
        last: restored.events.at(-1),
      },
    };
  });
  return () => {};
}`;

  const directory = await createTempDir("terminal-sdk-directory-");
  const { client, close } = await installServerPlugin({ id: "terminal-sdk", source });
  try {
    const created = await client.createWorkspace({
      source: { kind: "directory", path: directory },
    });

    await expect(
      client.invokePluginRpc("terminal-sdk", "run", { workspaceId: created.workspace!.id }),
    ).resolves.toEqual({
      titles: { renamed: "build", listed: "build" },
      live: { types: ["output", "exit"], keys: ["data", "type"] },
      restored: { replayed: true, last: { type: "exit" } },
    });
  } finally {
    await close();
  }
}, 60_000);
