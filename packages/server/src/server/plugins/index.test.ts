import { randomUUID } from "node:crypto";
import {
  cp,
  rename,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pino from "pino";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
} from "vitest";
import { PluginService, type PluginRpcCaller } from "./index.js";
import { OWNER_PERMISSIONS } from "../authorization/index.js";
import {
  bindTestSessionHost,
  createPluginTestService as createService,
  createPluginTestServiceForStore,
  createPluginTestStore as createStore,
} from "./test-fixtures/plugin-service-harness.js";
import { PluginAgentClientRegistry } from "../agent/plugin-provider.js";
import { TunnelManager } from "../tunnels/manager.js";
import { BuiltinPluginLoader } from "./builtin/index.js";
import { ManagedPluginSources } from "./managed-source.js";
import type { PluginProviderMetadata } from "./plugin-process-protocol.js";
import {
  startNpmRegistry,
  npmPluginPackages,
} from "../../../../../scripts/test-support/npm-registry.mjs";
import { runGitCommand } from "../../utils/run-git-command.js";
import { waitForProcessExit } from "../../test-utils/process-probe.js";

const roots: string[] = [];
const testOwnerCaller: PluginRpcCaller = {
  account: {
    id: "owner",
    service: false,
    label: "Owner",
    permissions: OWNER_PERMISSIONS,
    metadata: {},
  },
  origin: { transport: "local_ipc" },
  scopedSession: {
    principalId: "owner",
    accountId: "owner",
    authMethod: "local_credential",
    transport: "local_ipc",
  },
};
type TestPluginRuntime = NonNullable<ConstructorParameters<typeof PluginService>[3]["runtime"]>;

const emptyUsageRuntime = {
  getUsageSourceRegistrations: () => [],
  fetchUsage: async () => undefined,
  discoverUsage: async () => [],
  invokeWithPermissions: async () => ({ output: undefined, requiredPermissions: [] }),
  startSubscription: () => {
    throw new Error("No subscriptions in this test");
  },
} satisfies Pick<
  TestPluginRuntime,
  | "getUsageSourceRegistrations"
  | "fetchUsage"
  | "discoverUsage"
  | "invokeWithPermissions"
  | "startSubscription"
>;

async function createPlugin(id: string, source: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-service-"));
  roots.push(directory);
  await writeFile(path.join(directory, "paseo-plugin.json"), JSON.stringify({ id }));
  await writeFile(path.join(directory, "index.server.ts"), source);
  return directory;
}

