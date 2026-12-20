import path from "node:path";
import { createServer, type Server } from "node:http";

import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import { afterEach, describe, expect, test } from "vitest";
import { z } from "zod";

import { createTestProjectConfigStore } from "../../../../test-utils/project-config-store.js";
import { createTempDirSync } from "../../../../test-utils/temp-dir.js";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { BrowserToolsBroker } from "../../../browser-tools/broker.js";
import { registerBrowserTools } from "../../../browser-tools/tools.js";
import { AgentManager } from "../../agent-manager.js";
import { AgentStorage } from "../../agent-storage.js";
import type { ToolHosts } from "../../host-operations/index.js";
import { ProviderSnapshotManager } from "../../provider-snapshot-manager.js";
import { createPaseoToolCatalog } from "../../tools/paseo-tools.js";
import { BUILTIN_TOOL_METADATA } from "../../tools/tool-metadata.js";
import {
  PaseoToolInputError,
  type PaseoToolCatalog,
  type PaseoToolDefinition,
  type PaseoToolExecutionContext,
  type PaseoToolResult,
} from "../../tools/types.js";
import {
  PI_PASEO_TOOL_NAMESPACE,
  serializePiPaseoTools,
  startPiPaseoToolBridge,
  type PiPaseoToolBridge,
} from "./host-tools.js";
import { loadPiExtensionBridge } from "./test-utils/extension-bridge.js";

const bridges: PiPaseoToolBridge[] = [];
const extraServers: Server[] = [];

afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.close()));
  await Promise.all(
    extraServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        }),
    ),
  );
});

function createTool(
  overrides: Partial<PaseoToolDefinition> & Pick<PaseoToolDefinition, "name">,
): PaseoToolDefinition {
  return {
    description: `Description for ${overrides.name}`,
    group: "agents",
    scope: "agent",
    permission: "agents:read",
    handler: async () => ({ content: [{ type: "text", text: "ok" }] }),
    ...overrides,
  };
}

function createCatalog(
  definitions: readonly PaseoToolDefinition[],
  executeOverride?: (
    name: string,
    input: unknown,
    context?: PaseoToolExecutionContext,
  ) => Promise<PaseoToolResult>,
): PaseoToolCatalog {
  const tools = new Map(definitions.map((tool) => [tool.name, tool]));
  return {
    tools,
    getTool: (name) => tools.get(name),
    executeTool: async (name, input, context) => {
      if (executeOverride) {
        return executeOverride(name, input, context);
      }
      const tool = tools.get(name);
      if (!tool) {
        throw new Error(`Unknown tool: ${name}`);
      }
      return tool.handler(input, context ?? {});
    },
  };
}

describe("serializePiPaseoTools", () => {
  test("marks speak as direct and all other Paseo tools as deferred with object parameters", () => {
    const catalog = createCatalog([
      createTool({
        name: "list_agents",
        title: "List Agents",
        description: "List running agents",
        inputSchema: { includeArchived: z.boolean().optional() },
        outputSchema: {
          agents: z.array(z.object({ id: z.string() })),
        },
      }),
      createTool({
        name: "speak",
        description: "Speak aloud to the user",
        group: "voice",
        inputSchema: { text: z.string() },
        outputSchema: { ok: z.boolean() },
      }),
      createTool({
        name: "ping",
        description: "Ping without parameters",
      }),
    ]);

    const serialized = serializePiPaseoTools(catalog);
    expect(serialized).toHaveLength(3);
    expect(serialized[0]).toMatchObject({
      name: "list_agents",
      label: "List Agents",
      description: "List running agents",
      exposure: "deferred",
      parameters: {
        type: "object",
        properties: {
          includeArchived: { type: "boolean" },
        },
      },
      outputSchema: {
        type: "object",
        properties: {
          agents: { type: "array" },
        },
        required: ["agents"],
      },
    });
    expect(serialized[1]).toMatchObject({
      name: "speak",
      label: "speak",
      exposure: "direct",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string" },
        },
        required: ["text"],
      },
      outputSchema: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
        },
        required: ["ok"],
      },
    });
    expect(serialized[2]).toMatchObject({
      name: "ping",
      exposure: "deferred",
      parameters: {
        type: "object",
        properties: {},
      },
      outputSchema: {},
    });
  });
});

