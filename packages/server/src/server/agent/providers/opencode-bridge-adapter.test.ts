import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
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