function catalogIds(service: PluginService): string[] {
  return service
    .catalog()
    .map(({ id }) => id)
    .sort();
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function createPausedRuntime() {
  let releaseStart = () => undefined;
  let markStarted = () => undefined;
  const startGate = new Promise<void>((resolve) => {
    releaseStart = resolve;
  });
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const running = new Set<string>();
  const runtime: TestPluginRuntime = {
    ...emptyUsageRuntime,
    catalog: () => [...running].map((id) => ({ id, clientBundle: "bundle" })),
    getLogs: () => [],
    clearLogs: () => undefined,
    startPlugin: async (pluginId, _path, canPublish) => {
      markStarted();
      await startGate;
      if (!canPublish()) throw new Error(`Plugin start cancelled: ${pluginId}`);
      running.add(pluginId);
    },
    stopPluginById: async (pluginId) => running.delete(pluginId),
    stopAll: async () => {
      running.clear();
    },
    subscribe: () => () => undefined,
    bindPaseoSessionHost: () => undefined,
  };
  return { runtime, started, releaseStart };
}

function createPluginSelectivePausedRuntime(pausedPluginId: string) {
  let releaseStart = () => undefined;
  let markStarted = () => undefined;
  const startGate = new Promise<void>((resolve) => {
    releaseStart = resolve;
  });
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const starts: string[] = [];
  const running = new Set<string>();
  const runtime: TestPluginRuntime = {
    ...emptyUsageRuntime,
    catalog: () => [...running].map((id) => ({ id, clientBundle: "bundle" })),
    getLogs: () => [],
    clearLogs: () => undefined,
    startPlugin: async (pluginId, _path, canPublish) => {
      starts.push(pluginId);
      if (pluginId === pausedPluginId) {
        markStarted();
        await startGate;
      }
      if (!canPublish()) throw new Error(`Plugin start cancelled: ${pluginId}`);
      running.add(pluginId);
    },
    stopPluginById: async (pluginId) => running.delete(pluginId),
    stopAll: async () => {
      running.clear();
    },
    subscribe: () => () => undefined,
    bindPaseoSessionHost: () => undefined,
  };
  return { runtime, started, releaseStart, starts };
}

// Like the real runtime, a start becomes running only once its publish turn has come.
function createGatedRuntime(
  providers: Record<string, readonly PluginProviderMetadata[]> = {},
  shared: { usageSources?: string[]; tunnelProviders?: string[] } = {},
) {
  const gates = new Map<string, PromiseWithResolvers<void>>();
  const gate = (pluginId: string) => {
    const existing = gates.get(pluginId);
    if (existing) return existing;
    const created = Promise.withResolvers<void>();
    gates.set(pluginId, created);
    return created;
  };
  const begun: string[] = [];
  // Where each attempt's code came from: a built-in and a configured plugin can share an ID.
  const sources: string[] = [];
  const running = new Set<string>();
  const start = async (pluginId: string, source: string, publishTurn?: Promise<unknown>) => {
    begun.push(pluginId);
    sources.push(source);
    await gate(pluginId).promise.catch((error: unknown) => {
      // A failure belongs to this attempt. The next start of this ID waits for its own outcome.
      gates.delete(pluginId);
      throw error;
    });
    await publishTurn;
    running.add(pluginId);
  };
  const runtime: TestPluginRuntime = {
    ...emptyUsageRuntime,
    catalog: () => [...running].map((id) => ({ id, clientBundle: "bundle" })),
    getLogs: () => [],
    clearLogs: () => undefined,
    getProviderRegistrations: (pluginId) =>
      running.has(pluginId) ? (providers[pluginId] ?? []) : [],
    getUsageSourceRegistrations: (pluginId) =>
      running.has(pluginId) && shared.usageSources?.includes(pluginId)
        ? [{ id: "shared-usage", label: pluginId }]
        : [],
    getTunnelProviderRegistrations: (pluginId) =>
      running.has(pluginId) && shared.tunnelProviders?.includes(pluginId)
        ? [{ id: "shared-tunnel", label: pluginId }]
        : [],
    startPlugin: (pluginId, source, _canPublish, publishTurn) =>
      start(pluginId, source, publishTurn),
    startBuiltinPlugin: ({ id, directory }, publishTurn) => start(id, directory, publishTurn),
    stopPluginById: async (pluginId) => running.delete(pluginId),
    stopAll: async () => {
      running.clear();
    },
    subscribe: () => () => undefined,
    bindPaseoSessionHost: () => undefined,
  };
  return {
    runtime,
    begun,
    sources,
    finish: (pluginId: string) => gate(pluginId).resolve(),
    fail: (pluginId: string, error: Error) => gate(pluginId).reject(error),
  };
}

describe("PluginService", () => {
  it.each([
    { shadow: false, runtime: "subprocess" },
    { shadow: true, runtime: "subprocess" },
    { shadow: false, runtime: "builtin" },
    { shadow: true, runtime: "builtin" },
  ])(
    "publishes status and launch metadata through $runtime despite a configured provider (extends: $shadow)",
    async ({ shadow, runtime }) => {
      const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
      roots.push(home);
      const directory = await createPlugin(
        "provider-status",
        `export default function contribute(server) {
      server.registerProvider({ id: "plugin-agent", label: "Plugin agent", command: ["agent", "serve"],
        async status({ launch }) { return launch.env.LOGIN === "yes" ? { available: true } : { available: false, diagnostic: "Sign in" }; },
        async getCatalogCacheKey({ launch }) { return launch.command + ":" + launch.env.LOGIN; },
        async connect({ launch }) {
          if (launch.command !== process.execPath || launch.env.LOGIN !== "no") throw new Error("Unexpected launch");
          return { version: 1, capabilities: [], async send() {}, onEvent() { return () => {}; }, async close() {} };
        },
      });
      return () => {};
    }`,
      );
      const store = createStore(home);
      await store.patch({
        providers: {
          "plugin-agent": shadow
            ? { extends: "acp", label: "Own provider", command: ["own-agent"] }
            : { command: ["configured-agent"], enabled: false },
        },
      });
      const builtinRoot = path.join(home, "builtins");
      if (runtime === "builtin") {
        await mkdir(builtinRoot);
        await cp(directory, path.join(builtinRoot, "provider-status"), { recursive: true });
      }
      const builtinPlugins = new BuiltinPluginLoader(
        builtinRoot,
        runtime === "builtin" ? ["provider-status"] : [],
      );
      const service = bindTestSessionHost(
        createPluginTestServiceForStore({ home, store, builtinPlugins }),
      );
      await service.start();
      try {
        if (runtime === "subprocess") await service.installDirectory({ path: directory });
        const [registration] = service.getProviderRegistrations();
        expect(registration).toMatchObject({
          id: "plugin-agent",
          command: ["agent", "serve"],
          status: expect.any(Function),
        });
        const launch = { command: process.execPath, args: [], env: { LOGIN: "no" } };
        expect(await registration!.getCatalogCacheKey!({ scope: "global", launch })).toBe(
          process.execPath + ":no",
        );
        expect(await registration!.status!({ launch })).toEqual({
          available: false,
          diagnostic: "Sign in",
        });
        expect(
          await registration!.status!({ launch: { ...launch, env: { LOGIN: "yes" } } }),
        ).toEqual({ available: true });
        const connection = await registration!.connect({ versions: [1], capabilities: [], launch });
        await connection.close();
      } finally {
        await service.stopAllPlugins();
      }
    },
  );

  it.each(["subprocess", "builtin"] as const)(
    "carries a provider update's output and result through the %s plugin runtime",
    async (runtime) => {
      const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
      roots.push(home);
      const directory = await createPlugin(
        "provider-update",
        `export default function contribute(server) {
      server.registerProvider({ id: "plugin-agent", label: "Plugin agent", command: ["agent"],
        installation: {
          async update({ launch, report }) {
            report({ type: "message", text: "Running " + launch.command + " update\\n" });
            report({ type: "stdout", text: " added 1 package\\r\\n" });
            report({ type: "bogus", text: "dropped" });
            report({ type: "stderr", text: "warn \\u001b[33mold\\u001b[0m\\n" });
            if (launch.env.MODE === "throw") throw new Error(" updater crashed \\n");
            if (launch.env.MODE === "fail") return { status: "failed", message: " exit 3 \\n" };
            return { status: "succeeded", message: " Restart agents \\n" };
          },
        },
        async connect() { throw new Error("not connected by this test"); },
      });
      return () => {};
    }`,
      );
      const store = createStore(home);
      const builtinRoot = path.join(home, "builtins");
      if (runtime === "builtin") {
        await mkdir(builtinRoot);
        await cp(directory, path.join(builtinRoot, "provider-update"), { recursive: true });
      }
      const builtinPlugins = new BuiltinPluginLoader(
        builtinRoot,
        runtime === "builtin" ? ["provider-update"] : [],
      );
      const service = bindTestSessionHost(
        createPluginTestServiceForStore({ home, store, builtinPlugins }),
      );
      await service.start();
      try {
        if (runtime === "subprocess") await service.installDirectory({ path: directory });
        const [registration] = service.getProviderRegistrations();
        const update = registration!.installation!.update!;
        const run = async (env: Record<string, string>) => {
          const output: unknown[] = [];
          const result = await update({
            launch: { command: "/bin/agent", args: [], env, resolved: true },
            signal: new AbortController().signal,
            report: (event) => output.push(event),
          }).catch((error: Error) => ({ thrown: error.message }));
          return { result, output };
        };
        const output = [
          { type: "message", text: "Running /bin/agent update\n" },
          { type: "stdout", text: " added 1 package\r\n" },
          { type: "stderr", text: "warn \u001b[33mold\u001b[0m\n" },
        ];
        await expect(run({})).resolves.toEqual({
          result: { status: "succeeded", message: " Restart agents \n" },
          output,
        });
        await expect(run({ MODE: "fail" })).resolves.toEqual({
          result: { status: "failed", message: " exit 3 \n" },
          output,
        });
        await expect(run({ MODE: "throw" })).resolves.toEqual({
          result: { thrown: " updater crashed \n" },
          output,
        });
      } finally {
        await service.stopAllPlugins();
      }
    },
  );

  it.each(["subprocess", "builtin"] as const)(
    "carries provider installation links, inspect and update checks through the %s plugin runtime",
    async (runtime) => {
      const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
      roots.push(home);
      const directory = await createPlugin(
        "provider-installation",
        `export default function contribute(server) {
      server.registerProvider({ id: "plugin-agent", label: "Plugin agent", command: ["agent"],
        docsUrl: "https://example.com/docs",
        installation: {
          installUrl: "https://example.com/install",
          updateUrl: "https://example.com/update",
          async inspect({ launch, signal }) {
            if (launch.env.HANG === "yes")
              return await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
            if (!launch.resolved) return { status: "not_installed" };
            return { status: "installed", version: launch.command + " " + launch.env.VERSION };
          },
          async checkForUpdates({ launch, installedVersion, signal }) {
            if (launch.env.HANG === "yes")
              return await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
            if (launch.env.FEED === "down") throw new Error("feed down");
            return { status: "available", versions: [installedVersion, "nightly"], message: launch.env.NOTE };
          },
        },
        async connect() { throw new Error("not connected by this test"); },
      });
      return () => {};
    }`,
      );
      const store = createStore(home);
      const builtinRoot = path.join(home, "builtins");
      if (runtime === "builtin") {
        await mkdir(builtinRoot);
        await cp(directory, path.join(builtinRoot, "provider-installation"), { recursive: true });
      }
      const builtinPlugins = new BuiltinPluginLoader(
        builtinRoot,
        runtime === "builtin" ? ["provider-installation"] : [],
      );
      const service = bindTestSessionHost(
        createPluginTestServiceForStore({ home, store, builtinPlugins }),
      );
      await service.start();
      try {
        if (runtime === "subprocess") await service.installDirectory({ path: directory });
        const [registration] = service.getProviderRegistrations();
        expect(registration!.docsUrl).toBe("https://example.com/docs");
        const installation = registration!.installation!;
        expect(installation).toMatchObject({
          installUrl: "https://example.com/install",
          updateUrl: "https://example.com/update",
        });
        const signal = new AbortController().signal;
        const launch = { command: "/bin/agent", args: [], env: { VERSION: " 1.0 (beta)\n" } };
        await expect(
          installation.inspect!({ launch: { ...launch, resolved: true }, signal }),
        ).resolves.toEqual({ status: "installed", version: "/bin/agent  1.0 (beta)\n" });
        await expect(
          installation.inspect!({ launch: { ...launch, resolved: false }, signal }),
        ).resolves.toEqual({ status: "not_installed" });
        await expect(
          installation.checkForUpdates!({
            launch: { ...launch, env: { ...launch.env, NOTE: " Restart \n" }, resolved: true },
            installedVersion: " 1.0 (beta)\n",
            signal,
          }),
        ).resolves.toEqual({
          status: "available",
          versions: [" 1.0 (beta)\n", "nightly"],
          message: " Restart \n",
        });
        await expect(
          installation.checkForUpdates!({
            launch: { ...launch, env: { FEED: "down" }, resolved: true },
            signal,
          }),
        ).rejects.toThrow("feed down");

        for (const call of [installation.inspect!, installation.checkForUpdates!]) {
          const abort = new AbortController();
          const hanging = call({
            launch: { ...launch, env: { HANG: "yes" }, resolved: true },
            signal: abort.signal,
          });
          abort.abort(new Error("stop waiting"));
          await expect(hanging).rejects.toThrow("stop waiting");
        }
      } finally {
        await service.stopAllPlugins();
      }
    },
  );

  it("resolves a provider icon path to sanitized inline SVG", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const directory = await createPlugin(
      "provider-icon",
      `export default function contribute(server) {
  server.registerProvider({
    id: "plugin-agent",
    label: "Plugin agent",
    icon: "icon.svg",
    async getCatalogCacheKey(options) { return options.scope === "workspace" ? "runtime:" + options.cwd : undefined; },
    async connect() { throw new Error("not opened by this test"); },
  });
  return () => {};
}`,
    );
    const iconSvg = '<svg viewBox="0 0 24 24"><path d="M4 4h16v16H4z" /></svg>';
    await writeFile(path.join(directory, "icon.svg"), iconSvg);
    const service = createService(home);

    await service.start();
    await service.installDirectory({ path: directory });

    expect(service.getProviderRegistrations()).toMatchObject([
      { id: "plugin-agent", icon: iconSvg, getCatalogCacheKey: expect.any(Function) },
    ]);
    const provider = service.getProviderRegistrations()[0]!;
    expect(await provider.getCatalogCacheKey!({ scope: "workspace", cwd: "/project-a" })).toBe(
      "runtime:/project-a",
    );
    expect(
      await provider.getCatalogCacheKey!({ scope: "workspace", cwd: "/project-b", force: true }),
    ).toBe("runtime:/project-b");
    expect(await provider.getCatalogCacheKey!({ scope: "global" })).toBeUndefined();
  });

  it("fails a plugin whose provider docs link is not an http(s) page", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const directory = await createPlugin(
      "provider-docs-link",
      `export default function contribute(server) {
  server.registerProvider({
    id: "plugin-agent",
    label: "Plugin agent",
    docsUrl: "file:///etc/passwd",
    async connect() { throw new Error("not opened by this test"); },
  });
  return () => {};
}`,
    );
    const service = createService(home);

    await service.start();
    await service.installDirectory({ path: directory }).catch(() => undefined);

    expect(service.getProviderRegistrations()).toEqual([]);
    expect(await service.listPlugins()).toMatchObject([
      { status: "failed", error: "Plugin provider plugin-agent docsUrl must be an http(s) URL" },
    ]);
    await service.stopAllPlugins();
  });

  it("fails a plugin whose provider declares instance hooks without a command", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const directory = await createPlugin(
      "provider-instance-without-command",
      `export default function contribute(server) {
  server.registerProvider({
    id: "plugin-agent",
    label: "Plugin agent",
    instance: { resolveInstance: () => ({ env: { A: "1" } }) },
    async connect() { throw new Error("not opened by this test"); },
  });
  return () => {};
}`,
    );
    const service = createService(home);

    await service.start();
    await service.installDirectory({ path: directory }).catch(() => undefined);

    expect(service.getProviderRegistrations()).toEqual([]);
    expect(await service.listPlugins()).toMatchObject([
      {
        status: "failed",
        error: "Plugin provider plugin-agent declares instance hooks and so requires a command",
      },
    ]);
    await service.stopAllPlugins();
  });

  it("carries a provider's launch-wrap declaration from the plugin process to its definition", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const directory = await createPlugin(
      "provider-launch-wrap",
      `import { runAcpProvider } from "@getpaseo/plugin/server/acp";
export default function contribute(server) {
  server.registerProvider(runAcpProvider({ id: "wrapped-agent", label: "Wrapped", command: ["agent", "acp"] }));
  server.registerProvider(runAcpProvider({ id: "connector-agent", label: "Connector", connector() { throw new Error("not opened by this test"); } }));
  return () => {};
}`,
    );
    const service = createService(home);

    await service.start();
    try {
      await service.installDirectory({ path: directory });
      const registrations = service.getProviderRegistrations();
      expect(registrations.find(({ id }) => id === "wrapped-agent")?.launchWrap).toBe(true);
      expect(registrations.find(({ id }) => id === "connector-agent")?.launchWrap).toBeUndefined();
      const registry = new PluginAgentClientRegistry(pino({ level: "silent" }));
      registry.replace(registrations);
      expect(registry.definitions()["wrapped-agent"]?.supportsLaunchWrap).toBe(true);
      expect(registry.definitions()["connector-agent"]?.supportsLaunchWrap).toBe(false);
    } finally {
      await service.stopAllPlugins();
    }
  });

  it("publishes provider registrations only while their plugin is running", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const directory = await createPlugin(
      "provider-lifecycle",
      `export default function contribute(server) {
  server.registerProvider({
    id: "plugin-agent",
    label: "Plugin agent",
    async connect() { throw new Error("not opened by this test"); },
  });
  return () => {};
}`,
    );
    const service = createService(home);

    await service.start();
    await service.installDirectory({ path: directory });
    expect(service.getProviderRegistrations()).toMatchObject([
      { id: "plugin-agent", label: "Plugin agent" },
    ]);

    await service.disablePlugin("provider-lifecycle");
    expect(service.getProviderRegistrations()).toEqual([]);
  });

  it("retains logs when disabled and clears them only when removed", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const entries = [
      {
        sequence: 1,
        timestamp: "2026-08-16T12:00:00.000Z",
        stream: "stdout" as const,
        message: "ready",
      },
    ];
    const cleared: string[] = [];
    const runtime: TestPluginRuntime = {
      ...emptyUsageRuntime,
      catalog: () => [],
      getLogs: () => entries,
      clearLogs: (pluginId) => {
        cleared.push(pluginId);
        entries.length = 0;
      },
      startPlugin: async () => undefined,
      stopPluginById: async () => false,
      stopAll: async () => undefined,
      subscribe: () => () => undefined,
      bindPaseoSessionHost: () => undefined,
    };
    const service = createService(
      home,
      { example: { source: "directory", path: "/plugins/example", enabled: false } },
      { runtime },
    );

    expect(service.getLogs("example")).toEqual(entries);
    await service.disablePlugin("example");
    expect(service.getLogs("example")).toEqual(entries);
    expect(cleared).toEqual([]);

    await service.removePlugin("example");
    expect(cleared).toEqual(["example"]);
    expect(entries).toEqual([]);
  });

  it("publishes each configured plugin after its startup state settles", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const first = await createPlugin(
      "startup-first",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const second = await createPlugin(
      "startup-second",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const service = createService(home, {
      "startup-first": { source: "directory", path: first },
      "startup-second": { source: "directory", path: second },
    });
    const notifications: { pluginId: string; running: boolean }[] = [];
    service.subscribe((pluginId) =>
      notifications.push({ pluginId, running: catalogIds(service).includes(pluginId) }),
    );

    await service.start();

    expect(notifications).toEqual([
      { pluginId: "startup-first", running: true },
      { pluginId: "startup-second", running: true },
    ]);
    expect(catalogIds(service)).toEqual(["startup-first", "startup-second"]);
    await service.stopAllPlugins();
  }, 20_000);

  it("starts configured plugins concurrently and publishes them in config order", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const gated = createGatedRuntime();
    const service = createService(
      home,
      {
        alpha: { source: "directory", path: "/plugins/alpha" },
        beta: { source: "directory", path: "/plugins/beta" },
        gamma: { source: "directory", path: "/plugins/gamma" },
      },
      { runtime: gated.runtime },
    );
    const notified: string[] = [];
    service.subscribe((pluginId) => notified.push(pluginId));
    let started = false;
    const starting = (async () => {
      await service.start();
      started = true;
    })();

    await expect.poll(() => gated.begun).toEqual(["alpha", "beta", "gamma"]);

    gated.finish("gamma");
    gated.finish("alpha");
    await expect.poll(() => catalogIds(service)).toEqual(["alpha"]);
    expect(notified).toEqual([]);
    expect(started).toBe(false);

    gated.finish("beta");
    await starting;
    expect(notified).toEqual(["alpha", "beta", "gamma"]);
    expect(catalogIds(service)).toEqual(["alpha", "beta", "gamma"]);
    await service.stopAllPlugins();
  });

  it("starts the other configured plugins when one fails while they are still starting", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const gated = createGatedRuntime();
    const service = createService(
      home,
      {
        broken: { source: "directory", path: "/plugins/broken" },
        healthy: { source: "directory", path: "/plugins/healthy" },
      },
      { runtime: gated.runtime },
    );
    const notified: string[] = [];
    service.subscribe((pluginId) => notified.push(pluginId));
    const starting = service.start();

    await expect.poll(() => gated.begun).toEqual(["broken", "healthy"]);
    gated.fail("broken", new Error("startup exploded"));
    await expect
      .poll(async () => (await service.listPlugins())[0])
      .toMatchObject({ id: "broken", status: "failed" });
    gated.finish("healthy");
    await starting;

    expect(notified).toEqual(["broken", "healthy"]);
    expect(catalogIds(service)).toEqual(["healthy"]);
    expect(await service.listPlugins()).toMatchObject([
      { id: "broken", status: "failed", error: "startup exploded" },
      { id: "healthy", status: "running" },
    ]);
    await service.stopAllPlugins();
  });

  it("keeps a provider ID with the plugin listed first when both start at once", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const gated = createGatedRuntime({
      first: [{ id: "shared-agent", label: "First agent" }],
      second: [{ id: "shared-agent", label: "Second agent" }],
    });
    const service = createService(
      home,
      {
        first: { source: "directory", path: "/plugins/first" },
        second: { source: "directory", path: "/plugins/second" },
      },
      { runtime: gated.runtime },
    );
    const starting = service.start();

    await expect.poll(() => gated.begun).toEqual(["first", "second"]);
    gated.finish("second");
    gated.finish("first");
    await starting;

    expect(service.getProviderRegistrations()).toMatchObject([
      { id: "shared-agent", label: "First agent" },
    ]);
    expect(catalogIds(service)).toEqual(["first"]);
    expect(await service.listPlugins()).toMatchObject([
      { id: "first", status: "running" },
      {
        id: "second",
        status: "failed",
        error: 'Plugin second cannot register provider ID "shared-agent" twice',
      },
    ]);
    await service.stopAllPlugins();
  });

  it("loads configured plugins whose usage sources name built-in providers without granting configured host launches", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const seenScopes: Array<{ sourceId: string; scope: unknown }> = [];
    const gated = createGatedRuntime();
    const runtime: TestPluginRuntime = {
      ...gated.runtime,
      getUsageSourceRegistrations: (pluginId) =>
        pluginId === "user-usage"
          ? [
              { id: "custom-codex", label: "Custom Codex", provider: "codex" },
              {
                id: "custom-omp",
                label: "Custom OMP",
                provider: "omp",
                providers: ["omp"],
                locatorEnvKeys: ["OMP_PROFILE"],
              },
            ]
          : [],
      discoverUsage: async (_pluginId, sourceId, scope) => {
        seenScopes.push({ sourceId, scope });
        return [];
      },
    };
    const service = createService(
      home,
      { "user-usage": { source: "directory", path: "/plugins/user-usage" } },
      {
        runtime,
        usageAgents: {
          hasAgent: () => false,
          usageSession: () => null,
          resolveLaunch: async () => ({
            command: "/opt/omp/bin/omp",
            args: [],
            env: {
              OMP_AUTH_BROKER_URL: "http://127.0.0.1:4321",
              OMP_AUTH_BROKER_TOKEN: "global-secret-token",
            },
          }),
          usageProviders: async () => ({
            environments: [
              {
                id: "omp-broker",
                provider: "omp",
                label: "OMP (Broker)",
                env: {
                  OMP_AUTH_BROKER_URL: "http://127.0.0.1:4321",
                  OMP_AUTH_BROKER_TOKEN: "secret-broker-token",
                  OMP_PROFILE: "broker",
                },
                configuredEnvKeys: ["OMP_AUTH_BROKER_URL", "OMP_AUTH_BROKER_TOKEN", "OMP_PROFILE"],
                launch: { command: "/opt/omp/bin/omp", args: [] },
              },
            ],
            hostProviders: [],
          }),
        },
      },
    );
    const starting = service.start();
    await expect.poll(() => gated.begun).toEqual(["user-usage"]);
    gated.finish("user-usage");
    await starting;

    expect(await service.listPlugins()).toMatchObject([{ id: "user-usage", status: "running" }]);
    await service.listUsageReports();

    expect(JSON.stringify(seenScopes)).not.toContain("secret-broker-token");
    expect(JSON.stringify(seenScopes)).not.toContain("global-secret-token");
    expect(JSON.stringify(seenScopes)).not.toContain("OMP_AUTH_BROKER_URL");
    expect(seenScopes).toContainEqual({
      sourceId: "custom-omp",
      scope: { kind: "global" },
    });
    expect(seenScopes).toContainEqual({
      sourceId: "custom-omp",
      scope: {
        kind: "session",
        provider: "omp",
        env: { OMP_PROFILE: "broker" },
        instance: { id: "omp-broker", label: "OMP (Broker)" },
      },
    });
    await service.stopAllPlugins();
  });

  it("attaches resolved global launch for built-in and self-registered usage sources declaring provider", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const seenScopes: Array<{ sourceId: string; scope: unknown }> = [];
    const gated = createGatedRuntime();
    const cursorLaunch = {
      command: "cursor-agent",
      args: ["acp"],
      env: { XDG_CONFIG_HOME: "/tmp/cursor-cfg" },
    };
    const pluginLaunch = {
      command: "/opt/acme/acme-cli",
      args: ["--acp"],
      env: { ACME_HOME: "/tmp/acme" },
    };
    const runtime: TestPluginRuntime = {
      ...gated.runtime,
      startBuiltinPlugin: async () => undefined,
      getProviderRegistrations: (pluginId) =>
        pluginId === "acme-plugin"
          ? [{ id: "acme", label: "Acme", command: ["/opt/acme/acme-cli", "--acp"] }]
          : [],
      getUsageSourceRegistrations: (pluginId) => {
        if (pluginId === "cursor-usage-source") {
          return [
            {
              id: "cursor",
              label: "Cursor",
              provider: "cursor",
              providers: ["cursor"],
              locatorEnvKeys: ["AGENT_CLI_CREDENTIAL_STORE"],
            },
          ];
        }
        if (pluginId === "acme-plugin") {
          return [
            {
              id: "acme-usage",
              label: "Acme Usage",
              provider: "acme",
              providers: ["acme"],
              locatorEnvKeys: ["ACME_HOME"],
            },
          ];
        }
        return [];
      },
      discoverUsage: async (_pluginId, sourceId, scope) => {
        seenScopes.push({ sourceId, scope });
        return [];
      },
    };
    const service = createService(
      home,
      { "acme-plugin": { source: "directory", path: "/plugins/acme-plugin" } },
      {
        runtime,
        builtinPlugins: new BuiltinPluginLoader("/builtin", ["cursor-usage-source"]),
        usageAgents: {
          hasAgent: () => false,
          usageSession: () => null,
          resolveLaunch: async (provider) => {
            if (provider === "cursor") return cursorLaunch;
            if (provider === "acme") return pluginLaunch;
            return undefined;
          },
          usageProviders: async () => ({ environments: [], hostProviders: [] }),
        },
      },
    );
    const starting = service.start();
    await expect.poll(() => gated.begun).toEqual(["acme-plugin"]);
    gated.finish("acme-plugin");
    await starting;

    await service.listUsageReports();

    expect(seenScopes).toContainEqual({
      sourceId: "cursor",
      scope: { kind: "global", launch: cursorLaunch },
    });
    expect(seenScopes).toContainEqual({
      sourceId: "acme-usage",
      scope: { kind: "global", launch: pluginLaunch },
    });
    await service.stopAllPlugins();
  });

  it("uses an explicit config key, exposes reload failure, and retries from disk", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const directory = await createPlugin(
      "manifest-default",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const store = createStore(home);
    const service = bindTestSessionHost(createPluginTestServiceForStore({ home, store }));
    await service.start();

    await expect(
      service.installDirectory({ path: directory, id: "work-plugin" }),
    ).resolves.toMatchObject({
      id: "work-plugin",
      status: "running",
    });
    await expect(service.installDirectory({ path: directory, id: "work-plugin" })).rejects.toThrow(
      "choose another ID with --id",
    );

    await writeFile(path.join(directory, "index.server.ts"), "export default broken syntax !!!");
    await expect(service.reloadPlugin("work-plugin")).rejects.toThrow();
    expect(service.catalog()).toEqual([]);
    expect(await service.listPlugins()).toMatchObject([
      expect.objectContaining({ id: "work-plugin", status: "failed", error: expect.any(String) }),
    ]);

    await writeFile(
      path.join(directory, "index.server.ts"),
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    await expect(service.reloadPlugin("work-plugin")).resolves.toMatchObject({ status: "running" });
    await service.stopAllPlugins();
  }, 20_000);

  it("lists manifest metadata for running and disabled plugins without hiding malformed entries", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const running = await createPlugin("running", "export default () => () => {};");
    const disabled = await createPlugin("disabled", "export default () => () => {};");
    const malformed = await createPlugin("malformed", "export default () => () => {};");
    await writeFile(
      path.join(running, "paseo-plugin.json"),
      JSON.stringify({
        id: "running",
        description: "Runs checks",
        name: "Checks",
        icon: "icon.png",
        media: ["screenshot.png", "https://example.com/demo.mp4"],
      }),
    );
    await writeFile(
      path.join(disabled, "paseo-plugin.json"),
      JSON.stringify({ id: "disabled", description: "Waits until enabled" }),
    );
    await writeFile(path.join(malformed, "paseo-plugin.json"), "{");
    const service = createService(home, {
      running: { source: "directory", path: running },
      disabled: { source: "directory", path: disabled, enabled: false },
      malformed: { source: "directory", path: malformed },
    });

    await service.start();

    expect(
      (await service.listPlugins()).map(({ id, description, name, icon, media }) => ({
        id,
        description,
        name,
        icon,
        media,
      })),
    ).toEqual([
      { id: "disabled", description: "Waits until enabled" },
      { id: "malformed", description: undefined },
      {
        id: "running",
        description: "Runs checks",
        name: "Checks",
        icon: "icon.png",
        media: ["screenshot.png", "https://example.com/demo.mp4"],
      },
    ]);
    await service.stopAllPlugins();
  });

  it("names a missing explicit directory instead of trying a managed source", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const directory = path.join(home, "missing");
    const service = createService(home);
    await expect(service.installSource({ source: directory })).rejects.toThrow(
      `Plugin directory does not exist: ${directory}`,
    );
  });

  it("installs an explicit directory and its selected plugin subdirectory", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const repository = await mkdtemp(path.join(tmpdir(), "owner-repository-"));
    roots.push(repository);
    const pluginDirectory = path.join(repository, "plugins", "review");
    await mkdir(pluginDirectory, { recursive: true });
    await writeFile(
      path.join(pluginDirectory, "paseo-plugin.json"),
      JSON.stringify({ id: "local-monorepo" }),
    );
    await writeFile(
      path.join(pluginDirectory, "index.server.ts"),
      "export default function contribute(plugin: unknown) { void plugin; return () => undefined; }",
    );
    const service = createService(home);
    await service.start();

    await expect(
      service.installSource({ source: `${repository}:plugins/review` }),
    ).resolves.toMatchObject({ id: "local-monorepo", path: pluginDirectory, status: "running" });
    await service.stopAllPlugins();
  }, 20_000);

  describe("legacy Git migration", () => {
    const id = "legacy-review";
    const pluginPath = "plugins/review";
    let home: string;
    let repository: string;
    let initial: string;
    let remote: string;
    let legacyRoot: string;
    let directory: string;
    let settingsDirectory: string;
    let settingsFile: string;
    let savedSettings: string;

    // Build the legacy installation before the migration workflow deadline starts.
    // These seven real Git launches have their own fixture setup budget.
    beforeEach(async () => {
      home = await mkdtemp(path.join(tmpdir(), "paseo-legacy-layout-"));
      roots.push(home);
      repository = await mkdtemp(path.join(tmpdir(), "paseo-legacy-remote-"));
      roots.push(repository);
      await mkdir(path.join(repository, pluginPath), { recursive: true });
      await writeFile(
        path.join(repository, pluginPath, "paseo-plugin.json"),
        JSON.stringify({ id, requirements: { paseo: ">=0.8.0" } }),
      );
      await writeFile(
        path.join(repository, pluginPath, "index.server.ts"),
        `import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import type { PluginServerContext } from "@getpaseo/plugin/server";
export default function contribute(server: PluginServerContext) {
  server.registerSettings(defineSettings({ id: "preferences", scope: "host", version: 1, schema: z.object({ message: z.string().default("default") }) }));
  return () => {};
}`,
      );
      for (const args of [
        ["init", "-b", "main"],
        ["add", "."],
        ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "initial"],
        ["tag", "v1"],
      ])
        await runGitCommand(args, { cwd: repository });
      initial = (await runGitCommand(["rev-parse", "HEAD"], { cwd: repository })).stdout.trim();
      remote = pathToFileURL(repository).href;
      legacyRoot = path.join(home, "plugins", id, `${initial.slice(0, 12)}-${randomUUID()}`);
      const checkoutRoot = path.join(legacyRoot, "checkout");
      directory = path.join(checkoutRoot, pluginPath);
      await mkdir(legacyRoot, { recursive: true });
      await runGitCommand(["clone", remote, checkoutRoot], { cwd: home });
      await runGitCommand(["checkout", "--detach", "v1"], { cwd: checkoutRoot });
      await writeFile(
        path.join(home, "plugins", "sources.json"),
        JSON.stringify({
          [id]: {
            remote,
            requestedRef: "v1",
            trackingBranch: null,
            commit: "f".repeat(40),
            pluginPath,
            checkoutRoot,
          },
        }),
      );
      settingsDirectory = path.join(home, "plugin-settings");
      await mkdir(path.join(settingsDirectory, id), { recursive: true });
      settingsFile = path.join(settingsDirectory, id, "preferences.json");
      savedSettings = JSON.stringify({ version: 1, values: { message: "keep my settings" } });
      await writeFile(settingsFile, savedSettings);
    });

    it.each([true, false])(
      "updates the shipped legacy Git layout with enabled=%s",
      async (enabled) => {
        const store = createStore(home, {
          [id]: { source: "directory", path: directory, enabled },
        });
        const open = () =>
          bindTestSessionHost(
            createPluginTestServiceForStore({
              home,
              store,
              daemonVersion: "0.8.0",
              managedSources: new ManagedPluginSources(home),
              settingsDirectory,
            }),
          );
        let service = open();
        try {
          await service.start();
          const expected = {
            identity: { kind: "git", remote, pluginPath },
            currentRevision: initial,
          };
          await rename(repository, `${repository}-offline`);
          try {
            expect(await new ManagedPluginSources(home).describe(id, directory)).toEqual(expected);
            expect(await service.listPlugins()).toMatchObject([
              { id, enabled, status: enabled ? "running" : "disabled", installation: expected },
            ]);
          } finally {
            await rename(`${repository}-offline`, repository);
          }
          await service.stopAllPlugins();
          service = open();
          await service.start();
          await runGitCommand(["checkout", "-b", "new-default"], { cwd: repository });
          await writeFile(path.join(repository, pluginPath, "revision.txt"), "new default");
          for (const args of [
            ["add", "."],
            [
              "-c",
              "user.name=Test",
              "-c",
              "user.email=test@example.test",
              "commit",
              "-m",
              "update",
            ],
          ])
            await runGitCommand(args, { cwd: repository });
          const latest = (
            await runGitCommand(["rev-parse", "HEAD"], { cwd: repository })
          ).stdout.trim();
          const [preview] = await service.previewUpdates({ pluginId: id });
          expect(preview).toMatchObject({
            outcome: "update",
            current: expected,
            target: { kind: "git", commit: latest },
          });
          const [updated] = await service.applyUpdates([preview!.proposal!]);
          expect(
            updated,
            updated?.outcome === "error" ? `applyUpdates error: ${updated.error}` : undefined,
          ).toMatchObject({
            outcome: "updated",
            plugin: {
              id,
              enabled,
              status: enabled ? "running" : "disabled",
              installation: { identity: expected.identity, currentRevision: latest },
            },
          });
          await expect(stat(legacyRoot)).rejects.toMatchObject({ code: "ENOENT" });
          expect(await readFile(settingsFile, "utf8")).toBe(savedSettings);
          await service.disablePlugin(id);
          await service.enablePlugin(id);
          expect(await service.reloadPlugin(id)).toMatchObject({ status: "running" });
          expect(
            (await service.invokePluginRpc(id, "settings.preferences.read", {}, testOwnerCaller))
              .output,
          ).toMatchObject({
            status: "ready",
            values: { message: "keep my settings" },
          });
          await service.removePlugin(id);
          await expect(stat(path.join(home, "plugins", id))).rejects.toMatchObject({
            code: "ENOENT",
          });
          expect(await stat(repository)).toBeDefined();
          const sources = new ManagedPluginSources(home);
          // A record cannot confer ownership on another plugin's tree or a malformed version name.
          sources.commit(id, { kind: "git", remote });
          for (const outside of [
            path.join(home, "plugins", "other", path.basename(legacyRoot), "checkout"),
            path.join(home, "plugins", id, "f".repeat(36), "checkout"),
            path.join(home, "plugins", id, `${initial.slice(0, 12)}-invalid`, "checkout"),
          ])
            await expect(sources.describe(id, outside)).rejects.toThrow(
              "outside its managed installation",
            );
        } finally {
          await service.stopAllPlugins();
        }
      },
      60_000,
    );
  });

  describe("a Git update whose build command fails", () => {
    let home: string;
    let service: PluginService;
    let installedPath: string;
    let installedCommit: string | undefined;

    // Prepare the installed revision and its broken update before the update deadline.
    beforeEach(async () => {
      home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
      roots.push(home);
      const repository = await mkdtemp(path.join(tmpdir(), "paseo-plugin-repository-"));
      roots.push(repository);
      await runGitCommand(["init", "-b", "main"], { cwd: repository });
      await runGitCommand(["config", "user.name", "Paseo Tests"], { cwd: repository });
      await runGitCommand(["config", "user.email", "paseo@example.test"], { cwd: repository });
      await writeFile(
        path.join(repository, "paseo-plugin.json"),
        JSON.stringify({ id: "git-update" }),
      );
      await writeFile(
        path.join(repository, "index.server.ts"),
        "export default function contribute(plugin: unknown) { void plugin; return () => undefined; }",
      );
      await runGitCommand(["add", "-A"], { cwd: repository });
      await runGitCommand(["commit", "-m", "initial"], { cwd: repository });

      const store = createStore(home);
      service = bindTestSessionHost(
        createPluginTestServiceForStore({
          home,
          store,
          managedSources: new ManagedPluginSources(home),
        }),
      );
      await service.start();
      const installed = await service.installSource({ source: pathToFileURL(repository).href });
      installedPath = installed.path;
      installedCommit = installed.commit;

      await writeFile(
        path.join(repository, "paseo-plugin.json"),
        JSON.stringify({
          id: "git-update",
          build: [
            [process.execPath, "-e", 'process.stderr.write("build exploded") ; process.exit(1)'],
          ],
        }),
      );
      await writeFile(
        path.join(repository, "index.server.ts"),
        'export default function contribute(plugin: unknown) { void plugin; throw new Error("broken update"); }',
      );
      await runGitCommand(["add", "-A"], { cwd: repository });
      await runGitCommand(["commit", "-m", "broken update"], { cwd: repository });
    });

    afterEach(async () => {
      await service?.stopAllPlugins();
    });

    it("keeps the running commit when a Git update build command fails", async () => {
      expect(await applyReviewedUpdate(service, "git-update")).toMatchObject([
        { outcome: "error", error: expect.stringContaining("build exploded") },
      ]);
      expect(await readdir(path.join(home, "plugins", ".staging"))).toEqual([]);
      expect(service.catalog()).toEqual([
        expect.objectContaining({ id: "git-update", clientBundle: expect.any(String) }),
      ]);
      expect(await service.listPlugins()).toMatchObject([
        expect.objectContaining({
          id: "git-update",
          path: installedPath,
          commit: installedCommit,
          status: "running",
        }),
      ]);
    }, 30_000);
  });

  it("runs Git build commands in staging before validation and activation on install and update", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const repository = await mkdtemp(path.join(tmpdir(), "paseo-plugin-repository-"));
    roots.push(repository);
    await runGitCommand(["init", "-b", "main"], { cwd: repository });
    await runGitCommand(["config", "user.name", "Paseo Tests"], { cwd: repository });
    await runGitCommand(["config", "user.email", "paseo@example.test"], { cwd: repository });
    await writeFile(
      path.join(repository, "paseo-plugin.json"),
      JSON.stringify({
        id: "prepared-git-plugin",
        build: [
          [
            process.execPath,
            "-e",
            'require("node:fs").writeFileSync(process.argv[1], "prepared")',
            "build-marker;touch shell-injection",
          ],
        ],
      }),
    );
    await writeFile(path.join(repository, "index.server.ts"), "export default () => () => {};\n");
    await runGitCommand(["add", "-A"], { cwd: repository });
    await runGitCommand(["commit", "-m", "initial"], { cwd: repository });

    const events: string[] = [];
    const running = new Set<string>();
    const runtime: TestPluginRuntime = {
      ...emptyUsageRuntime,
      catalog: () => [...running].map((id) => ({ id, clientBundle: "bundle" })),
      getLogs: () => [],
      clearLogs: () => undefined,
      validatePlugin: async (directory) => {
        events.push(
          `validate:${await readFile(path.join(directory, "build-marker;touch shell-injection"), "utf8")}`,
        );
      },
      startPlugin: async (pluginId) => {
        events.push("start");
        running.add(pluginId);
      },
      stopPluginById: async (pluginId) => running.delete(pluginId),
      stopAll: async () => running.clear(),
      subscribe: () => () => undefined,
      bindPaseoSessionHost: () => undefined,
    };
    const service = createService(
      home,
      {},
      {
        runtime,
        managedSources: new ManagedPluginSources(home),
      },
    );
    await service.start();

    const installed = await service.installSource({ source: pathToFileURL(repository).href });

    expect(events).toEqual(["validate:prepared", "start"]);
    await expect(stat(path.join(installed.path, "shell-injection"))).rejects.toThrow();

    await writeFile(
      path.join(repository, "paseo-plugin.json"),
      JSON.stringify({
        id: "prepared-git-plugin",
        build: [
          [
            process.execPath,
            "-e",
            'require("node:fs").writeFileSync("build-marker;touch shell-injection", "updated")',
          ],
        ],
      }),
    );
    await runGitCommand(["add", "-A"], { cwd: repository });
    await runGitCommand(["commit", "-m", "prepared update"], { cwd: repository });

    await expect(applyReviewedUpdate(service, "prepared-git-plugin")).resolves.toEqual([
      expect.objectContaining({ id: "prepared-git-plugin", outcome: "updated" }),
    ]);
    expect(events).toEqual(["validate:prepared", "start", "validate:updated", "start"]);
    await service.stopAllPlugins();
  }, 30_000);

  it("activates an update when the enabled plugin previously failed to start", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const repository = await mkdtemp(path.join(tmpdir(), "paseo-plugin-repository-"));
    roots.push(repository);
    await runGitCommand(["init", "-b", "main"], { cwd: repository });
    await runGitCommand(["config", "user.name", "Paseo Tests"], { cwd: repository });
    await runGitCommand(["config", "user.email", "paseo@example.test"], { cwd: repository });
    await writeFile(
      path.join(repository, "paseo-plugin.json"),
      JSON.stringify({ id: "failed-update" }),
    );
    await writeFile(path.join(repository, "index.server.ts"), "export default () => () => {};\n");
    await runGitCommand(["add", "-A"], { cwd: repository });
    await runGitCommand(["commit", "-m", "initial"], { cwd: repository });

    const managedSources = new ManagedPluginSources(home);
    let initial = await managedSources.prepareInstall({
      source: pathToFileURL(repository).href,
    });
    initial = await managedSources.place("failed-update", initial);
    managedSources.commit("failed-update", initial.record);

    const running = new Set<string>();
    const starts: string[] = [];
    let failNextStart = true;
    const runtime: TestPluginRuntime = {
      ...emptyUsageRuntime,
      catalog: () => [...running].map((id) => ({ id, clientBundle: "bundle" })),
      getLogs: () => [],
      clearLogs: () => undefined,
      validatePlugin: async () => undefined,
      startPlugin: async (pluginId, sourcePath, canPublish) => {
        starts.push(sourcePath);
        if (failNextStart) {
          failNextStart = false;
          throw new Error("initial start failed");
        }
        if (canPublish()) running.add(pluginId);
      },
      stopPluginById: async (pluginId) => running.delete(pluginId),
      stopAll: async () => running.clear(),
      subscribe: () => () => undefined,
      bindPaseoSessionHost: () => undefined,
    };
    const store = createStore(home, {
      "failed-update": { source: "directory", path: initial.directory, enabled: true },
    });
    const service = createPluginTestServiceForStore({ home, store, runtime, managedSources });
    await service.start();
    expect(await service.listPlugins()).toMatchObject([
      expect.objectContaining({ id: "failed-update", status: "failed" }),
    ]);

    await writeFile(
      path.join(repository, "index.server.ts"),
      "export default () => () => { new Date(); };\n",
    );
    await runGitCommand(["add", "-A"], { cwd: repository });
    await runGitCommand(["commit", "-m", "fixed"], { cwd: repository });

    await expect(applyReviewedUpdate(service, "failed-update")).resolves.toEqual([
      expect.objectContaining({ id: "failed-update", outcome: "updated" }),
    ]);
    expect(starts).toHaveLength(2);
    expect(starts[1]).not.toBe(initial.directory);
    expect(await service.listPlugins()).toMatchObject([
      expect.objectContaining({ id: "failed-update", path: starts[1], status: "running" }),
    ]);
    await service.stopAllPlugins();
  }, 30_000);

  describe.each([false, true])(
    "failed update recovery with restoration failure=%s",
    (failRestore) => {
      let home: string;
      let service: PluginService;
      let installed: Awaited<ReturnType<PluginService["installSource"]>>;

      // Installing the prior revision and publishing an update have their own fixture budget.
      beforeEach(async () => {
        home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-recovery-"));
        roots.push(home);
        const repository = await createPlugin("recovery", "export default () => () => {};\n");
        for (const args of [
          ["init", "-b", "main"],
          ["add", "."],
          ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "initial"],
        ])
          await runGitCommand(args, { cwd: repository });
        const running = new Set<string>();
        let starts = 0;
        const runtime: TestPluginRuntime = {
          ...emptyUsageRuntime,
          catalog: () => {
            const entries = [];
            for (const id of running) entries.push({ id, clientBundle: "bundle" });
            return entries;
          },
          getLogs: () => [],
          clearLogs: () => undefined,
          validatePlugin: async () => undefined,
          startPlugin: async (id) => {
            starts++;
            if (starts === 2) throw new Error("candidate activation failed");
            if (starts === 3 && failRestore) throw new Error("prior activation failed");
            running.add(id);
          },
          stopPluginById: async (id) => running.delete(id),
          stopAll: async () => running.clear(),
          subscribe: () => () => undefined,
          bindPaseoSessionHost: () => undefined,
        };
        service = createService(
          home,
          {},
          { runtime, managedSources: new ManagedPluginSources(home) },
        );
        await service.start();
        installed = await service.installSource({ source: pathToFileURL(repository).href });
        await writeFile(path.join(repository, "revision.txt"), "new");
        for (const args of [
          ["add", "."],
          ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "update"],
        ])
          await runGitCommand(args, { cwd: repository });
      });

      afterEach(async () => {
        await service?.stopAllPlugins();
      });

      it("cleans the failed update and preserves the prior installation", async () => {
        const result = await applyReviewedUpdate(service, "recovery");
        expect(result).toMatchObject([
          {
            outcome: "error",
            error: expect.stringContaining(
              failRestore ? "restoring previous plugin also failed" : "candidate activation failed",
            ),
          },
        ]);
        expect(await service.listPlugins()).toMatchObject([
          {
            path: installed.path,
            enabled: true,
            status: failRestore ? "failed" : "running",
            installation: installed.installation,
          },
        ]);
        expect(await readdir(path.join(home, "plugins", "recovery"))).toEqual([
          path.basename(path.dirname(installed.path)),
        ]);
        expect(await readdir(path.join(home, "plugins", ".staging"))).toEqual([]);
      }, 30_000);
    },
  );

  it("disables and removes a plugin without touching its source directory", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const cleanupFile = path.join(home, "cleanup.txt");
    const directory = await createPlugin(
      "cleanup-plugin",
      `import { writeFileSync } from "node:fs";
export default function contribute(plugin: unknown) {
  void plugin;
  return () => writeFileSync(${JSON.stringify(cleanupFile)}, "cleaned");
}`,
    );
    const store = createStore(home);
    const service = bindTestSessionHost(createPluginTestServiceForStore({ home, store }));
    await service.start();
    await service.installDirectory({ path: directory });

    await expect(service.disablePlugin("cleanup-plugin")).resolves.toMatchObject({
      status: "disabled",
    });
    expect(await readFile(cleanupFile, "utf8")).toBe("cleaned");
    await service.removePlugin("cleanup-plugin");

    expect(await service.listPlugins()).toMatchObject([]);
    await expect(stat(directory)).resolves.toMatchObject({});
    await service.stopAllPlugins();
  }, 20_000);

  it("detaches every plugin synchronously when the global switch turns off and recovers", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const first = await createPlugin(
      "first",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const second = await createPlugin(
      "second",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    // Hold cleanup open so synchronous detach and queued recovery are tested
    // independently of compiler/process startup speed on the runner.
    let finishCleanup = () => undefined;
    const cleanup = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const running = new Set<string>();
    const runtime: TestPluginRuntime = {
      ...emptyUsageRuntime,
      catalog: () => [...running].map((id) => ({ id, clientBundle: "bundle" })),
      invokeWithPermissions: async (pluginId) => {
        if (!running.has(pluginId)) throw new Error(`Plugin is not available: ${pluginId}`);
        return { output: pluginId, requiredPermissions: [] };
      },
      getLogs: () => [],
      clearLogs: () => undefined,
      startPlugin: async (pluginId, _path, canPublish) => {
        if (!canPublish()) throw new Error(`Plugin start cancelled: ${pluginId}`);
        running.add(pluginId);
      },
      stopPluginById: async (pluginId) => {
        const existed = running.delete(pluginId);
        await cleanup;
        return existed;
      },
      stopAll: async () => running.clear(),
      subscribe: () => () => undefined,
      bindPaseoSessionHost: () => undefined,
    };
    const store = createStore(home);
    const service = bindTestSessionHost(createPluginTestServiceForStore({ home, store, runtime }));
    try {
      await service.start();
      await service.installDirectory({ path: first });
      await service.installDirectory({ path: second });
      expect(catalogIds(service)).toEqual(["first", "second"]);
      await store.patch({ pluginsEnabled: false });

      expect(service.catalog()).toEqual([]);
      await expect(
        service.invokePluginRpc("second", "anything", {}, testOwnerCaller),
      ).rejects.toThrow("Plugin is not available");
      await store.patch({ pluginsEnabled: true });
      expect(service.catalog()).toEqual([]);
      finishCleanup();
      // Observe recovery itself. Reloading here restarts a healthy plugin and
      // would also conceal a failure to restart it after the global enable.
      await expect
        .poll(() => service.listPlugins(), { timeout: 10_000 })
        .toMatchObject([
          { id: "first", status: "running" },
          { id: "second", status: "running" },
        ]);
    } finally {
      finishCleanup();
      await service.stopAllPlugins();
    }
  }, 20_000);

  it("does not publish an in-flight start after a later global disable", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const store = createStore(home, {
      slow: { source: "directory", path: "/plugins/slow", enabled: true },
    });
    await store.patch({ pluginsEnabled: false });
    const paused = createPausedRuntime();
    const service = createPluginTestServiceForStore({ home, store, runtime: paused.runtime });
    await service.start();

    await store.patch({ pluginsEnabled: true });
    await paused.started;
    await store.patch({ pluginsEnabled: false });
    paused.releaseStart();
    await service.stopAllPlugins();

    expect(service.catalog()).toEqual([]);
    expect(await service.listPlugins()).toMatchObject([
      { id: "slow", path: "/plugins/slow", enabled: true, status: "disabled" },
    ]);
  });

  it("persists overlapping enable and disable without losing either source mutation", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const store = createStore(home, {
      a: { source: "directory", path: "/plugins/a", enabled: false },
      b: { source: "directory", path: "/plugins/b", enabled: true },
    });
    const paused = createPluginSelectivePausedRuntime("unused");
    const service = createPluginTestServiceForStore({ home, store, runtime: paused.runtime });
    await service.start();
    await Promise.all([service.enablePlugin("a"), service.disablePlugin("b")]);
    expect(store.get().plugins).toEqual({
      a: { source: "directory", path: "/plugins/a", enabled: true },
      b: { source: "directory", path: "/plugins/b", enabled: false },
    });
    await service.stopAllPlugins();
  });

  it("clears a failed disable intent so the previous enabled state can publish", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const store = createStore(home, {
      slow: { source: "directory", path: "/plugins/slow", enabled: false },
    });
    const paused = createPausedRuntime();
    const service = createPluginTestServiceForStore({ home, store, runtime: paused.runtime });
    await service.start();
    const enabling = service.enablePlugin("slow");
    await paused.started;
    await writeFile(path.join(home, "config.json"), "invalid JSON");
    await expect(service.disablePlugin("slow")).rejects.toThrow("Invalid JSON");
    paused.releaseStart();
    await expect(enabling).resolves.toMatchObject({ enabled: true, status: "running" });
    expect(service.catalog()).toEqual([{ id: "slow", clientBundle: "bundle" }]);
    await service.stopAllPlugins();
  });

  it("does not publish an in-flight enable after a later plugin disable", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const store = createStore(home, {
      slow: { source: "directory", path: "/plugins/slow", enabled: false },
    });
    const paused = createPausedRuntime();
    const service = createPluginTestServiceForStore({ home, store, runtime: paused.runtime });
    await service.start();

    const enabling = expect(service.enablePlugin("slow")).rejects.toThrow(
      "Plugin start cancelled: slow",
    );
    await paused.started;
    const disabling = service.disablePlugin("slow");
    paused.releaseStart();

    await enabling;
    await expect(disabling).resolves.toMatchObject({ status: "disabled" });
    expect(service.catalog()).toEqual([]);
  });

  it("keeps a later disable authoritative over an enable waiting behind another plugin", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const store = createStore(home, {
      occupier: { source: "directory", path: "/plugins/occupier", enabled: false },
      slow: { source: "directory", path: "/plugins/slow", enabled: false },
    });
    const paused = createPluginSelectivePausedRuntime("occupier");
    const service = createPluginTestServiceForStore({ home, store, runtime: paused.runtime });
    await service.start();

    const occupying = service.enablePlugin("occupier");
    await paused.started;
    const enabling = service.enablePlugin("slow");
    const disabling = service.disablePlugin("slow");
    paused.releaseStart();

    await occupying;
    await expect(enabling).resolves.toMatchObject({
      id: "slow",
      enabled: false,
      status: "disabled",
    });
    await expect(disabling).resolves.toMatchObject({
      id: "slow",
      enabled: false,
      status: "disabled",
    });
    expect(paused.starts).toEqual(["occupier"]);
    expect(service.catalog()).toEqual([{ id: "occupier", clientBundle: "bundle" }]);
  });

  it("notifies exactly once after successful and failed configured installs", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const successful = await createPlugin(
      "successful-install",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const failed = await createPlugin(
      "failed-install",
      `export default function contribute(plugin: unknown) { void plugin; throw new Error("startup exploded"); }`,
    );
    const service = createService(home);
    const events: string[] = [];
    service.subscribe((pluginId) => events.push(pluginId));
    await service.start();

    await service.installDirectory({ path: successful });
    expect(events).toEqual(["successful-install"]);

    events.length = 0;
    await expect(service.installDirectory({ path: failed })).rejects.toThrow("startup exploded");
    expect(events).toEqual(["failed-install"]);
    await service.stopAllPlugins();
  });

  it("reports invalid manifests, missing entries, and startup failures", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const invalid = await createPlugin("valid-before-corruption", "export default () => () => {};");
    await writeFile(path.join(invalid, "paseo-plugin.json"), JSON.stringify({}));
    const missingEntry = await createPlugin("missing-entry", "export default () => () => {};");
    await rm(path.join(missingEntry, "index.server.ts"));
    const legacy = await createPlugin("legacy-plugin", "export default () => () => {};");
    await rm(path.join(legacy, "index.server.ts"));
    await writeFile(path.join(legacy, "index.ts"), "export default () => () => {};");
    const startupFailure = await createPlugin(
      "startup-failure",
      `export default function contribute(plugin: unknown) { void plugin; throw new Error("startup exploded"); }`,
    );
    const service = createService(home);
    await service.start();

    await expect(service.installDirectory({ path: invalid })).rejects.toThrow();
    await expect(service.installDirectory({ path: missingEntry })).rejects.toThrow(
      "Plugin entry points are missing",
    );
    await expect(service.installDirectory({ path: legacy })).rejects.toThrow(
      "This plugin was made for an older version of Paseo and cannot run on Paseo v0.8. Ask its author to update it. Plugin authors can follow the migration guide: https://paseo.sh/docs/plugins/migration",
    );
    await expect(service.installDirectory({ path: startupFailure })).rejects.toThrow(
      "startup exploded",
    );
    expect(await service.listPlugins()).toMatchObject([
      expect.objectContaining({
        id: "legacy-plugin",
        status: "failed",
        error:
          "This plugin was made for an older version of Paseo and cannot run on Paseo v0.8. Ask its author to update it. Plugin authors can follow the migration guide: https://paseo.sh/docs/plugins/migration",
      }),
      expect.objectContaining({
        id: "missing-entry",
        status: "failed",
        error: expect.stringContaining("Plugin entry points are missing"),
      }),
      expect.objectContaining({
        id: "startup-failure",
        status: "failed",
        error: "startup exploded",
      }),
    ]);
    await service.stopAllPlugins();
  });

  it("contains cleanup errors and invokes server cleanup once per stopped installation", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    const cleanupFile = path.join(home, "cleanups.txt");
    const directory = await createPlugin(
      "cleanup-count",
      `import { appendFileSync } from "node:fs";
export default function contribute(plugin: unknown) {
  void plugin;
  return () => {
    appendFileSync(${JSON.stringify(cleanupFile)}, "cleanup\\n");
    throw new Error("cleanup exploded");
  };
}`,
    );
    const service = createService(home);
    await service.start();
    await service.installDirectory({ path: directory });
    await service.reloadPlugin("cleanup-count");
    await service.disablePlugin("cleanup-count");
    await service.enablePlugin("cleanup-count");
    await service.removePlugin("cleanup-count");
    await service.installDirectory({ path: directory });
    await service.stopAllPlugins();

    expect((await readFile(cleanupFile, "utf8")).trim().split("\n")).toHaveLength(4);
  });
});

