import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, test } from "vitest";
import { createPaseoDaemon, type PaseoDaemonConfig } from "../bootstrap.js";
import { DaemonConfigStore } from "../daemon-config-store.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { BuiltinPluginLoader } from "./builtin/index.js";
import { PluginService } from "./index.js";

type TestPluginRuntime = NonNullable<ConstructorParameters<typeof PluginService>[3]["runtime"]>;

const roots: string[] = [];

const emptyUsageRuntime = {
  getUsageSourceRegistrations: () => [],
  fetchUsage: async () => undefined,
  discoverUsage: async () => [],
  startSubscription: () => {
    throw new Error("No subscriptions in this test");
  },
} satisfies Pick<
  TestPluginRuntime,
  "getUsageSourceRegistrations" | "fetchUsage" | "discoverUsage" | "startSubscription"
>;

function createGatedRuntime() {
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
    invoke: async () => undefined,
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
  return { runtime, started, releaseStart, running };
}

afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  );
});

describe("non-blocking configured plugin startup", () => {
  test("startBuiltins resolves before slow configured plugins and stopAllPlugins cancels in-flight starts", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "paseo-non-blocking-service-"));
    roots.push(home);
    const pluginDir = path.join(home, "slow-plugin");
    await mkdir(pluginDir, { recursive: true });
    await writeFile(
      path.join(pluginDir, "paseo-plugin.json"),
      JSON.stringify({ id: "slow-plugin" }),
    );

    const gated = createGatedRuntime();
    const store = new DaemonConfigStore(home, {
      mcp: { injectIntoAgents: false },
      browserTools: { enabled: false },
      providers: {},
      metadataGeneration: { providers: [] },
      autoArchiveAfterMerge: false,
      enableTerminalAgentHooks: false,
      appendSystemPrompt: "",
      pluginsEnabled: true,
      plugins: {
        "slow-plugin": { source: "directory", path: pluginDir, enabled: true },
      },
    });
    const service = new PluginService(pino({ level: "silent" }), store, "0.18.2", {
      runtime: gated.runtime,
      builtinPlugins: new BuiltinPluginLoader(undefined, []),
    });

    // Built-in startup finishes without starting user-configured plugins.
    await service.startBuiltins();
    expect(service.catalog()).toEqual([]);

    // Configured plugins start asynchronously in the background.
    const configured = service.startConfiguredPlugins();
    await gated.started;
    expect(service.catalog()).toEqual([]);

    // Stopping the daemon while a configured plugin is still starting cancels it cleanly.
    const stopping = service.stopAllPlugins();
    gated.releaseStart();
    await Promise.all([configured, stopping]);
    expect(service.catalog()).toEqual([]);
  });

  test("daemon accepts WebSocket connections before a slow configured plugin finishes starting", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-non-blocking-daemon-"));
    roots.push(root);
    const paseoHome = path.join(root, ".paseo");
    const staticDir = path.join(root, "static");
    const pluginDir = path.join(root, "slow-plugin");
    await mkdir(paseoHome, { recursive: true });
    await mkdir(staticDir, { recursive: true });
    await mkdir(pluginDir, { recursive: true });
    await writeFile(
      path.join(pluginDir, "paseo-plugin.json"),
      JSON.stringify({ id: "slow-plugin" }),
    );
    await writeFile(
      path.join(paseoHome, "config.json"),
      JSON.stringify({
        version: 1,
        pluginsEnabled: true,
        plugins: {
          "slow-plugin": { source: "directory", path: pluginDir, enabled: true },
        },
      }),
    );

    const gated = createGatedRuntime();
    const config: PaseoDaemonConfig = {
      listen: "127.0.0.1:0",
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: false,
      staticDir,
      mcpDebug: false,
      agentClients: {},
      agentStoragePath: path.join(paseoHome, "agents"),
      relayEnabled: false,
      appBaseUrl: "https://app.paseo.sh",
      openai: undefined,
      speech: undefined,
      pluginsEnabled: true,
      plugins: {
        "slow-plugin": { source: "directory", path: pluginDir, enabled: true },
      },
    };

    const daemon = await createPaseoDaemon(config, pino({ level: "silent" }), {
      builtinPlugins: new BuiltinPluginLoader(undefined, []),
      pluginRuntimePort: gated.runtime,
      lazyTerminalWorker: true,
    });

    let client: DaemonClient | null = null;

    try {
      // daemon.start() must resolve without waiting for the blocked configured plugin.
      await daemon.start();
      const listenTarget = daemon.getListenTarget();
      if (!listenTarget || listenTarget.type !== "tcp") {
        throw new Error("Expected TCP listen target");
      }

      // Wait until the slow plugin has actually started booting in the background.
      await gated.started;

      // The daemon must already accept WebSocket clients while the plugin is blocked.
      client = new DaemonClient({ url: `ws://127.0.0.1:${listenTarget.port}/ws` });
      await client.connect();
      expect(gated.running.has("slow-plugin")).toBe(false);

      // Once the slow plugin finishes, it becomes active in the daemon without restarting.
      gated.releaseStart();
      await expect.poll(() => gated.running.has("slow-plugin"), { timeout: 5_000 }).toBe(true);
    } finally {
      gated.releaseStart();
      await client?.close().catch(() => undefined);
      await daemon.stop().catch(() => undefined);
      await daemon.agentManager.flush().catch(() => undefined);
    }
  });
});
