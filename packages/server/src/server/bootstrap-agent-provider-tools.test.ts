import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createPaseoDaemon, type PaseoDaemon, type PaseoDaemonConfig } from "./bootstrap.js";
import { OpenCodeBridge } from "./agent/providers/opencode/bridge.js";
import type { AttachedAgentTool } from "./plugins/agent-tools.js";
import { BuiltinPluginLoader } from "./plugins/builtin/index.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import { createTempDir, removeTempDir } from "../test-utils/temp-dir.js";

const TOOL_GROUPS = {
  orchestration: true,
  schedules: true,
  changeRequests: true,
  browser: true,
};

let tempRoot: string | null = null;
const daemons: PaseoDaemon[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const daemon of daemons.splice(0)) {
    await ignoreCleanupFailure(daemon.stop());
    await ignoreCleanupFailure(daemon.agentManager.flush());
  }
  if (tempRoot) {
    await removeTempDir(tempRoot);
    tempRoot = null;
  }
});

describe("daemon bootstrap OpenCode tool catalog wiring", () => {
  test("enabled Paseo tools expose caller-scoped plugin tools through the bridge factory", async () => {
    tempRoot = await createTempDir("paseo-bootstrap-agent-tools-", { cleanup: "manual" });
    const setManifestCatalogFactory = vi.spyOn(
      OpenCodeBridge.prototype,
      "setManifestCatalogFactory",
    );
    const daemon = await createTestDaemon(tempRoot, true);
    const factory = setManifestCatalogFactory.mock.calls.at(-1)?.[0];
    expect(factory).toBeTypeOf("function");
    if (typeof factory !== "function") throw new Error("Expected an enabled manifest factory");

    const pluginTool: AttachedAgentTool = {
      name: "propose_chat_topic",
      title: "Propose chat topic",
      description: "Propose a topic for the current chat.",
      inputSchema: {
        type: "object",
        properties: { topic: { type: "string" } },
        required: ["topic"],
      },
      pluginId: "kontor",
      pluginInstanceId: "kontor-1",
    };
    const getPluginTools = vi
      .spyOn(daemon.agentManager, "getPluginTools")
      .mockReturnValue([pluginTool]);
    const getPaseoToolPolicy = vi.spyOn(daemon.agentManager, "getPaseoToolPolicy");

    const callerManifest = factory("agent-plugin");
    expect(getPluginTools).toHaveBeenCalledWith("agent-plugin");
    expect(callerManifest.tools.has("propose_chat_topic")).toBe(true);

    getPaseoToolPolicy.mockReturnValue({ disabledTools: ["propose_chat_topic"] });
    const filteredManifest = factory("agent-plugin");
    expect(getPaseoToolPolicy).toHaveBeenCalledWith("agent-plugin");
    expect(filteredManifest.tools.has("propose_chat_topic")).toBe(false);
  });

  test("disabled Paseo tools clear the bridge manifest factory", async () => {
    tempRoot = await createTempDir("paseo-bootstrap-agent-tools-", { cleanup: "manual" });
    const setManifestCatalogFactory = vi.spyOn(
      OpenCodeBridge.prototype,
      "setManifestCatalogFactory",
    );
    await createTestDaemon(tempRoot, false);

    expect(setManifestCatalogFactory.mock.calls.map(([factory]) => factory)).toEqual([null]);
  });
});

async function createTestDaemon(root: string, toolsEnabled: boolean): Promise<PaseoDaemon> {
  const paseoHome = path.join(root, ".paseo");
  const config: PaseoDaemonConfig = {
    listen: "127.0.0.1:0",
    paseoHome,
    corsAllowedOrigins: [],
    hostnames: true,
    mcpDebug: false,
    tools: { enabled: toolsEnabled, groups: TOOL_GROUPS },
    agentClients: createTestAgentClients(),
    agentStoragePath: path.join(paseoHome, "agents"),
    relayEnabled: false,
    appBaseUrl: "https://app.paseo.sh",
  };
  const daemon = await createPaseoDaemon(config, pino({ level: "silent" }), {
    builtinPlugins: new BuiltinPluginLoader(undefined, []),
    lazyTerminalWorker: true,
  });
  daemons.push(daemon);
  return daemon;
}

async function ignoreCleanupFailure(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch {
    // Cleanup keeps going so later teardown steps still run.
  }
}