describe("PluginService registry source resolution", () => {
  let home: string;
  let owner: string;
  let source: string;
  let repository: string;
  let revision: string;

  // Prepare the real Git fixture before the install deadline starts. On Windows,
  // these four Git launches can consume much of the test’s 30-second budget.
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    owner = path.join(process.cwd(), `registry-shadow-${randomUUID()}`);
    await mkdir(owner);
    roots.push(home, owner);
    source = `${path.basename(owner)}/example`;
    repository = await createPlugin("registry-example", "export default () => () => {};\n");
    await mkdir(path.join(owner, "example"));
    await cp(repository, path.join(owner, "example"), { recursive: true });
    await runGitCommand(["init", "-b", "main"], { cwd: repository });
    await runGitCommand(["add", "-A"], { cwd: repository });
    await runGitCommand(
      [
        "-c",
        "user.name=Paseo Tests",
        "-c",
        "user.email=paseo@example.test",
        "commit",
        "-m",
        "fixture",
      ],
      { cwd: repository },
    );
    const { stdout } = await runGitCommand(["rev-parse", "HEAD"], { cwd: repository });
    revision = stdout.trim();
  });

  it("resolves a bare registry id even when a matching directory exists in the daemon cwd", async () => {
    const requests: Array<string | undefined> = [];
    const server = createServer((request, response) => {
      requests.push(request.url);
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({
          id: source,
          name: "Example",
          description: "Test",
          categories: [],
          author: { github: path.basename(owner) },
          repository: { url: "https://github.com/fixture/example" },
          artifact: {
            kind: "git",
            remote: pathToFileURL(repository).href,
            commit: revision,
            pluginPath: ".",
          },
          media: [],
          submittedAt: "2026-10-03",
          reviewedAt: "2026-10-03",
          updatedAt: "2026-10-03",
          publishedAt: "2026-10-03",
          readme: "# Test",
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing registry address");
    const url = `http://127.0.0.1:${address.port}`;
    const store = createStore(home);
    await store.patch({ pluginsEnabled: false });
    const service = bindTestSessionHost(
      createPluginTestServiceForStore({
        home,
        store,
        managedSources: new ManagedPluginSources(home, { defaultUrl: url }),
      }),
    );
    try {
      await service.start();
      await expect(service.installSource({ source })).resolves.toMatchObject({
        id: "registry-example",
        status: "disabled",
        installation: {
          identity: { kind: "git", registry: { url, id: source } },
          currentRevision: revision,
        },
      });
      expect(requests).toEqual([`/plugins/${source}.json`]);
      await expect(
        service.installSource({ source: `./${source}`, id: "local-example" }),
      ).resolves.toMatchObject({
        installation: { identity: { kind: "directory", path: path.join(owner, "example") } },
      });
      expect(requests).toEqual([`/plugins/${source}.json`]);
    } finally {
      await service.stopAllPlugins();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);
});

describe("npm plugin installation", () => {
  let registry: Awaited<ReturnType<typeof startNpmRegistry>>;

  // Give real npm fixture construction its own setup budget so it does not consume
  // the installation journey on Windows.
  beforeAll(async () => {
    const packages = npmPluginPackages();
    const fixture = packages[1];
    packages.push({ ...fixture, version: "2.0.0", tags: ["future"] });
    const failures: Array<[string, Record<string, string>]> = [
      ["bad-manifest", { "paseo-plugin.json": "{}" }],
      [
        "bad-build",
        {
          "paseo-plugin.json": JSON.stringify({
            id: "bad-build",
            requirements: { paseo: ">=0.4.0" },
            build: [[process.execPath, "-e", "throw new Error('preparation failed')"]],
          }),
        },
      ],
      [
        "bad-requirements",
        {
          "paseo-plugin.json": JSON.stringify({
            id: "bad-requirements",
            requirements: { paseo: ">=999.0.0" },
          }),
        },
      ],
      ["bad-code", { "index.server.ts": "invalid syntax !!!" }],
      [
        "bad-activation",
        { "index.server.ts": "export default () => { throw new Error('activation failed'); };" },
      ],
    ];
    const failedPackages = [];
    for (const [name, overrides] of failures) {
      failedPackages.push({ ...fixture, name, files: { ...fixture.files, ...overrides } });
    }
    registry = await startNpmRegistry([
      ...packages,
      {
        name: "paseo-prepared-plugin",
        version: "1.0.0",
        dependencies: { "paseo-fixture-dependency": "1.0.0" },
        scripts: { postinstall: "node -e \"throw new Error('npm lifecycle must not run')\"" },
        files: {
          "nested/paseo-plugin.json": JSON.stringify({
            id: "prepared",
            requirements: { paseo: ">=0.4.0" },
            build: [
              [
                process.execPath,
                "-e",
                "require('node:fs').mkdirSync('server'); require('node:fs').writeFileSync('server/generated.js', 'export default 42;');",
              ],
            ],
          }),
          "nested/index.server.ts": `import generated from "./server/generated.js";
import dependency from "paseo-fixture-dependency";
import { z } from "zod";
export default function contribute() {
  if (generated !== 42 || z.string().parse(dependency) !== "dependency loaded") throw new Error("Preparation failed");
  return () => {};
}`,
        },
      },
      ...failedPackages,
    ]);
  }, 120_000);

  let home: string;
  let service: PluginService;
  let openService: () => PluginService;
  let previousConfig: string | undefined;
  let previousPath: string | undefined;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "paseo-npm-service-"));
    previousConfig = process.env.npm_config_userconfig;
    previousPath = process.env.PATH;
    process.env.npm_config_userconfig = registry.userconfig;
    const store = createStore(home);
    openService = () =>
      bindTestSessionHost(
        createPluginTestServiceForStore({
          home,
          store,
          daemonVersion: "0.8.0",
          managedSources: new ManagedPluginSources(home),
        }),
      );
    service = openService();
    await service.start();
  });

  afterEach(async () => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousConfig === undefined) delete process.env.npm_config_userconfig;
    else process.env.npm_config_userconfig = previousConfig;
    registry.setTag("paseo-fixture-plugin", "latest", "1.1.0");
    await service.stopAllPlugins();
    await rm(home, { recursive: true, force: true });
  });

  afterAll(async () => {
    await registry?.close();
  });

  it("preserves dependencies and metadata, and reloads without npm", async () => {
    const installed = await service.installSource({ source: "npm:paseo-fixture-plugin@^1.0.0" });
    expect(installed).toMatchObject({
      id: "npm-review",
      status: "running",
      installation: {
        identity: { kind: "npm", packageName: "paseo-fixture-plugin", pluginPath: "." },
        currentRevision: "1.1.0",
      },
    });
    expect(installed.commit).toBeUndefined();
    expect(installed.remote).toBeUndefined();
    expect(
      service
        .getLogs("npm-review")
        .map((entry) => entry.message)
        .join("\n"),
    ).toContain("dependency loaded");
    const installRoot = path.dirname(path.dirname(installed.path));
    expect(
      JSON.parse(await readFile(path.join(home, "plugins", "sources.json"), "utf8"))["npm-review"],
    ).toEqual({ kind: "npm" });
    expect(
      JSON.parse(await readFile(path.join(installRoot, "package-lock.json"), "utf8")).packages[
        "node_modules/paseo-fixture-dependency"
      ].version,
    ).toBe("1.0.0");
    expect(
      await service.installSource({ source: "npm:@paseo-fixture/review", id: "scoped" }),
    ).toMatchObject({
      id: "scoped",
      status: "running",
      installation: { currentRevision: "2.0.0" },
    });
    expect(registry.requests).not.toContain("/@getpaseo/plugin");
    await expect(service.installSource({ source: "npm:paseo-fixture-plugin" })).rejects.toThrow(
      "already configured",
    );
    expect(await readdir(path.join(home, "plugins", ".staging"))).toEqual([]);
    await service.disablePlugin("scoped");
    await service.stopAllPlugins();
    const recordsPath = path.join(home, "plugins", "sources.json");
    const oldRecords = JSON.parse(await readFile(recordsPath, "utf8"));
    Object.assign(oldRecords["npm-review"], {
      requestedSpec: "0.0.1",
      version: "0.0.1",
      packageName: "obsolete",
      installRoot: "/obsolete",
      integrity: "obsolete",
    });
    await writeFile(recordsPath, JSON.stringify(oldRecords));
    process.env.PATH = path.join(home, "no-executables");
    service = openService();
    await service.start();
    expect(await service.listPlugins()).toMatchObject(
      expect.arrayContaining([
        expect.objectContaining({
          id: "npm-review",
          status: "running",
          installation: installed.installation,
        }),
        expect.objectContaining({ id: "scoped", enabled: false, status: "disabled" }),
      ]),
    );
    expect(await service.reloadPlugin("npm-review")).toMatchObject({
      status: "running",
      installation: installed.installation,
    });
    await expect(
      service.installSource({ source: "npm:paseo-fixture-plugin", id: "missing-npm" }),
    ).rejects.toThrow("npm is required on the daemon host");
    expect(await readdir(path.join(home, "plugins", ".staging"))).toEqual([]);
    const packagePath = path.join(installed.path, "package.json");
    const packageJson = await readFile(packagePath, "utf8");
    await writeFile(packagePath, JSON.stringify({ ...JSON.parse(packageJson), version: "99.0.0" }));
    const corrupt = (await service.listPlugins()).find((plugin) => plugin.id === "npm-review")!;
    expect(corrupt.status).toBe("running");
    expect(corrupt.installation).toEqual({ identity: installed.installation!.identity });
    expect((await service.previewUpdates({ pluginId: "npm-review" }))[0]).toMatchObject({
      outcome: "error",
      error: expect.stringContaining("Installed revision is unavailable"),
    });
    expect(await service.reloadPlugin("npm-review")).toMatchObject({ status: "running" });
    await writeFile(packagePath, packageJson);
    await service.removePlugin("npm-review");
    await expect(stat(installRoot)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      JSON.parse(await readFile(path.join(home, "plugins", "sources.json"), "utf8"))["npm-review"],
    ).toBeUndefined();
  }, 120_000);

  it("applies reviewed npm updates and downgrades", async () => {
    expect(
      await service.installSource({ source: "npm:paseo-fixture-plugin@1.0.0", id: "exact" }),
    ).toMatchObject({
      id: "exact",
      status: "running",
      installation: { currentRevision: "1.0.0" },
    });
    const [preview] = await service.previewUpdates({ pluginId: "exact" });
    expect(preview).toMatchObject({
      outcome: "update",
      current: { currentRevision: "1.0.0" },
      target: { version: "1.1.0" },
    });
    const before = (await service.listPlugins()).find((item) => item.id === "exact")!;
    await service.disablePlugin("exact");
    registry.setTag("paseo-fixture-plugin", "latest", "2.0.0");
    const results = await service.applyUpdates([
      { ...preview!.proposal!, id: "missing-plugin" },
      preview!.proposal!,
    ]);
    expect(results).toMatchObject([
      { outcome: "error" },
      {
        outcome: "updated",
        plugin: { enabled: false, installation: { currentRevision: "1.1.0" } },
      },
    ]);
    expect(results[1]?.plugin?.installation?.identity).toEqual(before.installation?.identity);
    registry.setTag("paseo-fixture-plugin", "latest", "1.1.0");
    expect(await service.applyUpdates([preview!.proposal!])).toMatchObject([
      { outcome: "error", error: expect.stringContaining("changed since review") },
    ]);
    await service.enablePlugin("exact");
    const [future] = await service.previewUpdates({
      pluginId: "exact",
      target: { kind: "npm", version: "future" },
    });
    expect(await service.applyUpdates([future!.proposal!])).toMatchObject([
      { outcome: "updated", plugin: { installation: { currentRevision: "2.0.0" } } },
    ]);
    const [newer] = await service.previewUpdates({ pluginId: "exact" });
    expect(newer).toMatchObject({
      outcome: "installed-newer",
      current: { currentRevision: "2.0.0" },
      target: { version: "1.1.0" },
    });
    expect(newer?.proposal).toBeUndefined();
    const [downgrade] = await service.previewUpdates({
      pluginId: "exact",
      target: { kind: "npm", version: "1.0.0" },
    });
    const wrongArtifact = {
      ...downgrade!.proposal!,
      target: { ...downgrade!.proposal!.target, integrity: "sha512-invalid" },
    };
    expect(await service.applyUpdates([wrongArtifact])).toMatchObject([{ outcome: "error" }]);
    expect(await service.applyUpdates([downgrade!.proposal!])).toMatchObject([
      { outcome: "updated", plugin: { installation: { currentRevision: "1.0.0" } } },
    ]);
    expect((await service.previewUpdates({ pluginId: "exact" }))[0]?.outcome).toBe("update");
    await expect(service.updateSources("exact")).rejects.toThrow("Update the client");
  }, 120_000);

  it("prepares npm plugins and cleans up rejected installations", async () => {
    expect(
      await service.installSource({ source: "paseo-fixture-plugin@stable", id: "tag" }),
    ).toMatchObject({
      id: "tag",
      status: "running",
      installation: { currentRevision: "1.0.0" },
    });
    const prepared = await service.installSource({
      source: "npm:paseo-prepared-plugin@1.0.0:nested",
    });
    expect(prepared).toMatchObject({ id: "prepared", status: "running" });
    expect(await readFile(path.join(prepared.path, "server/generated.js"), "utf8")).toBe(
      "export default 42;",
    );
    expect(prepared.installation).toMatchObject({ identity: { pluginPath: "nested" } });
    await service.removePlugin("prepared");
    await expect(service.installSource({ source: "npm:missing-plugin" })).rejects.toThrow();
    await expect(
      service.installSource({ source: "npm:paseo-fixture-plugin", ref: "main" }),
    ).rejects.toThrow("--ref is only valid for Git");
    expect(await readdir(path.join(home, "plugins", ".staging"))).toEqual([]);
    for (const name of [
      "bad-manifest",
      "bad-build",
      "bad-requirements",
      "bad-code",
      "bad-activation",
    ]) {
      await expect(service.installSource({ source: `npm:${name}`, id: name })).rejects.toThrow();
      expect((await service.listPlugins()).map((plugin) => plugin.id)).toEqual(["tag"]);
      expect(await readdir(path.join(home, "plugins", ".staging"))).toEqual([]);
    }
  }, 120_000);
});