describe("PiPaseoToolBridge", () => {
  test("returns null when catalog is absent or empty", async () => {
    const logger = createTestLogger();
    expect(await startPiPaseoToolBridge({ catalog: undefined, logger })).toBeNull();
    expect(await startPiPaseoToolBridge({ catalog: createCatalog([]), logger })).toBeNull();
  });

  test("enforces loopback binding and per-session bearer authentication", async () => {
    const bridge = await startPiPaseoToolBridge({
      catalog: createCatalog([createTool({ name: "list_agents" })]),
      logger: createTestLogger(),
    });
    expect(bridge).not.toBeNull();
    bridges.push(bridge!);

    expect(bridge!.extensionConfig.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(bridge!.extensionConfig.token).toMatch(/^[0-9a-f]{64}$/);
    expect(bridge!.extensionConfig.namespace).toEqual(PI_PASEO_TOOL_NAMESPACE);

    const missingAuth = await fetch(`${bridge!.extensionConfig.baseUrl}/tools/list_agents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(missingAuth.status).toBe(401);

    const wrongAuth = await fetch(`${bridge!.extensionConfig.baseUrl}/tools/list_agents`, {
      method: "POST",
      headers: {
        Authorization: "Bearer wrong-token",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(wrongAuth.status).toBe(401);

    const missingTool = await fetch(`${bridge!.extensionConfig.baseUrl}/tools/no_such_tool`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bridge!.extensionConfig.token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(missingTool.status).toBe(404);
  });

  test("executes tools with model-visible structured content and maps input/runtime errors", async () => {
    const receivedInputs: unknown[] = [];
    const catalog = createCatalog(
      [
        createTool({ name: "list_agents" }),
        createTool({ name: "bad_input" }),
        createTool({ name: "boom" }),
      ],
      async (name, input) => {
        receivedInputs.push({ name, input });
        if (name === "list_agents") {
          return {
            content: [],
            structuredContent: { agents: [{ id: "agt_1" }] },
          };
        }
        if (name === "bad_input") {
          throw new PaseoToolInputError("Invalid input", [
            { code: "custom", path: ["agentId"], message: "Required" },
          ]);
        }
        throw new Error("internal boom");
      },
    );

    const bridge = await startPiPaseoToolBridge({ catalog, logger: createTestLogger() });
    bridges.push(bridge!);
    const headers = {
      Authorization: `Bearer ${bridge!.extensionConfig.token}`,
      "Content-Type": "application/json",
    };

    const ok = await fetch(`${bridge!.extensionConfig.baseUrl}/tools/list_agents`, {
      method: "POST",
      headers,
      body: JSON.stringify({ includeArchived: true }),
    });
    expect(ok.status).toBe(200);
    const okPayload = (await ok.json()) as PaseoToolResult;
    expect(okPayload.structuredContent).toEqual({ agents: [{ id: "agt_1" }] });
    expect(okPayload.content[0]?.text).toContain("agents_count=1");
    expect(receivedInputs[0]).toEqual({
      name: "list_agents",
      input: { includeArchived: true },
    });

    const malformed = await fetch(`${bridge!.extensionConfig.baseUrl}/tools/list_agents`, {
      method: "POST",
      headers,
      body: "{not-json",
    });
    expect(malformed.status).toBe(400);

    const inputErr = await fetch(`${bridge!.extensionConfig.baseUrl}/tools/bad_input`, {
      method: "POST",
      headers,
      body: "{}",
    });
    expect(inputErr.status).toBe(400);
    expect(await inputErr.json()).toEqual({
      error: "Invalid tool input",
      issues: [{ code: "custom", path: ["agentId"], message: "Required" }],
    });

    const runtimeErr = await fetch(`${bridge!.extensionConfig.baseUrl}/tools/boom`, {
      method: "POST",
      headers,
      body: "{}",
    });
    expect(runtimeErr.status).toBe(500);
    expect(await runtimeErr.json()).toEqual({ error: "internal boom" });
  });

  function createAbortableSlowCatalog(): {
    catalog: PaseoToolCatalog;
    started: Promise<void>;
    aborted: Promise<void>;
  } {
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let abortedResolve!: () => void;
    const aborted = new Promise<void>((resolve) => {
      abortedResolve = resolve;
    });

    const waitForAbort = (signal: AbortSignal | undefined): Promise<PaseoToolResult> =>
      new Promise<PaseoToolResult>((_resolve, reject) => {
        const onAbort = () => {
          abortedResolve();
          reject(new Error("aborted"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });

    const catalog = createCatalog([createTool({ name: "slow_tool" })], async (_n, _i, context) => {
      startedResolve();
      return await waitForAbort(context?.signal);
    });

    return { catalog, started, aborted };
  }

  test("aborts in-flight tool execution on client disconnect and bridge close", async () => {
    const first = createAbortableSlowCatalog();
    const bridge = await startPiPaseoToolBridge({
      catalog: first.catalog,
      logger: createTestLogger(),
    });
    bridges.push(bridge!);

    const clientAbort = new AbortController();
    const requestPromise = fetch(`${bridge!.extensionConfig.baseUrl}/tools/slow_tool`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bridge!.extensionConfig.token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
      signal: clientAbort.signal,
    }).catch(() => undefined);

    await first.started;
    clientAbort.abort();
    await first.aborted;
    await requestPromise;

    // Closing the bridge is idempotent and aborts any newly started in-flight calls too.
    const second = createAbortableSlowCatalog();
    const bridge2 = await startPiPaseoToolBridge({
      catalog: second.catalog,
      logger: createTestLogger(),
    });
    bridges.push(bridge2!);

    const req2 = fetch(`${bridge2!.extensionConfig.baseUrl}/tools/slow_tool`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bridge2!.extensionConfig.token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    }).catch(() => undefined);

    await second.started;
    await Promise.all([bridge2!.close(), bridge2!.close()]);
    await second.aborted;
    await req2;
  });
});

describe("renderPiPaseoToolsExtensionBridge", () => {
  test("activates tool_search when loaded and keeps Paseo tools deferred with a 1-line prompt hint", async () => {
    const bridge = await startPiPaseoToolBridge({
      catalog: createCatalog([
        createTool({
          name: "list_agents",
          handler: async () => ({
            content: [{ type: "text", text: "agent-1" }],
            structuredContent: { agents: ["agent-1"] },
          }),
        }),
      ]),
      logger: createTestLogger(),
    });
    bridges.push(bridge!);

    const ext = await loadPiExtensionBridge(bridge!.extensionConfig, {
      existingTools: [
        { name: "tool_search", reachesTools: () => "all" },
        { name: "codemode", reachesTools: () => [] },
      ],
    });

    expect(ext.registeredTools).toHaveLength(1);
    expect(ext.registeredTools[0]).toMatchObject({
      name: "list_agents",
      exposure: "deferred",
      namespace: PI_PASEO_TOOL_NAMESPACE,
      outputSchema: {},
    });

    await ext.emit("session_start");
    expect(ext.getActiveTools()).toContain("tool_search");
    expect(ext.getActiveTools()).not.toContain("list_agents");

    const sections: Record<string, string> = {};
    await ext.emit("before_agent_start", { systemPromptOptions: { sections } });
    expect(sections.paseo_tools).toContain("tool_search");

    const toolResult = await ext.registeredTools[0]!.execute("call-1", {});
    expect(toolResult).toEqual({
      content: [{ type: "text", text: "agent-1" }],
      details: { server: "paseo", tool: "list_agents" },
      structuredContent: { agents: ["agent-1"] },
    });
  });

  test("falls back to activating codemode when tool_search is absent", async () => {
    const bridge = await startPiPaseoToolBridge({
      catalog: createCatalog([createTool({ name: "list_agents" })]),
      logger: createTestLogger(),
    });
    bridges.push(bridge!);

    const ext = await loadPiExtensionBridge(bridge!.extensionConfig, {
      existingTools: [{ name: "codemode", reachesTools: () => [] }],
    });

    await ext.emit("session_start");
    expect(ext.getActiveTools()).toContain("codemode");
    expect(ext.getActiveTools()).not.toContain("list_agents");

    const sections: Record<string, string> = {};
    await ext.emit("before_agent_start", { systemPromptOptions: { sections } });
    expect(sections.paseo_tools).toBeUndefined();
  });

  test("ignores non-reaching tools named tool_search or codemode and activates Paseo tools directly", async () => {
    const bridge = await startPiPaseoToolBridge({
      catalog: createCatalog([
        createTool({ name: "list_agents" }),
        createTool({ name: "create_agent" }),
      ]),
      logger: createTestLogger(),
    });
    bridges.push(bridge!);

    const ext = await loadPiExtensionBridge(bridge!.extensionConfig, {
      existingTools: [{ name: "tool_search" }, { name: "codemode" }],
    });

    await ext.emit("session_start");
    expect(ext.getActiveTools()).toEqual([
      "read",
      "bash",
      "edit",
      "write",
      "list_agents",
      "create_agent",
    ]);

    const sections: Record<string, string> = {};
    await ext.emit("before_agent_start", { systemPromptOptions: { sections } });
    expect(sections.paseo_tools).toBeUndefined();
  });

  test("registers speak as direct and re-activates it on session_start even when previously deactivated", async () => {
    const bridge = await startPiPaseoToolBridge({
      catalog: createCatalog([
        createTool({ name: "list_agents" }),
        createTool({ name: "speak", group: "voice" }),
      ]),
      logger: createTestLogger(),
    });
    bridges.push(bridge!);

    const ext = await loadPiExtensionBridge(bridge!.extensionConfig, {
      existingTools: [{ name: "tool_search", reachesTools: () => "all" }],
      initialActiveTools: ["read", "bash"],
    });

    const speakTool = ext.registeredTools.find((tool) => tool.name === "speak");
    expect(speakTool?.exposure).toBe("direct");
    expect(speakTool?.namespace).toBeUndefined();

    // Simulate Pi restoring a branch where `speak` had been removed earlier, so it isn't active.
    const piRestoredWithoutSpeak = await loadPiExtensionBridge(bridge!.extensionConfig, {
      existingTools: [{ name: "tool_search", reachesTools: () => "all" }],
      restoredActiveToolsBeforeSessionStart: ["read", "bash"],
    });
    expect(piRestoredWithoutSpeak.getActiveTools()).not.toContain("speak");
    await piRestoredWithoutSpeak.emit("session_start");
    expect(piRestoredWithoutSpeak.getActiveTools()).toContain("speak");
    expect(piRestoredWithoutSpeak.getActiveTools()).toContain("tool_search");
    expect(piRestoredWithoutSpeak.getActiveTools()).not.toContain("list_agents");
    expect(piRestoredWithoutSpeak.setActiveCalls).toHaveLength(1);
  });

  test("degrades gracefully on older Pi binaries missing getAllTools or registerTool", async () => {
    const bridge = await startPiPaseoToolBridge({
      catalog: createCatalog([createTool({ name: "list_agents" })]),
      logger: createTestLogger(),
    });
    bridges.push(bridge!);

    const noToolApi = await loadPiExtensionBridge(bridge!.extensionConfig, { omitToolApi: true });
    expect(noToolApi.registeredTools).toHaveLength(1);
    await expect(noToolApi.emit("session_start")).resolves.toBeUndefined();

    const noRegister = await loadPiExtensionBridge(bridge!.extensionConfig, {
      omitRegisterTool: true,
    });
    expect(noRegister.registeredTools).toHaveLength(0);
    await expect(noRegister.emit("session_start")).resolves.toBeUndefined();
  });

  test("rejects malformed JSON or missing content on HTTP 200 bridge responses instead of returning empty success", async () => {
    let responseBody = "{broken-json";
    const server = createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(responseBody);
    });
    extraServers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP server address");
    }

    const ext = await loadPiExtensionBridge({
      baseUrl: `http://127.0.0.1:${address.port}`,
      token: "test-token",
      namespace: { ...PI_PASEO_TOOL_NAMESPACE },
      tools: [
        {
          name: "list_agents",
          label: "List Agents",
          description: "List agents",
          parameters: { type: "object", properties: {} },
          outputSchema: {},
          exposure: "deferred",
        },
      ],
    });

    await expect(ext.registeredTools[0]!.execute("call-1", {})).rejects.toThrow(
      /Invalid JSON response from Paseo tool bridge/,
    );

    responseBody = JSON.stringify({ ok: true });
    await expect(ext.registeredTools[0]!.execute("call-2", {})).rejects.toThrow(
      /Missing content array from Paseo tool bridge/,
    );

    responseBody = JSON.stringify([]);
    await expect(ext.registeredTools[0]!.execute("call-3", {})).rejects.toThrow(
      /Malformed response from Paseo tool bridge/,
    );
  });

  test("omits structuredContent when bridge returns isError: true and preserves image blocks on success", async () => {
    const bridge = await startPiPaseoToolBridge({
      catalog: createCatalog([
        createTool({
          name: "archive_workspace",
          outputSchema: {
            workspaceId: z.string(),
            archivedAgentIds: z.array(z.string()),
          },
          handler: async () => ({
            isError: true,
            content: [{ type: "text", text: "Archive blocked: dirty worktree" }],
            structuredContent: {
              workspaceId: "ws-1",
              blocked: true,
              error: "Archive blocked: dirty worktree",
            },
          }),
        }),
        createTool({
          name: "browser_screenshot",
          outputSchema: {
            ok: z.boolean(),
            result: z.unknown().optional(),
          },
          handler: async () => ({
            content: [
              { type: "text", text: "Captured browser screenshot (800x600)." },
              { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
            ],
            structuredContent: {
              ok: true,
              result: { command: "screenshot", width: 800, height: 600 },
            },
          }),
        }),
        createTool({
          name: "other_image_tool",
          outputSchema: { ok: z.boolean() },
          handler: async () => ({
            content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
            structuredContent: { ok: true },
          }),
        }),
      ]),
      logger: createTestLogger(),
    });
    bridges.push(bridge!);

    const ext = await loadPiExtensionBridge(bridge!.extensionConfig);
    const archiveTool = ext.registeredTools.find((tool) => tool.name === "archive_workspace")!;
    const screenshotTool = ext.registeredTools.find((tool) => tool.name === "browser_screenshot")!;
    const otherImageTool = ext.registeredTools.find((tool) => tool.name === "other_image_tool")!;

    expect(archiveTool.outputSchema).toMatchObject({
      type: "object",
      properties: { workspaceId: { type: "string" } },
    });
    expect(screenshotTool.outputSchema).toMatchObject({
      type: "object",
      properties: {
        ok: { type: "boolean" },
        image: {
          type: "object",
          properties: {
            type: { const: "image" },
            data: { type: "string" },
            mimeType: { type: "string" },
          },
        },
      },
    });
    expect(otherImageTool.outputSchema).not.toMatchObject({
      properties: { image: expect.anything() },
    });

    const archiveResult = await archiveTool.execute("call-err", {});
    expect(archiveResult).toEqual({
      content: [{ type: "text", text: "Archive blocked: dirty worktree" }],
      details: { server: "paseo", tool: "archive_workspace" },
      isError: true,
    });
    expect(archiveResult).not.toHaveProperty("structuredContent");

    const screenshotResult = await screenshotTool.execute("call-shot", {});
    expect(screenshotResult).toEqual({
      content: [
        { type: "text", text: "Captured browser screenshot (800x600)." },
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      ],
      details: { server: "paseo", tool: "browser_screenshot" },
      structuredContent: {
        ok: true,
        result: { command: "screenshot", width: 800, height: 600 },
        image: { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      },
    });

    const otherImageResult = await otherImageTool.execute("call-other", {});
    expect(otherImageResult.structuredContent).toEqual({ ok: true });
  });

  test("forwards real list_profiles, list_hosts, and browser_* outputSchemas and preserves direct text + structuredContent", async () => {
    const logger = createTestLogger();
    const stateDir = createTempDirSync("paseo-pi-host-tools-catalog-");
    const parsedConfig = MutableDaemonConfigSchema.parse({
      relay: { enabled: true },
      mcp: { injectIntoAgents: true },
      agentProfiles: [
        {
          id: "prof-1",
          name: "Fast Reviewer",
          provider: "pi",
          model: "openrouter/test",
          notes: "Fast review profile",
        },
      ],
    });
    const hosts: ToolHosts = {
      directory: async () => ({
        self: { serverId: "srv_self", label: "Local Host" },
        hosts: [],
      }),
      use: async () => {
        throw new Error("Unused");
      },
    };
    const topLevelCatalog = createPaseoToolCatalog({
      agentManager: new AgentManager({ logger }),
      agentStorage: new AgentStorage(path.join(stateDir, "agents"), logger),
      providerSnapshotManager: new ProviderSnapshotManager({ logger }),
      projectConfigStore: createTestProjectConfigStore(),
      daemonConfigStore: { get: () => parsedConfig },
      hosts: () => hosts,
      toolsConfig: {
        enabled: true,
        groups: {
          orchestration: true,
          schedules: true,
          changeRequests: true,
          browser: false,
        },
      },
      logger,
    });

    const topLevelBridge = await startPiPaseoToolBridge({ catalog: topLevelCatalog, logger });
    expect(topLevelBridge).not.toBeNull();
    bridges.push(topLevelBridge!);

    const topLevelExt = await loadPiExtensionBridge(topLevelBridge!.extensionConfig);
    const listProfilesTool = topLevelExt.registeredTools.find(
      (tool) => tool.name === "list_profiles",
    )!;
    const listHostsTool = topLevelExt.registeredTools.find((tool) => tool.name === "list_hosts")!;

    expect(listProfilesTool.outputSchema).toMatchObject({
      type: "object",
      properties: { profiles: { type: "array" } },
      required: ["profiles"],
    });
    expect(listHostsTool.outputSchema).toMatchObject({
      type: "object",
      properties: {
        self: { type: "object" },
        hosts: { type: "array" },
      },
      required: ["self", "hosts"],
    });

    const directProfiles = await listProfilesTool.execute("direct-profiles", {});
    expect(directProfiles.isError).not.toBe(true);
    expect(directProfiles.content[0]?.text).toContain("profiles_count=1");
    expect(directProfiles.structuredContent).toEqual({
      profiles: [
        {
          id: "prof-1",
          name: "Fast Reviewer",
          provider: "pi",
          model: "openrouter/test",
          notes: "Fast review profile",
        },
      ],
    });

    const directHosts = await listHostsTool.execute("direct-hosts", {});
    expect(directHosts.content[0]?.text).toContain("hosts_count=0");
    expect(directHosts.structuredContent).toEqual({
      self: { serverId: "srv_self", label: "Local Host" },
      hosts: [],
    });

    // Exercise the real browser_* catalog and broker with a connected desktop host.
    const broker = new BrowserToolsBroker({});
    const unregisterHost = broker.registerClient({
      id: "browser-client-1",
      hostKind: "desktop",
      label: "Local Desktop",
      supportedCommands: ["list_tabs", "screenshot"],
      sendBrowserAutomationRequest(request) {
        if (request.command.command === "screenshot") {
          broker.receiveResponse({
            type: "browser.automation.execute.response",
            payload: {
              requestId: request.requestId,
              ok: true,
              result: {
                command: "screenshot",
                browserId: "11111111-1111-4111-8111-111111111111",
                mimeType: "image/png",
                dataBase64: "iVBORw0KGgo=",
                width: 800,
                height: 600,
              },
            },
          });
          return;
        }
        broker.receiveResponse({
          type: "browser.automation.execute.response",
          payload: {
            requestId: request.requestId,
            ok: true,
            result: {
              command: "list_tabs",
              tabs: [
                {
                  browserId: "11111111-1111-4111-8111-111111111111",
                  url: "https://example.com",
                  title: "Example",
                  isActive: true,
                  isLoading: false,
                },
              ],
            },
          },
        });
      },
    });
    try {
      const browserDefinitions: PaseoToolDefinition[] = [];
      registerBrowserTools({
        registerTool: (name, config, handler) => {
          const meta = BUILTIN_TOOL_METADATA[name];
          browserDefinitions.push({
            name,
            title: config.title,
            description: config.description ?? name,
            group: meta.group,
            scope: meta.scope,
            permission: meta.permission,
            inputSchema: config.inputSchema,
            outputSchema: config.outputSchema,
            handler,
          });
        },
        broker,
        callerAgentId: "agent-1",
        resolveCallerAgent: () => ({ id: "agent-1", cwd: stateDir, workspaceId: "wks_1" }),
      });

      const browserCatalog = createCatalog(browserDefinitions);
      const browserBridge = await startPiPaseoToolBridge({ catalog: browserCatalog, logger });
      expect(browserBridge).not.toBeNull();
      bridges.push(browserBridge!);

      const browserExt = await loadPiExtensionBridge(browserBridge!.extensionConfig);
      const listBrowserHosts = browserExt.registeredTools.find(
        (tool) => tool.name === "browser_list_hosts",
      )!;
      const listTabs = browserExt.registeredTools.find(
        (tool) => tool.name === "browser_list_tabs",
      )!;
      const screenshot = browserExt.registeredTools.find(
        (tool) => tool.name === "browser_screenshot",
      )!;

      expect(listBrowserHosts.outputSchema).toMatchObject({
        type: "object",
        properties: { browserHosts: { type: "array" } },
      });
      expect(listTabs.outputSchema).toMatchObject({
        type: "object",
        properties: {
          ok: { type: "boolean" },
          result: { type: "object", properties: { tabs: { type: "array" } } },
        },
      });
      expect(screenshot.outputSchema).toMatchObject({
        type: "object",
        properties: {
          ok: { type: "boolean" },
          image: { type: "object" },
        },
      });

      const tabsResult = await listTabs.execute("call-tabs", {});
      expect(tabsResult.structuredContent).toMatchObject({
        ok: true,
        result: {
          command: "list_tabs",
          tabs: [{ browserId: "11111111-1111-4111-8111-111111111111" }],
        },
      });

      // Catalog keeps screenshot structuredContent metadata-only; Pi bridge attaches image.
      const rawShot = await browserCatalog.executeTool("browser_screenshot", {
        browserId: "11111111-1111-4111-8111-111111111111",
        fullPage: false,
      });
      expect(JSON.stringify(rawShot.structuredContent)).not.toContain("iVBORw0KGgo=");

      const piShot = await screenshot.execute("call-pi-shot", {
        browserId: "11111111-1111-4111-8111-111111111111",
        fullPage: false,
      });
      expect(piShot.content).toEqual([
        { type: "text", text: "Captured browser screenshot (800x600)." },
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      ]);
      expect(piShot.structuredContent).toMatchObject({
        ok: true,
        result: { command: "screenshot", width: 800, height: 600 },
        image: { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      });
    } finally {
      unregisterHost();
    }
  });

  test("handles schema-less plugin tools: structured returns object, text-only returns text, isError omits structuredContent", async () => {
    const pluginCatalog = createCatalog([
      createTool({
        name: "plugin_structured",
        group: "plugin",
        handler: async () => ({
          content: [{ type: "text", text: 'decisions_count=1\n\n{"decisions":[{"id":"D1"}]}' }],
          structuredContent: { decisions: [{ id: "D1" }] },
        }),
      }),
      createTool({
        name: "plugin_text_only",
        group: "plugin",
        handler: async () => ({
          content: [{ type: "text", text: "Plain text result" }],
        }),
      }),
      createTool({
        name: "plugin_error",
        group: "plugin",
        handler: async () => ({
          isError: true,
          content: [{ type: "text", text: "Plugin failed" }],
          structuredContent: { reason: "boom" },
        }),
      }),
    ]);

    const bridge = await startPiPaseoToolBridge({
      catalog: pluginCatalog,
      logger: createTestLogger(),
    });
    expect(bridge).not.toBeNull();
    bridges.push(bridge!);

    const ext = await loadPiExtensionBridge(bridge!.extensionConfig);
    const structuredTool = ext.registeredTools.find((tool) => tool.name === "plugin_structured")!;
    const textTool = ext.registeredTools.find((tool) => tool.name === "plugin_text_only")!;
    const errorTool = ext.registeredTools.find((tool) => tool.name === "plugin_error")!;

    expect(structuredTool.outputSchema).toEqual({});
    expect(textTool.outputSchema).toEqual({});
    expect(errorTool.outputSchema).toEqual({});

    const structuredResult = await structuredTool.execute("call-1", {});
    expect(structuredResult.structuredContent).toEqual({ decisions: [{ id: "D1" }] });

    const textResult = await textTool.execute("call-2", {});
    expect(textResult.content).toEqual([{ type: "text", text: "Plain text result" }]);
    expect(textResult).not.toHaveProperty("structuredContent");

    const errResult = await errorTool.execute("call-3", {});
    expect(errResult.isError).toBe(true);
    expect(errResult.content).toEqual([{ type: "text", text: "Plugin failed" }]);
    expect(errResult).not.toHaveProperty("structuredContent");
  });
});
