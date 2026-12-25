import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { TestAgentStorage as AgentStorage } from "../../test-utils/agent-storage.js";
import { createTestProjectConfigStore } from "../../../test-utils/project-config-store.js";
import type { AttachedAgentTool, PluginSessionsRuntime } from "../../plugins/agent-tools.js";
import { AgentManager } from "../agent-manager.js";
import { ProviderSnapshotManager } from "../provider-snapshot-manager.js";
import { createPaseoToolCatalog } from "../tools/paseo-tools.js";
import type { PaseoToolCatalog } from "../tools/types.js";
import { OpenCodeAgentClient } from "./opencode-agent.js";
import { OpenCodeBridge } from "./opencode/bridge.js";
import {
  TestOpenCodeClient,
  TestOpenCodeHarness,
} from "./opencode/test-utils/test-opencode-harness.js";

describe("OpenCode bridge adapter", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  test("shares the server and binds exact managed env per OpenCode session", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-opencode-adapter-"));
    const bridge = new OpenCodeBridge({ paseoHome, logger: createTestLogger() });
    await bridge.start();
    cleanups.push(async () => {
      await bridge.close();
      await rm(paseoHome, { recursive: true, force: true });
    });

    const runtime = new TestOpenCodeHarness();
    const firstClient = new TestOpenCodeClient();
    const secondClient = new TestOpenCodeClient();
    firstClient.sessionCreateResponse = { data: { id: "ses_first" } };
    secondClient.sessionCreateResponse = { data: { id: "ses_second" } };
    runtime.enqueueClient(firstClient);
    runtime.enqueueClient(secondClient);
    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
      bridge,
    });

    const first = await client.createSession(
      { provider: "opencode", cwd: "/workspace/one" },
      {
        agentId: "agent-one",
        env: { PASEO_AGENT_ID: "agent-one", PASEO_AGENT_CWD: "/workspace/one" },
      },
    );
    const second = await client.createSession(
      { provider: "opencode", cwd: "/workspace/two" },
      {
        agentId: "agent-two",
        env: { PASEO_AGENT_ID: "agent-two", PASEO_AGENT_CWD: "/workspace/two" },
      },
    );

    expect(client.capabilities.supportsNativePaseoTools).toBe(true);
    expect(runtime.acquisitions.map(({ kind }) => kind)).toEqual(["current", "current"]);
    await expect(readBridgeContext(bridge, "ses_first")).resolves.toEqual({
      env: { PASEO_AGENT_ID: "agent-one", PASEO_AGENT_CWD: "/workspace/one" },
    });
    await expect(readBridgeContext(bridge, "ses_second")).resolves.toEqual({
      env: { PASEO_AGENT_ID: "agent-two", PASEO_AGENT_CWD: "/workspace/two" },
    });

    await first.close();
    await expect(readBridgeContext(bridge, "ses_first")).rejects.toThrow("404");
    await expect(readBridgeContext(bridge, "ses_second")).resolves.toBeDefined();
    await second.close();
  });

  test("gives agents with plugin tools a dedicated server scoped to their caller", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-opencode-adapter-"));
    const bridge = new OpenCodeBridge({ paseoHome, logger: createTestLogger() });
    await bridge.start();
    cleanups.push(async () => {
      await bridge.close();
      await rm(paseoHome, { recursive: true, force: true });
    });
    const runtime = new TestOpenCodeHarness();
    const sharedClient = new TestOpenCodeClient();
    const pluginClient = new TestOpenCodeClient();
    sharedClient.sessionCreateResponse = { data: { id: "ses_shared" } };
    pluginClient.sessionCreateResponse = { data: { id: "ses_plugin" } };
    runtime.enqueueClient(sharedClient);
    runtime.enqueueClient(pluginClient);
    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
      bridge,
    });

    const shared = await client.createSession(
      { provider: "opencode", cwd: "/workspace/shared" },
      { agentId: "agent-shared", env: { PASEO_AGENT_ID: "agent-shared" } },
    );
    const withPlugin = await client.createSession(
      { provider: "opencode", cwd: "/workspace/plugin" },
      {
        agentId: "agent-plugin",
        env: { PASEO_AGENT_ID: "agent-plugin" },
        paseoTools: createPluginCatalog("plugin_echo"),
      },
    );

    expect(
      runtime.acquisitions.map(({ kind, callerAgentId }) => ({
        kind,
        callerAgentId,
      })),
    ).toEqual([
      { kind: "current", callerAgentId: undefined },
      { kind: "dedicated", callerAgentId: "agent-plugin" },
    ]);
    await expect(readBridgeContext(bridge, "ses_shared")).resolves.toEqual({
      env: { PASEO_AGENT_ID: "agent-shared" },
    });
    await expect(readBridgeContext(bridge, "ses_plugin")).resolves.toEqual({
      env: { PASEO_AGENT_ID: "agent-plugin" },
    });
    await shared.close();
    await withPlugin.close();
  });

  test("keeps process-scoped env and directory-scoped MCP on dedicated servers", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-opencode-adapter-"));
    const bridge = new OpenCodeBridge({ paseoHome, logger: createTestLogger() });
    await bridge.start();
    cleanups.push(async () => {
      await bridge.close();
      await rm(paseoHome, { recursive: true, force: true });
    });
    const runtime = new TestOpenCodeHarness();
    const envClient = new TestOpenCodeClient();
    const mcpClient = new TestOpenCodeClient();
    envClient.sessionCreateResponse = { data: { id: "ses_env" } };
    mcpClient.sessionCreateResponse = { data: { id: "ses_mcp" } };
    runtime.enqueueClient(envClient);
    runtime.enqueueClient(mcpClient);
    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
      bridge,
    });

    const customEnv = await client.createSession(
      { provider: "opencode", cwd: "/workspace/one" },
      { env: { PASEO_AGENT_ID: "one", CUSTOM_TOKEN: "secret" } },
    );
    const customMcp = await client.createSession(
      {
        provider: "opencode",
        cwd: "/workspace/two",
        mcpServers: { custom: { transport: "http", url: "http://127.0.0.1:9999/mcp" } },
      },
      { env: { PASEO_AGENT_ID: "two" } },
    );

    expect(runtime.acquisitions.map(({ kind }) => kind)).toEqual(["dedicated", "dedicated"]);
    await expect(readBridgeContext(bridge, "ses_env")).resolves.toEqual({
      env: { PASEO_AGENT_ID: "one", CUSTOM_TOKEN: "secret" },
    });
    await expect(readBridgeContext(bridge, "ses_mcp")).resolves.toEqual({
      env: { PASEO_AGENT_ID: "two" },
    });
    await customEnv.close();
    await customMcp.close();
  });

  test("gives wrapped sessions with plugin tools dedicated servers scoped to their caller", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-opencode-adapter-"));
    const bridge = new OpenCodeBridge({ paseoHome, logger: createTestLogger() });
    await bridge.start();
    cleanups.push(async () => {
      await bridge.close();
      await rm(paseoHome, { recursive: true, force: true });
    });
    const runtime = new TestOpenCodeHarness();
    const createdClient = new TestOpenCodeClient();
    const resumedClient = new TestOpenCodeClient();
    createdClient.sessionCreateResponse = { data: { id: "ses_wrapped_plugin" } };
    runtime.enqueueClient(createdClient);
    runtime.enqueueClient(resumedClient);
    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
      bridge,
    });

    const wrapped = await client.createSession(
      { provider: "opencode", cwd: "/workspace/wrapped" },
      {
        agentId: "agent-wrapped-plugin",
        env: { PASEO_AGENT_ID: "agent-wrapped-plugin" },
        wrap: ["/opt/sandbox/bin/run", "--profile", "a b"],
        paseoTools: createPluginCatalog("wrapped_plugin"),
      },
    );
    const resumed = await client.resumeSession(
      {
        provider: "opencode",
        sessionId: "ses_wrapped_resumed",
        metadata: { cwd: "/workspace/resumed" },
      },
      undefined,
      {
        agentId: "agent-resumed-plugin",
        env: { PASEO_AGENT_ID: "agent-resumed-plugin" },
        wrap: ["/opt/sandbox/bin/run", "--profile", "c d"],
        paseoTools: createPluginCatalog("resumed_plugin"),
      },
    );

    expect(
      runtime.acquisitions.map(({ kind, wrap, callerAgentId, env }) => ({
        kind,
        wrap,
        callerAgentId,
        env,
      })),
    ).toEqual([
      {
        kind: "dedicated",
        wrap: ["/opt/sandbox/bin/run", "--profile", "a b"],
        callerAgentId: "agent-wrapped-plugin",
        env: { PASEO_AGENT_ID: "agent-wrapped-plugin" },
      },
      {
        kind: "dedicated",
        wrap: ["/opt/sandbox/bin/run", "--profile", "c d"],
        callerAgentId: "agent-resumed-plugin",
        env: { PASEO_AGENT_ID: "agent-resumed-plugin" },
      },
    ]);
    await expect(readBridgeContext(bridge, "ses_wrapped_plugin")).resolves.toEqual({
      env: { PASEO_AGENT_ID: "agent-wrapped-plugin" },
    });
    await expect(readBridgeContext(bridge, "ses_wrapped_resumed")).resolves.toEqual({
      env: { PASEO_AGENT_ID: "agent-resumed-plugin" },
    });
    await wrapped.close();
    await resumed.close();
  });

  test("rejects plugin tools when the launch has no caller agent ID", async () => {
    const runtime = new TestOpenCodeHarness();
    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const pluginCatalog = createPluginCatalog("missing_caller");

    await expect(
      client.createSession(
        { provider: "opencode", cwd: "/workspace/missing-caller" },
        { env: { PASEO_AGENT_ID: "missing-caller" }, paseoTools: pluginCatalog },
      ),
    ).rejects.toThrow("Agent-scoped plugin tools require a caller agent ID");
    await expect(
      client.resumeSession(
        {
          provider: "opencode",
          sessionId: "ses_missing_caller",
          metadata: { cwd: "/workspace/missing-caller" },
        },
        undefined,
        {
          env: { PASEO_AGENT_ID: "missing-caller" },
          wrap: ["/opt/sandbox/bin/run"],
          paseoTools: pluginCatalog,
        },
      ),
    ).rejects.toThrow("Agent-scoped plugin tools require a caller agent ID");
    expect(runtime.acquisitions).toEqual([]);
  });

  test("fresh create flows agent.open.before plugin tools into a dedicated OpenCode server", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-opencode-adapter-"));
    const workdir = path.join(paseoHome, "repo");
    await mkdir(workdir);
    const logger = createTestLogger();
    const bridge = new OpenCodeBridge({ paseoHome, logger });
    await bridge.start();
    const runtime = new TestOpenCodeHarness();
    const pluginClient = new TestOpenCodeClient();
    pluginClient.sessionCreateResponse = { data: { id: "ses_fresh_plugin" } };
    runtime.enqueueClient(pluginClient);

    class AvailableOpenCodeAgentClient extends OpenCodeAgentClient {
      override async isAvailable(): Promise<boolean> {
        return true;
      }
    }
    const client = new AvailableOpenCodeAgentClient(logger, undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
      bridge,
    });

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
    const attached = new Map<string, AttachedAgentTool[]>();
    const pluginSessions: PluginSessionsRuntime = {
      openSession: async (request) => {
        if (request.purpose === "interactive") attached.set(request.agentId, [pluginTool]);
        return { ...request, tools: [pluginTool], mcpServers: {}, mcpServerOwners: {} };
      },
      sessionLaunched: () => {},
      sessionLaunchFailed: () => {},
      refreshSession: async () => ({ stale: false }),
      sessionTools: (agentId) => attached.get(agentId) ?? [],
      closeSession: (agentId) => {
        attached.delete(agentId);
      },
      callTool: async () => ({ isError: true, text: "No plugin tools" }),
    };
    const storage = new AgentStorage(path.join(paseoHome, "agents"), logger);
    const providerSnapshotManager = new ProviderSnapshotManager({ logger });
    const projectConfigStore = createTestProjectConfigStore();
    let manager: AgentManager;
    manager = new AgentManager({
      clients: { opencode: client },
      registry: storage,
      logger,
      pluginSessions,
      paseoToolCatalogFactory: (context) =>
        createPaseoToolCatalog({
          agentManager: manager,
          agentStorage: storage,
          providerSnapshotManager,
          projectConfigStore,
          logger,
          ...(context.callerAgentId ? { callerAgentId: context.callerAgentId } : {}),
          ...(context.paseoToolPolicy ? { paseoToolPolicy: context.paseoToolPolicy } : {}),
        }),
    });
    let agentId: string | undefined;
    cleanups.push(async () => {
      if (agentId) await ignoreCleanupFailure(manager.closeAgent(agentId));
      await ignoreCleanupFailure(manager.flush());
      await ignoreCleanupFailure(providerSnapshotManager.shutdown());
      await bridge.close();
      await ignoreCleanupFailure(storage.flush());
      await rm(paseoHome, { recursive: true, force: true });
    });

    const agent = await manager.createAgent(
      { provider: "opencode", cwd: workdir, model: "big-pickle" },
      undefined,
      { workspaceId: undefined },
    );
    agentId = agent.id;

    expect(manager.getPluginTools(agent.id).map((tool) => tool.name)).toEqual([
      "propose_chat_topic",
    ]);
    expect(
      runtime.acquisitions.map(({ kind, callerAgentId }) => ({ kind, callerAgentId })),
    ).toEqual([{ kind: "dedicated", callerAgentId: agent.id }]);
  });

  test("starts a wrapped session on its own server behind the wrap", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-opencode-adapter-"));
    const bridge = new OpenCodeBridge({ paseoHome, logger: createTestLogger() });
    await bridge.start();
    cleanups.push(async () => {
      await bridge.close();
      await rm(paseoHome, { recursive: true, force: true });
    });
    const runtime = new TestOpenCodeHarness();
    const wrappedClient = new TestOpenCodeClient();
    const sharedClient = new TestOpenCodeClient();
    wrappedClient.sessionCreateResponse = { data: { id: "ses_wrapped" } };
    sharedClient.sessionCreateResponse = { data: { id: "ses_shared" } };
    runtime.enqueueClient(wrappedClient);
    runtime.enqueueClient(sharedClient);
    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
      bridge,
    });

    const wrapped = await client.createSession(
      { provider: "opencode", cwd: "/workspace/one" },
      { env: { PASEO_AGENT_ID: "one" }, wrap: ["/opt/sandbox/bin/run", "--profile", "a b"] },
    );
    const shared = await client.createSession(
      { provider: "opencode", cwd: "/workspace/two" },
      { env: { PASEO_AGENT_ID: "two" } },
    );

    expect(runtime.acquisitions.map(({ kind, wrap }) => ({ kind, wrap }))).toEqual([
      { kind: "dedicated", wrap: ["/opt/sandbox/bin/run", "--profile", "a b"] },
      { kind: "current", wrap: undefined },
    ]);
    await wrapped.close();
    await shared.close();
  });
});