describe("PluginService required plugin concurrency", () => {
  it("blocks before and openSession while a required plugin reloads, and fails closed if reload fails", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-req-reload-gate-"));
    roots.push(home);
    const store = createStore(home, {
      guard: { source: "directory", path: "/plugins/guard", enabled: true, required: true },
    });
    const running = new Set<string>();
    let releaseSecondStart: (() => void) | null = null;
    let startCount = 0;
    let shouldFailStart = false;
    const beforeSeenRunning: boolean[] = [];
    const openSeenRunning: boolean[] = [];
    const failures: Array<{ pluginId: string; reason: string }> = [];

    const runtime: TestPluginRuntime = {
      ...emptyUsageRuntime,
      catalog: () => [...running].map((id) => ({ id, clientBundle: "bundle" })),
      getLogs: () => [],
      clearLogs: () => undefined,
      startPlugin: async (pluginId, _path, canPublish) => {
        startCount += 1;
        if (startCount >= 2) {
          await new Promise<void>((resolve) => {
            releaseSecondStart = resolve;
          });
        }
        if (shouldFailStart) throw new Error("boom during reload");
        if (!canPublish()) throw new Error(`Plugin start cancelled: ${pluginId}`);
        running.add(pluginId);
      },
      stopPluginById: async (pluginId) => running.delete(pluginId),
      stopAll: async () => running.clear(),
      subscribe: () => () => undefined,
      bindPaseoSessionHost: () => undefined,
      before: async (_name, request) => {
        beforeSeenRunning.push(running.has("guard"));
        return request;
      },
      sessionAttachments: {
        open: async (request) => {
          openSeenRunning.push(running.has("guard"));
          return { ...request, tools: [], mcpServers: {}, mcpServerOwners: {} };
        },
        launched: () => undefined,
        launchFailed: () => undefined,
        refresh: async () => ({ stale: false }),
        tools: () => [],
        close: () => undefined,
      },
    };

    const service = bindTestSessionHost(
      createPluginTestServiceForStore({
        home,
        store,
        runtime,
        onRequiredPluginFailure: (failure) => failures.push(failure),
      }),
    );
    await service.start();
    expect(running.has("guard")).toBe(true);

    const reloadPromise = service.reloadPlugin("guard");
    await expect.poll(() => releaseSecondStart !== null).toBe(true);
    expect(running.has("guard")).toBe(false);

    const beforePromise = service.before("workspace.create.before", {
      title: "test",
      cwd: home,
    });
    const openPromise = service.openSession({
      agentId: "ag_1",
      provider: "claude",
      cwd: home,
      prompt: "hi",
    });
    await Promise.resolve();
    expect(beforeSeenRunning).toEqual([]);
    expect(openSeenRunning).toEqual([]);

    releaseSecondStart!();
    await reloadPromise;
    await Promise.all([beforePromise, openPromise]);
    expect(beforeSeenRunning).toEqual([true]);
    expect(openSeenRunning).toEqual([true]);

    // If a subsequent reload fails, queued launches must reject fail-closed instead of running unwrapped.
    releaseSecondStart = null;
    shouldFailStart = true;
    const failedReload = service.reloadPlugin("guard");
    await expect.poll(() => releaseSecondStart !== null).toBe(true);
    const blockedBefore = service.before("workspace.create.before", { title: "x", cwd: home });
    releaseSecondStart!();
    await expect(failedReload).rejects.toThrow("boom during reload");
    await expect(blockedBefore).rejects.toThrow("daemon is shutting down");
    expect(failures).toEqual([{ pluginId: "guard", reason: "boom during reload" }]);
    await service.stopAllPlugins();
  });

  it("triggers fail-closed shutdown if a plugin exits while setPluginRequired saves", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-req-save-race-"));
    roots.push(home);
    const store = createStore(home, {
      guard: { source: "directory", path: "/plugins/guard", enabled: true },
    });
    const running = new Set<string>();
    const unexpectedExitListeners = new Set<(pluginId: string, reason: string) => void>();
    const failures: Array<{ pluginId: string; reason: string }> = [];

    const runtime: TestPluginRuntime = {
      ...emptyUsageRuntime,
      catalog: () => [...running].map((id) => ({ id, clientBundle: "bundle" })),
      getLogs: () => [],
      clearLogs: () => undefined,
      startPlugin: async (pluginId, _path, canPublish) => {
        if (!canPublish()) throw new Error(`Plugin start cancelled: ${pluginId}`);
        running.add(pluginId);
      },
      stopPluginById: async (pluginId) => running.delete(pluginId),
      stopAll: async () => running.clear(),
      subscribe: () => () => undefined,
      subscribeUnexpectedExit: (listener) => {
        unexpectedExitListeners.add(listener);
        return () => unexpectedExitListeners.delete(listener);
      },
      bindPaseoSessionHost: () => undefined,
    };

    const service = bindTestSessionHost(
      createPluginTestServiceForStore({
        home,
        store,
        runtime,
        onRequiredPluginFailure: (failure) => failures.push(failure),
      }),
    );
    await service.start();

    // Simulate the child exiting right after the pre-save check, before configStore finishes persisting.
    const originalPatch = store.patch.bind(store);
    let injectedCrash = false;
    store.patch = async (updater) => {
      if (!injectedCrash) {
        injectedCrash = true;
        running.delete("guard");
        for (const listener of unexpectedExitListeners) {
          listener("guard", "exited with code 1");
        }
      }
      return originalPatch(updater);
    };

    await expect(service.setPluginRequired("guard", true)).rejects.toThrow(
      'Required plugin "guard" exited while saving configuration',
    );
    expect(failures).toHaveLength(1);
    expect(failures[0]?.pluginId).toBe("guard");
    await service.stopAllPlugins();
  });

  it("does not trigger fail-closed shutdown when disabling or removing a required plugin during reload", async () => {
    for (const action of ["disable", "remove"] as const) {
      const home = await mkdtemp(path.join(tmpdir(), `paseo-req-reload-${action}-`));
      roots.push(home);
      const store = createStore(home, {
        guard: { source: "directory", path: "/plugins/guard", enabled: true, required: true },
      });
      const running = new Set<string>();
      let releaseSecondStart: (() => void) | null = null;
      let startCount = 0;
      const failures: Array<{ pluginId: string; reason: string }> = [];

      const runtime: TestPluginRuntime = {
        ...emptyUsageRuntime,
        catalog: () => [...running].map((id) => ({ id, clientBundle: "bundle" })),
        getLogs: () => [],
        clearLogs: () => undefined,
        startPlugin: async (pluginId, _path, canPublish) => {
          startCount += 1;
          if (startCount >= 2) {
            await new Promise<void>((resolve) => {
              releaseSecondStart = resolve;
            });
          }
          if (!canPublish()) throw new Error(`Plugin start cancelled: ${pluginId}`);
          running.add(pluginId);
        },
        stopPluginById: async (pluginId) => running.delete(pluginId),
        stopAll: async () => running.clear(),
        subscribe: () => () => undefined,
        bindPaseoSessionHost: () => undefined,
      };

      const service = bindTestSessionHost(
        createPluginTestServiceForStore({
          home,
          store,
          runtime,
          onRequiredPluginFailure: (failure) => failures.push(failure),
        }),
      );
      await service.start();

      const reloadPromise = service.reloadPlugin("guard");
      await expect.poll(() => releaseSecondStart !== null).toBe(true);

      const actionPromise =
        action === "disable" ? service.disablePlugin("guard") : service.removePlugin("guard");
      await expect
        .poll(() =>
          action === "disable"
            ? store.get().plugins?.guard?.enabled === false
            : store.get().plugins?.guard === undefined,
        )
        .toBe(true);

      releaseSecondStart!();
      await expect(reloadPromise).rejects.toThrow("Plugin start cancelled: guard");
      await actionPromise;
      expect(failures).toEqual([]);
      await service.stopAllPlugins();
    }
  });

  it("triggers fail-closed shutdown if a concurrent disable fails to save during reload", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-req-reload-disable-fail-"));
    roots.push(home);
    const store = createStore(home, {
      guard: { source: "directory", path: "/plugins/guard", enabled: true, required: true },
    });
    const running = new Set<string>();
    let releaseSecondStart: (() => void) | null = null;
    let releaseDisableSave: (() => void) | null = null;
    let startCount = 0;
    const failures: Array<{ pluginId: string; reason: string }> = [];

    const runtime: TestPluginRuntime = {
      ...emptyUsageRuntime,
      catalog: () => [...running].map((id) => ({ id, clientBundle: "bundle" })),
      getLogs: () => [],
      clearLogs: () => undefined,
      startPlugin: async (pluginId, _path, canPublish) => {
        startCount += 1;
        if (startCount >= 2) {
          await new Promise<void>((resolve) => {
            releaseSecondStart = resolve;
          });
        }
        if (!canPublish()) throw new Error(`Plugin start cancelled: ${pluginId}`);
        running.add(pluginId);
      },
      stopPluginById: async (pluginId) => running.delete(pluginId),
      stopAll: async () => running.clear(),
      subscribe: () => () => undefined,
      bindPaseoSessionHost: () => undefined,
    };

    const service = bindTestSessionHost(
      createPluginTestServiceForStore({
        home,
        store,
        runtime,
        onRequiredPluginFailure: (failure) => failures.push(failure),
      }),
    );
    await service.start();

    store.patch = async () => {
      await new Promise<void>((resolve) => {
        releaseDisableSave = resolve;
      });
      throw new Error("disk full");
    };

    const reloadPromise = service.reloadPlugin("guard");
    await expect.poll(() => releaseSecondStart !== null).toBe(true);

    const disablePromise = service.disablePlugin("guard");
    await expect.poll(() => releaseDisableSave !== null).toBe(true);

    // Reload sees pending disable and cancels start, then waits for the disable save to settle.
    releaseSecondStart!();
    const blockedBefore = service.before("workspace.create.before", { title: "x", cwd: home });
    await Promise.resolve();
    expect(failures).toEqual([]);

    // When the disable save fails, the required plugin is still configured as required but not running.
    releaseDisableSave!();
    await expect(disablePromise).rejects.toThrow("disk full");
    await expect(reloadPromise).rejects.toThrow("Plugin start cancelled: guard");
    await expect(blockedBefore).rejects.toThrow("daemon is shutting down");
    expect(failures).toEqual([{ pluginId: "guard", reason: "Plugin start cancelled: guard" }]);
    await service.stopAllPlugins();
  });

  async function setupUpdateWithFailedDisableSave(failRestore: boolean) {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-req-update-disable-fail-"));
    const repository = path.join(home, "repo");
    roots.push(home);
    await mkdir(repository, { recursive: true });
    await runGitCommand(["init", "-b", "main"], { cwd: repository });
    await runGitCommand(["config", "user.name", "Paseo Tests"], { cwd: repository });
    await runGitCommand(["config", "user.email", "paseo@example.test"], { cwd: repository });
    await writeFile(path.join(repository, "paseo-plugin.json"), JSON.stringify({ id: "guard" }));
    await writeFile(path.join(repository, "index.server.ts"), "export default () => () => {};\n");
    await runGitCommand(["add", "-A"], { cwd: repository });
    await runGitCommand(["commit", "-m", "initial"], { cwd: repository });

    const managedSources = new ManagedPluginSources(home);
    let initial = await managedSources.prepareInstall({
      source: pathToFileURL(repository).href,
    });
    initial = await managedSources.place("guard", initial);
    managedSources.commit("guard", initial.record);

    const running = new Set<string>();
    const beforeSeenRunning: boolean[] = [];
    const failures: Array<{ pluginId: string; reason: string }> = [];
    let releaseCandidateStart: (() => void) | null = null;
    let markCandidateStartReached!: () => void;
    const candidateStartReached = new Promise<void>((resolve) => {
      markCandidateStartReached = resolve;
    });
    let releaseDisableSave: (() => void) | null = null;
    let markDisableSaveReached!: () => void;
    const disableSaveReached = new Promise<void>((resolve) => {
      markDisableSaveReached = resolve;
    });
    let markSecondStopReached!: () => void;
    const secondStopReached = new Promise<void>((resolve) => {
      markSecondStopReached = resolve;
    });
    let startCount = 0;
    let stopCount = 0;

    const runtime: TestPluginRuntime = {
      ...emptyUsageRuntime,
      catalog: () => [...running].map((id) => ({ id, clientBundle: "bundle" })),
      getLogs: () => [],
      clearLogs: () => undefined,
      validatePlugin: async () => undefined,
      startPlugin: async (pluginId, _sourcePath, canPublish) => {
        startCount += 1;
        if (startCount === 2) {
          await new Promise<void>((resolve) => {
            releaseCandidateStart = resolve;
            markCandidateStartReached();
          });
        }
        if (startCount === 3 && failRestore) {
          throw new Error("restore failed");
        }
        if (!canPublish()) throw new Error(`Plugin start cancelled: ${pluginId}`);
        running.add(pluginId);
      },
      stopPluginById: async (pluginId) => {
        stopCount += 1;
        if (stopCount >= 2) markSecondStopReached();
        return running.delete(pluginId);
      },
      stopAll: async () => running.clear(),
      subscribe: () => () => undefined,
      bindPaseoSessionHost: () => undefined,
      before: async (_name, request) => {
        beforeSeenRunning.push(running.has("guard"));
        return request;
      },
    };

    const store = createStore(home, {
      guard: { source: "directory", path: initial.directory, enabled: true, required: true },
    });
    const service = bindTestSessionHost(
      createPluginTestServiceForStore({
        home,
        store,
        runtime,
        managedSources,
        onRequiredPluginFailure: (failure) => failures.push(failure),
      }),
    );
    await service.start();
    expect(running.has("guard")).toBe(true);

    await writeFile(
      path.join(repository, "index.server.ts"),
      "export default () => () => { void 2; };\n",
    );
    await runGitCommand(["add", "-A"], { cwd: repository });
    await runGitCommand(["commit", "-m", "v2"], { cwd: repository });
    const [preview] = await service.previewUpdates({ pluginId: "guard" });
    expect(preview?.outcome).toBe("update");

    store.patch = async () => {
      await new Promise<void>((resolve) => {
        releaseDisableSave = resolve;
        markDisableSaveReached();
      });
      throw new Error("disk full");
    };

    const updatePromise = service.applyUpdates([preview!.proposal!]);
    await candidateStartReached;

    const disablePromise = service.disablePlugin("guard");
    await disableSaveReached;

    releaseCandidateStart!();
    const blockedBefore = service.before("workspace.create.before", { title: "x", cwd: home });
    await secondStopReached;
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(beforeSeenRunning).toEqual([]);

    releaseDisableSave!();
    await expect(disablePromise).rejects.toThrow("disk full");
    const [result] = await updatePromise;
    expect(result?.outcome).toBe("error");

    return { service, running, beforeSeenRunning, failures, blockedBefore };
  }

  it("restores the prior revision when a concurrent disable fails to save during update", async () => {
    const { service, running, beforeSeenRunning, failures, blockedBefore } =
      await setupUpdateWithFailedDisableSave(false);
    await blockedBefore;
    expect(running.has("guard")).toBe(true);
    expect(beforeSeenRunning).toEqual([true]);
    expect(failures).toEqual([]);
    await service.stopAllPlugins();
  }, 30_000);

  it("triggers fail-closed shutdown when both disable save and restore fail during update", async () => {
    const { service, failures, blockedBefore } = await setupUpdateWithFailedDisableSave(true);
    await expect(blockedBefore).rejects.toThrow("daemon is shutting down");
    expect(failures).toEqual([{ pluginId: "guard", reason: "restore failed" }]);
    await service.stopAllPlugins();
  }, 30_000);

  it("blocks launches while enabling a disabled required plugin until it is running", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-req-enable-gate-"));
    roots.push(home);
    const store = createStore(home, {
      guard: { source: "directory", path: "/plugins/guard", enabled: false, required: true },
    });
    const running = new Set<string>();
    const beforeSeenRunning: boolean[] = [];
    let releaseStart: (() => void) | null = null;

    const runtime: TestPluginRuntime = {
      ...emptyUsageRuntime,
      catalog: () => [...running].map((id) => ({ id, clientBundle: "bundle" })),
      getLogs: () => [],
      clearLogs: () => undefined,
      startPlugin: async (pluginId, _path, canPublish) => {
        await new Promise<void>((resolve) => {
          releaseStart = resolve;
        });
        if (!canPublish()) throw new Error(`Plugin start cancelled: ${pluginId}`);
        running.add(pluginId);
      },
      stopPluginById: async (pluginId) => running.delete(pluginId),
      stopAll: async () => running.clear(),
      subscribe: () => () => undefined,
      bindPaseoSessionHost: () => undefined,
      before: async (_name, request) => {
        beforeSeenRunning.push(running.has("guard"));
        return request;
      },
    };

    const service = bindTestSessionHost(createPluginTestServiceForStore({ home, store, runtime }));
    await service.start();
    expect(running.has("guard")).toBe(false);

    const enablePromise = service.enablePlugin("guard");
    await expect.poll(() => releaseStart !== null).toBe(true);
    const blockedBefore = service.before("workspace.create.before", { title: "x", cwd: home });
    await Promise.resolve();
    expect(beforeSeenRunning).toEqual([]);

    releaseStart!();
    await enablePromise;
    await blockedBefore;
    expect(beforeSeenRunning).toEqual([true]);
    await service.stopAllPlugins();
  });

  it("triggers fail-closed shutdown when enabling a disabled required plugin fails and rollback cannot save", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-req-enable-rollback-fail-"));
    roots.push(home);
    const store = createStore(home, {
      guard: { source: "directory", path: "/plugins/guard", enabled: false, required: true },
    });
    const running = new Set<string>();
    const failures: Array<{ pluginId: string; reason: string }> = [];
    let releaseStart: (() => void) | null = null;

    const runtime: TestPluginRuntime = {
      ...emptyUsageRuntime,
      catalog: () => [...running].map((id) => ({ id, clientBundle: "bundle" })),
      getLogs: () => [],
      clearLogs: () => undefined,
      startPlugin: async () => {
        await new Promise<void>((resolve) => {
          releaseStart = resolve;
        });
        throw new Error("init failed");
      },
      stopPluginById: async (pluginId) => running.delete(pluginId),
      stopAll: async () => running.clear(),
      subscribe: () => () => undefined,
      bindPaseoSessionHost: () => undefined,
    };

    const service = bindTestSessionHost(
      createPluginTestServiceForStore({
        home,
        store,
        runtime,
        onRequiredPluginFailure: (failure) => failures.push(failure),
      }),
    );
    await service.start();

    const originalPatch = store.patch.bind(store);
    let patchCalls = 0;
    store.patch = async (updater) => {
      patchCalls += 1;
      if (patchCalls >= 2) throw new Error("disk full");
      return originalPatch(updater);
    };

    const enablePromise = service.enablePlugin("guard");
    await expect.poll(() => releaseStart !== null).toBe(true);
    const blockedBefore = service.before("workspace.create.before", { title: "x", cwd: home });

    releaseStart!();
    await expect(enablePromise).rejects.toThrow("init failed");
    await expect(blockedBefore).rejects.toThrow("daemon is shutting down");
    expect(failures).toEqual([{ pluginId: "guard", reason: "disk full" }]);
    await service.stopAllPlugins();
  });

  it("keeps already-running optional and required plugins enabled on repeated or concurrent enablePlugin calls", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-enable-idempotent-"));
    roots.push(home);
    const store = createStore(home, {
      guard: { source: "directory", path: "/plugins/guard", enabled: true, required: true },
      optional: { source: "directory", path: "/plugins/optional", enabled: true },
      disabled: { source: "directory", path: "/plugins/disabled", enabled: false, required: true },
    });
    const { runtime, started, releaseStart, starts } =
      createPluginSelectivePausedRuntime("disabled");

    const service = bindTestSessionHost(createPluginTestServiceForStore({ home, store, runtime }));
    await service.start();
    expect([...starts].sort()).toEqual(["guard", "optional"]);

    const optionalItem = await service.enablePlugin("optional");
    expect(optionalItem).toMatchObject({
      id: "optional",
      enabled: true,
      required: false,
      status: "running",
    });
    expect(optionalItem.error).toBeUndefined();

    const guardItem = await service.enablePlugin("guard");
    expect(guardItem).toMatchObject({
      id: "guard",
      enabled: true,
      required: true,
      status: "running",
    });
    expect(guardItem.error).toBeUndefined();
    expect(store.get().plugins?.guard).toMatchObject({ enabled: true, required: true });

    const enables = Promise.all([
      service.enablePlugin("disabled"),
      service.enablePlugin("disabled"),
    ]);
    await started;
    releaseStart();
    const [first, second] = await enables;
    expect(first).toMatchObject({
      id: "disabled",
      enabled: true,
      required: true,
      status: "running",
    });
    expect(first.error).toBeUndefined();
    expect(second).toMatchObject({
      id: "disabled",
      enabled: true,
      required: true,
      status: "running",
    });
    expect(second.error).toBeUndefined();
    expect(store.get().plugins?.disabled).toMatchObject({ enabled: true, required: true });
    expect([...starts].sort()).toEqual(["disabled", "guard", "optional"]);

    await service.stopAllPlugins();
  });
});

