import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, test } from "vitest";
import { z } from "zod";

import { createTestLogger } from "../../../../test-utils/test-logger.js";
import {
  PaseoToolInputError,
  type PaseoToolCatalog,
  type PaseoToolDefinition,
  type PaseoToolExecutionContext,
  type PaseoToolResult,
} from "../../tools/types.js";
import {
  PI_PASEO_TOOL_NAMESPACE,
  renderPiPaseoToolsExtensionBridge,
  serializePiPaseoTools,
  startPiPaseoToolBridge,
  type PiPaseoToolBridge,
  type PiPaseoToolExtensionConfig,
} from "./host-tools.js";

const bridges: PiPaseoToolBridge[] = [];
const extraServers: Server[] = [];
const tempDirs: string[] = [];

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
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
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

interface FakePiRegisteredTool {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  exposure?: string;
  namespace?: { name: string; description?: string };
  execute: (
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
  ) => Promise<Record<string, unknown>>;
}

interface FakePiToolInfo {
  name: string;
  reachesTools?: (input: Record<string, unknown>) => "all" | readonly string[];
}

async function loadExtensionBridge(
  config: PiPaseoToolExtensionConfig,
  options?: {
    existingTools?: readonly FakePiToolInfo[];
    initialActiveTools?: readonly string[];
    restoredActiveToolsBeforeSessionStart?: readonly string[];
    omitToolApi?: boolean;
    omitRegisterTool?: boolean;
  },
) {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-pi-host-tools-ext-"));
  tempDirs.push(dir);
  const filePath = path.join(dir, "ext.mjs");
  const source = `
export default function testExtension(pi) {
  ${renderPiPaseoToolsExtensionBridge(config)}
}
`;
  writeFileSync(filePath, source, "utf8");
  const mod = (await import(
    `${pathToFileURL(filePath).href}?t=${Date.now()}-${Math.random()}`
  )) as {
    default: (pi: Record<string, unknown>) => void;
  };

  const registeredTools: FakePiRegisteredTool[] = [];
  const listeners = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  let activeTools = [...(options?.initialActiveTools ?? ["read", "bash", "edit", "write"])];
  const setActiveCalls: string[][] = [];

  const piApi: Record<string, unknown> = {
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
    },
  };

  if (!options?.omitRegisterTool) {
    piApi.registerTool = (tool: FakePiRegisteredTool) => {
      registeredTools.push(tool);
      if (tool.exposure === "direct" && !activeTools.includes(tool.name)) {
        activeTools.push(tool.name);
      }
    };
  }

  if (!options?.omitToolApi) {
    piApi.getAllTools = () => [
      ...(options?.existingTools ?? []),
      ...registeredTools.map((tool) => ({
        name: tool.name,
        exposure: tool.exposure,
        namespace: tool.namespace,
      })),
    ];
    piApi.getActiveTools = () => [...activeTools];
    piApi.setActiveTools = (names: string[]) => {
      activeTools = [...names];
      setActiveCalls.push([...names]);
    };
  }

  mod.default(piApi);
  if (options?.restoredActiveToolsBeforeSessionStart) {
    activeTools = [...options.restoredActiveToolsBeforeSessionStart];
  }

  const emit = async (event: string, payload: unknown = {}, ctx: unknown = {}) => {
    let lastResult: unknown;
    for (const handler of listeners.get(event) ?? []) {
      lastResult = await handler(payload, ctx);
    }
    return lastResult;
  };

  return {
    registeredTools,
    getActiveTools: () => [...activeTools],
    setActiveCalls,
    emit,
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

    const ext = await loadExtensionBridge(bridge!.extensionConfig, {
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

    const ext = await loadExtensionBridge(bridge!.extensionConfig, {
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

    const ext = await loadExtensionBridge(bridge!.extensionConfig, {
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

    const ext = await loadExtensionBridge(bridge!.extensionConfig, {
      existingTools: [{ name: "tool_search", reachesTools: () => "all" }],
      initialActiveTools: ["read", "bash"],
    });

    const speakTool = ext.registeredTools.find((tool) => tool.name === "speak");
    expect(speakTool?.exposure).toBe("direct");
    expect(speakTool?.namespace).toBeUndefined();

    // Simulate Pi restoring a branch where `speak` had been removed earlier, so it isn't active.
    const piRestoredWithoutSpeak = await loadExtensionBridge(bridge!.extensionConfig, {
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

    const noToolApi = await loadExtensionBridge(bridge!.extensionConfig, { omitToolApi: true });
    expect(noToolApi.registeredTools).toHaveLength(1);
    await expect(noToolApi.emit("session_start")).resolves.toBeUndefined();

    const noRegister = await loadExtensionBridge(bridge!.extensionConfig, {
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

    const ext = await loadExtensionBridge({
      baseUrl: `http://127.0.0.1:${address.port}`,
      token: "test-token",
      namespace: { ...PI_PASEO_TOOL_NAMESPACE },
      tools: [
        {
          name: "list_agents",
          label: "List Agents",
          description: "List agents",
          parameters: { type: "object", properties: {} },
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
            image: z
              .object({
                type: z.literal("image"),
                data: z.string(),
                mimeType: z.string(),
              })
              .optional(),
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
      ]),
      logger: createTestLogger(),
    });
    bridges.push(bridge!);

    const ext = await loadExtensionBridge(bridge!.extensionConfig);
    const archiveTool = ext.registeredTools.find((tool) => tool.name === "archive_workspace")!;
    const screenshotTool = ext.registeredTools.find((tool) => tool.name === "browser_screenshot")!;

    expect(archiveTool.outputSchema).toMatchObject({
      type: "object",
      properties: { workspaceId: { type: "string" } },
    });
    expect(screenshotTool.outputSchema).toMatchObject({
      type: "object",
      properties: { ok: { type: "boolean" } },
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
  });
});