async function ignoreCleanupFailure(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch {
    // Cleanup keeps going so later teardown steps still run.
  }
}

function createPluginCatalog(name: string): PaseoToolCatalog {
  const pluginTool = {
    name,
    title: "Plugin tool",
    description: "A caller-scoped plugin tool.",
    inputSchema: {},
    group: "plugin" as const,
    scope: "agent" as const,
    permission: "workspace.write" as const,
    async handler() {
      return { content: [{ type: "text", text: name }] };
    },
  };
  const tools = new Map([[name, pluginTool]]);
  return {
    tools,
    getTool: (toolName) => tools.get(toolName),
    executeTool: async (toolName, input, context) => {
      const tool = tools.get(toolName);
      if (!tool) throw new Error(`Unknown tool: ${toolName}`);
      return await tool.handler(input, context ?? {});
    },
  };
}

async function readBridgeContext(bridge: OpenCodeBridge, sessionId: string): Promise<unknown> {
  const decorated = bridge.decorateServerEnv({});
  const config = JSON.parse(decorated.OPENCODE_CONFIG_CONTENT);
  const [, options] = config.plugin[0];
  const response = await fetch(
    new URL(
      `/_internal/opencode/sessions/${encodeURIComponent(sessionId)}/context`,
      options.baseUrl,
    ),
    { headers: { Authorization: `Bearer ${options.token}` } },
  );
  if (!response.ok) throw new Error(`OpenCode bridge returned ${response.status}`);
  return response.json();
}