describe("startup fan-out", () => {
  const directory = (id: string) => ({ source: "directory" as const, path: `/plugins/${id}` });
  const agent = (id: string, label: string) => [{ id, label }];

  async function createHome(): Promise<string> {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-plugin-home-"));
    roots.push(home);
    return home;
  }

  function announcedProviderIds(service: PluginService): string[][] {
    const announced: string[][] = [];
    service.subscribeProviderRegistrations(() =>
      announced.push(service.getProviderRegistrations().map(({ id }) => id)),
    );
    return announced;
  }

  it("starts user plugins while built-ins are starting and publishes the built-ins first", async () => {
    const gated = createGatedRuntime({
      core: agent("shared-agent", "Built-in agent"),
      extra: agent("shared-agent", "User agent"),
    });
    const service = createService(
      await createHome(),
      { extra: directory("extra") },
      { runtime: gated.runtime, builtinPlugins: new BuiltinPluginLoader("/builtin", ["core"]) },
    );
    const starting = service.start();

    await expect.poll(() => [...gated.begun].sort()).toEqual(["core", "extra"]);
    gated.finish("extra");
    gated.finish("core");
    await starting;

    expect(service.getProviderRegistrations()).toMatchObject([{ label: "Built-in agent" }]);
    expect(await service.listPlugins()).toMatchObject([
      {
        id: "extra",
        status: "failed",
        error: 'Plugin extra cannot register provider ID "shared-agent" twice',
      },
    ]);
    await service.stopAllPlugins();
  });

  async function startSharingBuiltinId() {
    const gated = createGatedRuntime();
    const service = createService(
      await createHome(),
      { core: directory("core") },
      { runtime: gated.runtime, builtinPlugins: new BuiltinPluginLoader("/builtin", ["core"]) },
    );
    const starting = service.start();
    await expect.poll(() => gated.begun).toEqual(["core"]);
    return { gated, service, starting };
  }

  it("never starts a configured plugin that has a running built-in's ID", async () => {
    const { gated, service, starting } = await startSharingBuiltinId();

    gated.finish("core");
    await starting;

    expect(gated.sources).toEqual([path.join("/builtin", "core")]);
    await service.stopAllPlugins();
  });

  it("starts a configured plugin with a built-in's ID when that built-in fails", async () => {
    const { gated, service, starting } = await startSharingBuiltinId();

    gated.fail("core", new Error("built-in exploded"));
    await expect.poll(() => gated.begun, { timeout: 10_000 }).toEqual(["core", "core"]);
    gated.finish("core");
    await starting;

    expect(gated.sources).toEqual([path.join("/builtin", "core"), "/plugins/core"]);
    expect(catalogIds(service)).toEqual(["core"]);
    expect(await service.listPlugins()).toMatchObject([{ id: "core", status: "running" }]);
    await service.stopAllPlugins();
  });

  it("rolls back and stops a built-in that fails while publishing", async () => {
    const gated = createGatedRuntime(
      { core: agent("core-agent", "Core"), broken: agent("broken-agent", "Broken") },
      // The second claim on a usage source fails after that plugin's provider was added.
      { usageSources: ["core", "broken"] },
    );
    for (const id of ["core", "broken"]) gated.finish(id);
    const service = createService(
      await createHome(),
      {},
      {
        runtime: gated.runtime,
        builtinPlugins: new BuiltinPluginLoader("/builtin", ["core", "broken"]),
      },
    );
    const announced = announcedProviderIds(service);

    await service.start();

    expect(announced).toEqual([["core-agent"]]);
    expect(catalogIds(service)).toEqual(["core"]);
    await service.stopAllPlugins();
  });

  it("keeps duplicate usage sources and tunnel providers with the plugin listed first", async () => {
    const ids = ["usage-first", "usage-second", "tunnel-first", "tunnel-second"];
    const gated = createGatedRuntime(
      {},
      { usageSources: ids.slice(0, 2), tunnelProviders: ids.slice(2) },
    );
    const service = createService(
      await createHome(),
      Object.fromEntries(ids.map((id) => [id, directory(id)])),
      { runtime: gated.runtime, tunnelManager: new TunnelManager() },
    );
    const starting = service.start();

    await expect.poll(() => gated.begun).toEqual(ids);
    for (const id of ids.toReversed()) gated.finish(id);
    await starting;

    expect(await service.listPlugins()).toMatchObject([
      { id: "tunnel-first", status: "running" },
      {
        id: "tunnel-second",
        status: "failed",
        error: 'Tunnel provider "shared-tunnel" is already registered',
      },
      { id: "usage-first", status: "running" },
      { id: "usage-second", status: "failed", error: "Duplicate usage source: shared-usage" },
    ]);
    await service.stopAllPlugins();
  });

  it("announces boot providers once, then each runtime change as it happens", async () => {
    const gated = createGatedRuntime({
      core: agent("core-agent", "Core"),
      alpha: agent("alpha-agent", "Alpha"),
      beta: agent("beta-agent", "Beta"),
    });
    for (const id of ["core", "alpha", "beta"]) gated.finish(id);
    const service = createService(
      await createHome(),
      { alpha: directory("alpha"), beta: directory("beta") },
      { runtime: gated.runtime, builtinPlugins: new BuiltinPluginLoader("/builtin", ["core"]) },
    );
    const announced = announcedProviderIds(service);

    await service.start();
    expect(announced).toEqual([["alpha-agent", "beta-agent", "core-agent"]]);

    await service.disablePlugin("alpha");
    await service.enablePlugin("alpha");
    expect(announced.slice(1)).toEqual([
      ["beta-agent", "core-agent"],
      ["alpha-agent", "beta-agent", "core-agent"],
    ]);
    await service.stopAllPlugins();
  });

  it("announces boot providers once when a plugin is rolled back", async () => {
    const gated = createGatedRuntime(
      {
        alpha: agent("alpha-agent", "Alpha"),
        broken: agent("broken-agent", "Broken"),
        gamma: agent("gamma-agent", "Gamma"),
      },
      // The second claim on a usage source fails after that plugin's provider was added.
      { usageSources: ["alpha", "broken"] },
    );
    for (const id of ["alpha", "broken", "gamma"]) gated.finish(id);
    const service = createService(
      await createHome(),
      { alpha: directory("alpha"), broken: directory("broken"), gamma: directory("gamma") },
      { runtime: gated.runtime },
    );
    const announced = announcedProviderIds(service);

    await service.start();

    expect(announced).toEqual([["alpha-agent", "gamma-agent"]]);
    await service.stopAllPlugins();
  });

  it("starts plugins together on global enable and announces them once", async () => {
    const gated = createGatedRuntime({
      alpha: agent("alpha-agent", "Alpha"),
      beta: agent("beta-agent", "Beta"),
    });
    const store = createStore(await createHome(), {
      alpha: directory("alpha"),
      beta: directory("beta"),
    });
    await store.patch({ pluginsEnabled: false });
    const service = bindTestSessionHost(
      new PluginService(pino({ level: "silent" }), store, "0.4.0", { runtime: gated.runtime }),
    );
    await service.start();
    const announced = announcedProviderIds(service);
    const notified: string[] = [];
    service.subscribe((pluginId) => notified.push(pluginId));

    await store.patch({ pluginsEnabled: true });
    await expect.poll(() => gated.begun).toEqual(["alpha", "beta"]);
    gated.finish("beta");
    gated.finish("alpha");

    await expect.poll(() => notified).toEqual(["alpha", "beta"]);
    expect(announced).toEqual([["alpha-agent", "beta-agent"]]);
    await service.stopAllPlugins();
  });

  it("leaves no plugin process behind when a required plugin fails during a concurrent start", async () => {
    const home = await createHome();
    // The optional plugin holds a port for as long as its process lives.
    const portFile = path.join(home, "optional.port");
    const optional = await createPlugin(
      "optional",
      `import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
export default function contribute() {
  const server = createServer().listen(0, "127.0.0.1", () => {
    writeFileSync(${JSON.stringify(portFile)}, String((server.address() as { port: number }).port));
  });
  return () => {};
}`,
    );
    // Fails only once the port is recorded, so the shutdown cannot outrun the listener.
    const guard = await createPlugin(
      "guard",
      `import { existsSync } from "node:fs";
export default function contribute() {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 10_000;
  while (!existsSync(${JSON.stringify(portFile)})) {
    if (Date.now() > deadline) throw new Error("optional never listened");
    Atomics.wait(pause, 0, 0, 10);
  }
  throw new Error("guard exploded");
}`,
    );
    const service = createService(home, {
      optional: { source: "directory", path: optional },
      guard: { source: "directory", path: guard, required: true },
    });
    // Stops what a regression leaves running, after the assertions have seen it.
    onTestFinished(() => service.stopAllPlugins());

    await expect(service.start()).rejects.toThrow("guard exploded");

    const port = Number(await readFile(portFile, "utf8"));
    await waitForProcessExit({ kind: "tcp", port });
    expect(service.catalog()).toEqual([]);
  }, 20_000);
});

describe("provider icon publication cancellation", () => {
  const validIconSvg = '<svg viewBox="0 0 24 24"><path d="M4 4h16v16H4z" /></svg>';

  function createIconRuntime(options: {
    pluginId: string;
    providerId?: string;
    usageSourceId?: string;
    tunnelProviderId?: string;
  }) {
    const providerId = options.providerId ?? "plugin-agent";
    const running = new Set<string>();
    const listeners = new Set<(pluginId: string, error?: string) => void>();
    const runtime: TestPluginRuntime = {
      ...emptyUsageRuntime,
      catalog: () => [...running].map((id) => ({ id, clientBundle: "bundle" })),
      getLogs: () => [],
      clearLogs: () => undefined,
      getProviderRegistrations: (pluginId) =>
        running.has(pluginId)
          ? [{ id: providerId, label: "Plugin agent", iconPath: "icon.svg" }]
          : [],
      getUsageSourceRegistrations: (pluginId) =>
        running.has(pluginId) && options.usageSourceId
          ? [{ id: options.usageSourceId, label: "Plugin usage" }]
          : [],
      getTunnelProviderRegistrations: (pluginId) =>
        running.has(pluginId) && options.tunnelProviderId
          ? [{ id: options.tunnelProviderId, label: "Plugin tunnel" }]
          : [],
      startPlugin: async (pluginId, _path, canPublish) => {
        if (!canPublish()) throw new Error(`Plugin start cancelled: ${pluginId}`);
        running.add(pluginId);
      },
      startBuiltinPlugin: async ({ id }) => {
        running.add(id);
      },
      stopPluginById: async (pluginId) => running.delete(pluginId),
      stopAll: async () => {
        running.clear();
      },
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      bindPaseoSessionHost: () => undefined,
    };
    const emitExit = (error: string) => {
      running.delete(options.pluginId);
      for (const listener of listeners) listener(options.pluginId, error);
    };
    return { runtime, running, emitExit };
  }

  function createGatedIconReader() {
    const pending: Array<PromiseWithResolvers<string>> = [];
    const started: Array<PromiseWithResolvers<void>> = [];
    const ensureSlot = (index: number) => {
      while (pending.length <= index) {
        pending.push(Promise.withResolvers<string>());
        started.push(Promise.withResolvers<void>());
      }
    };
    let calls = 0;
    const readProviderIcon = async () => {
      const index = calls++;
      ensureSlot(index);
      started[index]!.resolve();
      return pending[index]!.promise;
    };
    return {
      readProviderIcon,
      waitForRead: (index = 0) => {
        ensureSlot(index);
        return started[index]!.promise;
      },
      resolveRead: (index = 0) => {
        ensureSlot(index);
        pending[index]!.resolve(validIconSvg);
      },
    };
  }

  it("does not publish contributions when disable or remove interrupts a provider icon read", async () => {
    for (const action of ["disable", "remove"] as const) {
      const home = await mkdtemp(path.join(tmpdir(), `paseo-icon-cancel-${action}-`));
      roots.push(home);
      const pluginId = "icon-race";
      const { runtime } = createIconRuntime({
        pluginId,
        usageSourceId: "plugin-usage",
        tunnelProviderId: "plugin-tunnel",
      });
      const iconReader = createGatedIconReader();
      const tunnelManager = new TunnelManager();
      const store = createStore(home, {
        [pluginId]: { source: "directory", path: `/plugins/${pluginId}`, enabled: false },
      });
      const service = createPluginTestServiceForStore({
        home,
        store,
        runtime,
        tunnelManager,
        readProviderIcon: iconReader.readProviderIcon,
      });
      onTestFinished(() => service.stopAllPlugins());
      await service.start();

      const enabling = service.enablePlugin(pluginId);
      void enabling.catch(() => {});
      await iconReader.waitForRead(0);

      const interrupting =
        action === "disable" ? service.disablePlugin(pluginId) : service.removePlugin(pluginId);
      await expect.poll(() => catalogIds(service)).toEqual([]);

      iconReader.resolveRead(0);
      await expect(enabling).rejects.toThrow(`Plugin start cancelled: ${pluginId}`);
      await interrupting;

      expect(service.getProviderRegistrations()).toEqual([]);
      expect(await service.listUsageReports()).toEqual([]);
      expect(await tunnelManager.listProviders()).toEqual([]);
    }
  });

  it("publishes one clean provider with no stale error after disable and re-enable interrupt an icon read", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-icon-reenable-"));
    roots.push(home);
    const pluginId = "icon-reenable";
    const { runtime } = createIconRuntime({ pluginId });
    const iconReader = createGatedIconReader();
    const store = createStore(home, {
      [pluginId]: { source: "directory", path: `/plugins/${pluginId}`, enabled: false },
    });
    const service = createPluginTestServiceForStore({
      home,
      store,
      runtime,
      readProviderIcon: iconReader.readProviderIcon,
    });
    onTestFinished(() => service.stopAllPlugins());
    await service.start();

    const enabling = service.enablePlugin(pluginId);
    void enabling.catch(() => {});
    await iconReader.waitForRead(0);

    const disabling = service.disablePlugin(pluginId);
    await expect.poll(() => store.get().plugins?.[pluginId]?.enabled).toBe(false);
    const reenabling = service.enablePlugin(pluginId);
    await expect.poll(() => store.get().plugins?.[pluginId]?.enabled).toBe(true);

    iconReader.resolveRead(0);
    iconReader.resolveRead(1);
    await expect(enabling).rejects.toThrow(`Plugin start cancelled: ${pluginId}`);
    await disabling;
    await expect(reenabling).resolves.toMatchObject({
      id: pluginId,
      enabled: true,
      status: "running",
    });

    expect(service.getProviderRegistrations().map(({ id }) => id)).toEqual(["plugin-agent"]);
    const [item] = await service.listPlugins();
    expect(item).toMatchObject({ id: pluginId, enabled: true, status: "running" });
    expect(item?.error).toBeUndefined();
  });

  it("does not publish a provider and keeps the crash error when the plugin exits during an icon read", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-icon-crash-"));
    roots.push(home);
    const pluginId = "icon-crash";
    const { runtime, emitExit } = createIconRuntime({ pluginId });
    const iconReader = createGatedIconReader();
    const store = createStore(home, {
      [pluginId]: { source: "directory", path: `/plugins/${pluginId}`, enabled: false },
    });
    const service = createPluginTestServiceForStore({
      home,
      store,
      runtime,
      readProviderIcon: iconReader.readProviderIcon,
    });
    onTestFinished(() => service.stopAllPlugins());
    await service.start();

    const enabling = service.enablePlugin(pluginId);
    void enabling.catch(() => {});
    await iconReader.waitForRead(0);

    emitExit("Plugin crashed during startup");
    iconReader.resolveRead(0);

    await expect(enabling).rejects.toThrow(`Plugin process exited: ${pluginId}`);
    expect(service.getProviderRegistrations()).toEqual([]);
    expect(await service.listPlugins()).toMatchObject([
      {
        id: pluginId,
        enabled: true,
        status: "failed",
        error: "Plugin crashed during startup",
      },
    ]);
  });

  it("stops the orphaned runtime and fails closed if a disable save fails during a required reload icon read", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-icon-req-reload-"));
    roots.push(home);
    const pluginId = "guard";
    const { runtime, running } = createIconRuntime({ pluginId });
    const iconReader = createGatedIconReader();
    const failures: Array<{ pluginId: string; reason: string }> = [];
    const store = createStore(home, {
      [pluginId]: {
        source: "directory",
        path: `/plugins/${pluginId}`,
        enabled: true,
        required: true,
      },
    });
    const service = bindTestSessionHost(
      createPluginTestServiceForStore({
        home,
        store,
        runtime,
        readProviderIcon: iconReader.readProviderIcon,
        onRequiredPluginFailure: (failure) => failures.push(failure),
      }),
    );
    onTestFinished(() => service.stopAllPlugins());

    iconReader.resolveRead(0);
    await service.start();
    expect(service.getProviderRegistrations().map(({ id }) => id)).toEqual(["plugin-agent"]);

    let releaseDisableSave: (() => void) | null = null;
    store.patch = async () => {
      await new Promise<void>((resolve) => {
        releaseDisableSave = resolve;
      });
      throw new Error("disk full");
    };

    const reloading = service.reloadPlugin(pluginId);
    void reloading.catch(() => {});
    await iconReader.waitForRead(1);

    const disabling = service.disablePlugin(pluginId);
    void disabling.catch(() => {});
    await expect.poll(() => releaseDisableSave !== null).toBe(true);

    iconReader.resolveRead(1);
    await expect.poll(() => running.has(pluginId)).toBe(false);
    expect(failures).toEqual([]);

    releaseDisableSave!();

    await expect(disabling).rejects.toThrow("disk full");
    await expect(reloading).rejects.toThrow(`Plugin start cancelled: ${pluginId}`);
    expect(service.getProviderRegistrations()).toEqual([]);
    expect(failures).toEqual([{ pluginId, reason: `Plugin start cancelled: ${pluginId}` }]);
  });

  it("does not publish a built-in provider when stopAllPlugins interrupts its icon read", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-icon-builtin-stop-"));
    roots.push(home);
    const pluginId = "core-builtin";
    const { runtime } = createIconRuntime({ pluginId });
    const iconReader = createGatedIconReader();
    const service = createPluginTestServiceForStore({
      home,
      store: createStore(home),
      runtime,
      builtinPlugins: new BuiltinPluginLoader("/builtin", [pluginId]),
      readProviderIcon: iconReader.readProviderIcon,
    });

    const starting = service.start();
    await iconReader.waitForRead(0);

    const stopping = service.stopAllPlugins();
    await expect.poll(() => catalogIds(service)).toEqual([]);

    iconReader.resolveRead(0);
    await Promise.all([starting, stopping]);
    expect(service.getProviderRegistrations()).toEqual([]);
  });
});

async function applyReviewedUpdate(service: PluginService, pluginId: string) {
  const [preview] = await service.previewUpdates({ pluginId });
  expect(preview?.outcome).toBe("update");
  return service.applyUpdates([preview!.proposal!]);
}
