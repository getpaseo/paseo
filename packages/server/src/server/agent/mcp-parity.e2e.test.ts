import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { experimental_createMCPClient } from "ai";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";

import { AGENT_WAIT_TIMEOUT_MS } from "./mcp-shared.js";
import { ownerRequest } from "../test-utils/owner-request.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import type { AgentClient, AgentProvider, AgentSessionConfig } from "./agent-sdk-types.js";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { parseAgentMessage } from "./agent-messages/index.js";
import { createHostResolver, type HostOperations } from "./host-operations/index.js";
import { readAllAgentTimelineItems } from "./timeline/testing.js";

interface StructuredContent {
  [key: string]: unknown;
}

interface McpToolResult {
  structuredContent?: StructuredContent;
  content?: Array<{ structuredContent?: StructuredContent } | StructuredContent>;
  isError?: boolean;
}

interface McpClient {
  callTool: (input: { name: string; args?: StructuredContent }) => Promise<McpToolResult>;
  listTools: () => Promise<{ tools: Array<{ name: string }> }>;
  close: () => Promise<void>;
}

function str(val: unknown): string {
  return z.string().parse(val);
}

function recordArr(val: unknown): StructuredContent[] {
  return z.array(z.record(z.string(), z.unknown())).parse(val);
}

function expectAgentFeatureValue(snapshot: StructuredContent, featureId: string, value: unknown) {
  expect(recordArr(snapshot.features)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: featureId,
        value,
      }),
    ]),
  );
}

function strArrOptional(val: unknown): string[] | undefined {
  return z.array(z.string()).optional().parse(val);
}

function formatHostForHttpUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function buildExpectedAgentMcpUrl(params: { host: string; port: number; agentId: string }): string {
  const baseUrl = new URL(
    "/_internal/mcp/agents",
    `http://${formatHostForHttpUrl(params.host)}:${params.port}`,
  );
  baseUrl.searchParams.set("callerAgentId", params.agentId);
  return baseUrl.toString();
}

function getStructuredContent(result: McpToolResult): StructuredContent | null {
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent;
  }
  const content = result.content?.[0];
  if (content && typeof content === "object" && "structuredContent" in content) {
    if (content.structuredContent) {
      return content.structuredContent;
    }
  }
  if (content && typeof content === "object") {
    return content;
  }
  return null;
}

async function createMcpClient(url: string, authToken: string | RequestInit): Promise<McpClient> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit:
      typeof authToken === "string"
        ? { headers: { Authorization: `Bearer ${authToken}` } }
        : authToken,
  });
  const rawClient = await experimental_createMCPClient({ transport });
  const boundCallTool: McpClient["callTool"] = Reflect.get(rawClient, "callTool").bind(rawClient);
  const boundListTools: McpClient["listTools"] = Reflect.get(rawClient, "listTools").bind(
    rawClient,
  );
  return { callTool: boundCallTool, listTools: boundListTools, close: () => rawClient.close() };
}

async function callToolStructured(
  client: McpClient,
  name: string,
  args?: StructuredContent,
): Promise<StructuredContent> {
  const result = await client.callTool({ name, args: args ?? {} });
  const payload = getStructuredContent(result);
  if (!payload) {
    throw new Error(`${name} returned no structured payload`);
  }
  return payload;
}

async function expectToolError(
  client: McpClient,
  name: string,
  args: StructuredContent,
  pattern: RegExp,
): Promise<void> {
  const result = await client.callTool({ name, args });
  expect(result.isError).toBe(true);
  const contentItem = result.content?.[0];
  const contentText: string | undefined =
    contentItem != null && typeof contentItem === "object"
      ? Reflect.get(contentItem, "text")
      : undefined;
  expect(contentText ?? "").toMatch(pattern);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(options: {
  timeoutMs: number;
  intervalMs?: number;
  check: () => Promise<T | null> | T | null;
  label: string;
}): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < options.timeoutMs) {
    const result = await options.check();
    if (result !== null) {
      return result;
    }
    await sleep(options.intervalMs ?? 50);
  }
  throw new Error(`Timed out after ${options.timeoutMs}ms waiting for ${options.label}`);
}

let tempRoot: string;
let daemonHandle: TestPaseoDaemon;
let topLevelClient: McpClient;
let agentScopedClient: McpClient;
let parentAgentId: string;
let parentAgentCwd: string;
let worktreeRepoCwd: string;
let launchConfigsByProvider: Record<AgentProvider, AgentSessionConfig[]>;

const seededAgentProfile = {
  id: "ui-profile",
  name: "UI work",
  provider: "claude",
  model: "claude-test-model",
  modeId: "bypassPermissions",
  notes: "Use for UI work: components, layout, design tokens. Not for backend.",
};

function createRecordingAgentClients(): Record<AgentProvider, AgentClient> {
  const baseClients = createTestAgentClients();
  launchConfigsByProvider = {};
  const wrappedClients: Record<AgentProvider, AgentClient> = {};

  for (const [provider, client] of Object.entries(baseClients)) {
    const launchConfigs: AgentSessionConfig[] = [];
    launchConfigsByProvider[provider] = launchConfigs;
    const wrappedClient: AgentClient = {
      provider: client.provider,
      capabilities: client.capabilities,
      createSession: async (config, launchContext, options) => {
        launchConfigs.push(config);
        return await client.createSession(config, launchContext, options);
      },
      resumeSession: async (handle, overrides, launchContext) =>
        await client.resumeSession(handle, overrides, launchContext),
      fetchCatalog: async (options) => {
        const catalog = await client.fetchCatalog(options);
        if (provider !== "opencode") return catalog;
        // opencode serves a different catalog per working directory so list_models can show
        // which directory the daemon asked about.
        const id =
          options.scope === "workspace"
            ? `model-for-${path.basename(options.cwd)}`
            : "global-model";
        return { ...catalog, models: [{ provider, id, label: id, isDefault: true }] };
      },
      isAvailable: async () => await client.isAvailable(),
    };
    if (client.resolveCreateConfig) {
      wrappedClient.resolveCreateConfig = (input) => client.resolveCreateConfig!(input);
    }
    if (client.isCreateConfigUnattended) {
      wrappedClient.isCreateConfigUnattended = (input) => client.isCreateConfigUnattended!(input);
    }
    if (client.listCommands) {
      wrappedClient.listCommands = async (config) => await client.listCommands!(config);
    }
    if (client.listControls) {
      wrappedClient.listControls = async (config) => await client.listControls!(config);
    }
    if (client.listImportableSessions) {
      wrappedClient.listImportableSessions = async (options) =>
        await client.listImportableSessions!(options);
    }
    if (client.importSession) {
      wrappedClient.importSession = async (input, context) =>
        await client.importSession!(input, context);
    }
    wrappedClients[provider] = wrappedClient;
  }

  return wrappedClients;
}

async function makeCwd(prefix: string): Promise<string> {
  return await mkdtemp(path.join(tempRoot, `${prefix}-`));
}

async function createTopLevelAgent(args?: Partial<StructuredContent>): Promise<string> {
  const cwd = typeof args?.cwd === "string" ? args.cwd : await makeCwd("agent-cwd");
  const { cwd: _cwd, ...rest } = args ?? {};
  const payload = await callToolStructured(topLevelClient, "create_agent", {
    relationship: { kind: "detached" },
    workspace: { kind: "create", source: { kind: "directory", path: cwd } },
    title: "Parity agent",
    provider: "claude/claude-test-model",
    initialPrompt: "say done and stop",
    settings: { modeId: "bypassPermissions" },
    ...rest,
  });
  return str(payload.agentId);
}

async function createChildAgent(args?: Partial<StructuredContent>): Promise<string> {
  const payload = await callToolStructured(agentScopedClient, "create_agent", {
    relationship: { kind: "subagent" },
    workspace: { kind: "current" },
    title: "Parity child",
    provider: "claude/claude-test-model",
    initialPrompt: "say done and stop",
    subscribe: false,
    ...args,
  });
  return str(payload.agentId);
}

async function archiveAgentIfPresent(agentId: string | null | undefined): Promise<void> {
  if (!agentId) {
    return;
  }
  try {
    await topLevelClient.callTool({ name: "archive_agent", args: { agentId } });
  } catch {
    // ignore cleanup errors
  }
}

async function deleteScheduleIfPresent(id: string | null | undefined): Promise<void> {
  if (!id) {
    return;
  }
  try {
    await topLevelClient.callTool({ name: "delete_schedule", args: { id } });
  } catch {
    // ignore cleanup errors
  }
}

async function killTerminalIfPresent(terminalId: string | null | undefined): Promise<void> {
  if (!terminalId) {
    return;
  }
  try {
    await agentScopedClient.callTool({ name: "kill_terminal", args: { terminalId } });
  } catch {
    // ignore cleanup errors
  }
}

beforeAll(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), "mcp-parity-e2e-"));
  parentAgentCwd = await makeCwd("parent-agent-cwd");
  worktreeRepoCwd = await makeCwd("worktree-repo");

  daemonHandle = await createTestPaseoDaemon({
    agentClients: createRecordingAgentClients(),
    agentProfiles: [seededAgentProfile],
  });
  const localRequest = ownerRequest(daemonHandle.ownerEndpoint!);
  topLevelClient = await createMcpClient(
    `http://127.0.0.1:${daemonHandle.port}/_internal/mcp/agents`,
    localRequest,
  );

  const parentPayload = await callToolStructured(topLevelClient, "create_agent", {
    relationship: { kind: "detached" },
    workspace: { kind: "create", source: { kind: "directory", path: parentAgentCwd } },
    title: "MCP parity parent",
    provider: "claude/claude-test-model",
    initialPrompt: "say done and stop",
    settings: { modeId: "bypassPermissions" },
  });
  parentAgentId = str(parentPayload.agentId);

  agentScopedClient = await createMcpClient(
    `http://127.0.0.1:${daemonHandle.port}/_internal/mcp/agents?callerAgentId=${parentAgentId}`,
    localRequest,
  );

  execSync("git init -b main", { cwd: worktreeRepoCwd, stdio: "pipe" });
  execSync("git config user.email 'test@example.com'", { cwd: worktreeRepoCwd, stdio: "pipe" });
  execSync("git config user.name 'Test User'", { cwd: worktreeRepoCwd, stdio: "pipe" });
  await writeFile(path.join(worktreeRepoCwd, "README.md"), "# repo\n", "utf8");
  execSync("git add README.md", { cwd: worktreeRepoCwd, stdio: "pipe" });
  execSync("git -c commit.gpgsign=false commit -m 'init'", {
    cwd: worktreeRepoCwd,
    stdio: "pipe",
  });
}, 30_000);

afterAll(async () => {
  await archiveAgentIfPresent(parentAgentId);
  await agentScopedClient?.close();
  await topLevelClient?.close();
  await daemonHandle?.close();
  await rm(tempRoot, { recursive: true, force: true });
});

describe("Suite A: Core Fixes", () => {
  test.each([
    { relationship: "detached", reparent: false, notifications: 1 },
    { relationship: "subagent", reparent: false, notifications: 1 },
    { relationship: "subagent", reparent: true, notifications: 0 },
  ] as const)(
    "create_agent $relationship (reparent=$reparent) sends $notifications finish notification(s)",
    async ({ relationship, reparent, notifications }) => {
      let releaseChild!: () => void;
      let childReachedGate!: () => void;
      const heldTurn = new Promise<void>((resolve) => {
        releaseChild = resolve;
      });
      const childAtGate = new Promise<void>((resolve) => {
        childReachedGate = resolve;
      });
      const callerPrompts: string[] = [];
      const childPrompts: string[] = [];
      const daemon = await createTestPaseoDaemon({
        agentClients: createTestAgentClients({
          onStartTurn(prompt, config) {
            if (typeof prompt === "string" && config.title === "Notification child")
              childPrompts.push(prompt);
            if (config.provider === "claude" && typeof prompt === "string")
              callerPrompts.push(prompt);
          },
          async beforeTurnComplete(prompt) {
            if (
              typeof prompt === "string" &&
              parseAgentMessage(prompt).text === "Hold notification child"
            ) {
              childReachedGate();
              await heldTurn;
            }
          },
        }),
      });
      const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
      let mcp: McpClient | undefined;
      try {
        await client.connect();
        const caller = await client.createAgent({
          provider: "claude",
          cwd: daemon.paseoHome,
          title: "Notification caller",
          modeId: "bypassPermissions",
        });
        const manager = daemon.daemon.agentManager;
        await manager.setTitle(caller.id, "Renamed caller");
        await manager.reloadAgentSession(caller.id);
        mcp = await createMcpClient(
          buildExpectedAgentMcpUrl({
            host: "127.0.0.1",
            port: daemon.port,
            agentId: caller.id,
          }),
          ownerRequest(daemon.ownerEndpoint!),
        );
        const created = await callToolStructured(mcp, "create_agent", {
          relationship: { kind: relationship },
          workspace: { kind: "current" },
          provider: "codex/gpt-5.4",
          title: "Notification child",
          initialPrompt: "Hold notification child",
          subscribe: true,
          settings: { modeId: "full-access" },
        });
        const childId = str(created.agentId);
        await childAtGate;
        expect(daemon.daemon.agentManager.getAgent(childId)?.labels?.[PARENT_AGENT_ID_LABEL]).toBe(
          relationship === "subagent" ? caller.id : undefined,
        );
        if (reparent) {
          const other = await client.createAgent({
            provider: "claude",
            cwd: daemon.paseoHome,
            title: "Other parent",
            modeId: "bypassPermissions",
          });
          await daemon.daemon.agentManager.setLabels(childId, {
            [PARENT_AGENT_ID_LABEL]: other.id,
          });
        }
        releaseChild();
        await waitFor({
          timeoutMs: 10000,
          label: "child completion",
          check: () =>
            daemon.daemon.agentManager.getAgent(childId)?.lifecycle === "idle" ? true : null,
        });
        if (notifications) {
          await waitFor({
            timeoutMs: 10000,
            label: "caller finish notification",
            check: () => (callerPrompts.length > 0 ? true : null),
          });
          expect(parseAgentMessage(callerPrompts[0]).source).toEqual({
            kind: "agent-notification",
            agentId: childId,
            serverId: daemon.daemon.getServerId(),
            title: "Notification child",
            event: "finished",
          });
          expect(parseAgentMessage(callerPrompts[0]).text).toContain(
            "Notification child) finished.",
          );
          await waitFor({
            timeoutMs: 10000,
            label: "caller notification drained",
            check: () =>
              daemon.daemon.agentManager.getAgent(caller.id)?.lifecycle === "idle" ? true : null,
          });
        } else {
          // Allow the terminal event's asynchronous storage reads and notification dispatch to drain.
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(callerPrompts).toHaveLength(notifications);
        expect(parseAgentMessage(childPrompts[0])?.source).toMatchObject({
          title: "Renamed caller",
        });
      } finally {
        releaseChild();
        await mcp?.close();
        await client.close();
        await daemon.close();
      }
    },
    30000,
  );

  test.each([
    ["Stop", "cancelAgent"],
    ["Reload", "refreshAgent"],
  ] as const)(
    "%s tells the parent that a watched child was canceled",
    async (_action, method) => {
      let releaseChild!: () => void;
      let childReachedGate!: () => void;
      const heldTurn = new Promise<void>((resolve) => {
        releaseChild = resolve;
      });
      const childAtGate = new Promise<void>((resolve) => {
        childReachedGate = resolve;
      });
      const parentPrompts: string[] = [];
      const daemon = await createTestPaseoDaemon({
        agentClients: createTestAgentClients({
          onStartTurn(prompt, config) {
            if (config.title === "Watching parent" && typeof prompt === "string")
              parentPrompts.push(prompt);
          },
          async beforeTurnComplete(prompt) {
            if (
              typeof prompt === "string" &&
              parseAgentMessage(prompt).text === "Hold this child turn"
            ) {
              childReachedGate();
              await heldTurn;
            }
          },
        }),
      });
      const client = new DaemonClient({
        url: `ws://127.0.0.1:${daemon.port}/ws`,
        appVersion: "0.11.2",
      });
      let mcp: McpClient | undefined;
      let unsubscribe: (() => void) | undefined;
      try {
        await client.connect();
        await client.fetchAgents({ subscribe: {} });
        const parent = await client.createAgent({
          provider: "claude",
          cwd: daemon.paseoHome,
          title: "Watching parent",
          modeId: "bypassPermissions",
        });
        mcp = await createMcpClient(
          buildExpectedAgentMcpUrl({ host: "127.0.0.1", port: daemon.port, agentId: parent.id }),
          ownerRequest(daemon.ownerEndpoint!),
        );
        const created = await callToolStructured(mcp, "create_agent", {
          relationship: { kind: "subagent" },
          workspace: { kind: "current" },
          title: "Watched child",
          provider: "codex/gpt-5.4",
          initialPrompt: "Hold this child turn",
          subscribe: true,
          settings: { modeId: "full-access" },
        });
        const childId = str(created.agentId);
        await childAtGate;
        expect(daemon.daemon.agentManager.getAgent(childId)?.lifecycle).toBe("running");
        const terminalEvents: string[] = [];
        unsubscribe = daemon.daemon.agentManager.subscribe(
          (event) => {
            if (
              event.type === "agent_stream" &&
              event.agentId === childId &&
              (event.event.type === "turn_completed" || event.event.type === "turn_canceled")
            )
              terminalEvents.push(event.event.type);
          },
          { agentId: childId, replayState: false },
        );

        await client[method](childId);
        await waitFor({
          timeoutMs: 10000,
          label: "parent cancellation notification",
          check: () => (parentPrompts.length === 1 ? true : null),
        });
        const notification = parseAgentMessage(parentPrompts[0]);
        expect(terminalEvents).toEqual(["turn_canceled"]);
        expect(notification.source).toEqual({
          kind: "agent-notification",
          agentId: childId,
          serverId: daemon.daemon.getServerId(),
          title: "Watched child",
          event: "errored",
        });
        expect(notification.text).toContain(`Agent ${childId} (Watched child) was canceled.`);
        expect(notification.text).not.toContain("finished.");
        await waitFor({
          timeoutMs: 10000,
          label: "parent notification turn drained",
          check: () =>
            daemon.daemon.agentManager.getAgent(parent.id)?.lifecycle === "idle" ? true : null,
        });
        expect(parentPrompts).toHaveLength(1);
      } finally {
        releaseChild();
        unsubscribe?.();
        await mcp?.close();
        await client.close();
        await daemon.close();
      }
    },
    30000,
  );

  test("finish notification reflects a local rename after reload", async () => {
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemonHandle.port}/ws` });
    await client.connect();
    try {
      const child = await client.createAgent({
        provider: "claude",
        cwd: parentAgentCwd,
        title: "Original name",
        modeId: "bypassPermissions",
      });
      await callToolStructured(agentScopedClient, "subscribe_agent", { agentId: child.id });
      const manager = daemonHandle.daemon.agentManager;
      await manager.setTitle(child.id, "Renamed child");
      await manager.reloadAgentSession(child.id);
      await callToolStructured(agentScopedClient, "send_agent_prompt", {
        agentId: child.id,
        prompt: "say done and stop",
      });
      const notification = await waitFor({
        timeoutMs: 10000,
        label: "finish after reload",
        check: async () => {
          for (const item of await readAllAgentTimelineItems(manager, parentAgentId)) {
            if (
              item.type === "tool_call" &&
              item.name === "agent_finished" &&
              item.detail.type === "plain_text" &&
              item.detail.text.includes(child.id)
            )
              return item.detail;
          }
          return null;
        },
      });
      expect(notification.label).toBe("Renamed child");
      expect(notification.text).toContain("(Renamed child) finished.");
    } finally {
      await client.close();
    }
  });

  test.each([
    { outcome: "finished", prompt: "say done and stop", status: "idle" },
    { outcome: "errored", prompt: "Emit a turn failure", status: "error" },
  ])(
    "a watched child still reports $outcome after send_agent_prompt",
    async ({ outcome, prompt, status }) => {
      const childId = await createChildAgent({
        title: "Follow-up child",
        settings: { modeId: "bypassPermissions" },
      });
      try {
        await waitFor({
          timeoutMs: 10000,
          label: "initial child turn completed",
          check: () =>
            daemonHandle.daemon.agentManager.getAgent(childId)?.lifecycle === "idle" ? true : null,
        });
        await callToolStructured(agentScopedClient, "subscribe_agent", {
          agentId: childId,
        });
        await callToolStructured(agentScopedClient, "send_agent_prompt", {
          agentId: childId,
          prompt,
        });
        const notifications = await waitFor({
          timeoutMs: 10000,
          label: `${outcome} notification`,
          check: async () => {
            const items = (
              await readAllAgentTimelineItems(daemonHandle.daemon.agentManager, parentAgentId)
            ).filter(
              (item) =>
                item.type === "tool_call" &&
                item.detail.type === "plain_text" &&
                item.detail.label === "Follow-up child" &&
                // Each case creates its own child under the same title and parent.
                item.detail.text.includes(childId),
            );
            return items.length > 0 ? items : null;
          },
        });
        expect(notifications).toEqual([
          {
            type: "tool_call",
            callId: expect.stringMatching(/^paseo-agent-message:/),
            name: `agent_${outcome}`,
            status: "completed",
            error: null,
            detail: {
              type: "plain_text",
              label: "Follow-up child",
              text: expect.stringContaining(`${childId} (Follow-up child) ${outcome}.`),
              icon: "bot",
            },
          },
        ]);
        expect(daemonHandle.daemon.agentManager.getAgent(childId)?.lifecycle).toBe(status);
      } finally {
        await archiveAgentIfPresent(childId);
      }
    },
    30000,
  );

  test("AGENT_WAIT_TIMEOUT_MS is 30000", () => {
    expect(AGENT_WAIT_TIMEOUT_MS).toBe(30_000);
  });

  test("create_agent with callerAgentId sets the parent agent label", async () => {
    let agentId: string | null = null;
    try {
      agentId = await createChildAgent();
      const snapshot = daemonHandle.daemon.agentManager.getAgent(agentId);
      expect(snapshot?.labels).toMatchObject({
        [PARENT_AGENT_ID_LABEL]: parentAgentId,
      });
    } finally {
      await archiveAgentIfPresent(agentId);
    }
  });

  test("create_agent with detached relationship omits the parent agent label", async () => {
    let agentId: string | null = null;
    try {
      agentId = await createChildAgent({ relationship: { kind: "detached" } });
      const snapshot = daemonHandle.daemon.agentManager.getAgent(agentId);
      expect(snapshot?.labels?.[PARENT_AGENT_ID_LABEL]).toBeUndefined();
    } finally {
      await archiveAgentIfPresent(agentId);
    }
  });

  test("agentManager.createAgent injects paseo MCP using the daemon listen target", async () => {
    let agentId: string | null = null;
    try {
      const listenTarget = daemonHandle.daemon.getListenTarget();
      expect(listenTarget?.type).toBe("tcp");
      const cwd = await makeCwd("manager-direct-agent-cwd");

      const snapshot = await daemonHandle.daemon.agentManager.createAgent(
        {
          provider: "claude",
          cwd,
          title: "Manager direct parity agent",
          modeId: "bypassPermissions",
        },
        undefined,
        { workspaceId: undefined },
      );
      agentId = snapshot.id;

      const expectedUrl = new URL(
        "/_internal/mcp/agents",
        `http://${formatHostForHttpUrl(listenTarget!.host)}:${listenTarget!.port}`,
      ).toString();
      const expectedToken = daemonHandle.daemon.agentManager.getAgentMcpToken(agentId);
      expect(expectedToken).toBeTruthy();

      const launchConfig = launchConfigsByProvider.claude
        ?.toReversed()
        .find((config) => config.cwd === cwd);
      expect(launchConfig?.mcpServers).toMatchObject({
        paseo: {
          type: "http",
          url: expectedUrl,
          headers: { Authorization: `Bearer ${expectedToken!}` },
        },
      });
      expect(snapshot.config.mcpServers?.paseo).toBeUndefined();

      const liveAgent = daemonHandle.daemon.agentManager.getAgent(agentId);
      expect(liveAgent?.config.mcpServers?.paseo).toBeUndefined();
    } finally {
      await archiveAgentIfPresent(agentId);
    }
  });

  test("create_agent accepts provider/model syntax", async () => {
    let agentId: string | null = null;
    try {
      agentId = await createTopLevelAgent({ provider: "claude/claude-test-model" });
      const snapshot = daemonHandle.daemon.agentManager.getAgent(agentId);
      expect(snapshot?.config.model).toBe("claude-test-model");
    } finally {
      await archiveAgentIfPresent(agentId);
    }
  });

  test("create_agent accepts provider features over MCP", async () => {
    let agentId: string | null = null;
    try {
      agentId = await createTopLevelAgent({ settings: { features: { test_feature: true } } });
      const status = await callToolStructured(topLevelClient, "get_agent_status", { agentId });
      const snapshot = z.record(z.string(), z.unknown()).parse(status.snapshot);
      expectAgentFeatureValue(snapshot, "test_feature", true);
    } finally {
      await archiveAgentIfPresent(agentId);
    }
  });

  test("agent-scoped create_agent accepts provider features over MCP", async () => {
    let agentId: string | null = null;
    try {
      agentId = await createChildAgent({
        provider: "claude/claude-test-model",
        settings: { features: { test_feature: true } },
      });
      const status = await callToolStructured(topLevelClient, "get_agent_status", { agentId });
      const snapshot = z.record(z.string(), z.unknown()).parse(status.snapshot);
      expectAgentFeatureValue(snapshot, "test_feature", true);
    } finally {
      await archiveAgentIfPresent(agentId);
    }
  });

  test("update_agent updates provider features over MCP", async () => {
    let agentId: string | null = null;
    try {
      agentId = await createTopLevelAgent({ settings: { features: { test_feature: false } } });
      const updated = await callToolStructured(topLevelClient, "update_agent", {
        agentId,
        settings: { features: { test_feature: true } },
      });
      expect(updated.success).toBe(true);
      const status = await callToolStructured(topLevelClient, "get_agent_status", { agentId });
      const snapshot = z.record(z.string(), z.unknown()).parse(status.snapshot);
      expectAgentFeatureValue(snapshot, "test_feature", true);
    } finally {
      await archiveAgentIfPresent(agentId);
    }
  });

  test("inspect_provider returns draft provider features over MCP", async () => {
    const payload = await callToolStructured(topLevelClient, "inspect_provider", {
      provider: "claude",
      cwd: parentAgentCwd,
      settings: {
        model: "claude-test-model",
        features: { test_feature: true },
      },
    });

    expect(payload.provider).toBe("claude");
    expect(payload.selectedModel).toBe("claude-test-model");
    expect(recordArr(payload.features)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "toggle",
          id: "test_feature",
          value: true,
        }),
      ]),
    );
  });

  test("create_agent accepts labels param", async () => {
    let agentId: string | null = null;
    try {
      agentId = await createTopLevelAgent({ labels: { team: "infra" } });
      const snapshot = daemonHandle.daemon.agentManager.getAgent(agentId);
      expect(snapshot?.labels).toMatchObject({ team: "infra" });
    } finally {
      await archiveAgentIfPresent(agentId);
    }
  });

  test("archive_agent archives an agent", async () => {
    let agentId: string | null = null;
    try {
      agentId = await createTopLevelAgent();
      const archivedAgentId = agentId;
      await callToolStructured(topLevelClient, "archive_agent", { agentId });
      agentId = null;

      const agents = daemonHandle.daemon.agentManager.listAgents();
      expect(agents.some((agent) => agent.id === archivedAgentId)).toBe(false);
    } finally {
      await archiveAgentIfPresent(agentId);
    }
  });

  test("update_agent updates name and labels", async () => {
    let agentId: string | null = null;
    try {
      agentId = await createTopLevelAgent();
      await callToolStructured(topLevelClient, "update_agent", {
        agentId,
        name: "Renamed parity agent",
        labels: { team: "infra", surface: "mcp" },
      });

      const stored = await daemonHandle.daemon.agentStorage.get(agentId);
      const snapshot = daemonHandle.daemon.agentManager.getAgent(agentId);
      expect(stored?.title).toBe("Renamed parity agent");
      expect(snapshot?.labels).toMatchObject({
        team: "infra",
        surface: "mcp",
      });
    } finally {
      await archiveAgentIfPresent(agentId);
    }
  });
});

describe("Suite B: Terminal Tools", () => {
  test("create_terminal and list_terminals", async () => {
    let terminalId: string | null = null;
    try {
      const created = await callToolStructured(agentScopedClient, "create_terminal", {
        name: "Parity terminal",
      });
      terminalId = str(created.id);

      const listed = await callToolStructured(agentScopedClient, "list_terminals");
      const terminals = recordArr(listed.terminals);
      expect(terminals).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: terminalId,
            name: "Parity terminal",
            cwd: parentAgentCwd,
          }),
        ]),
      );
    } finally {
      await killTerminalIfPresent(terminalId);
    }
  });

  test("send_terminal_keys and capture_terminal", async () => {
    let terminalId: string | null = null;
    try {
      const created = await callToolStructured(agentScopedClient, "create_terminal", {
        name: "Parity capture terminal",
      });
      terminalId = str(created.id);

      await callToolStructured(agentScopedClient, "send_terminal_keys", {
        terminalId,
        keys: "echo hello\r",
        literal: true,
      });
      await sleep(500);

      const captured = await waitFor({
        timeoutMs: 10_000,
        intervalMs: 100,
        label: "terminal output to contain hello",
        check: async () => {
          const payload = await callToolStructured(agentScopedClient, "capture_terminal", {
            terminalId,
            scrollback: true,
          });
          const lines = strArrOptional(payload.lines) ?? [];
          return lines.some((line) => line.includes("hello")) ? payload : null;
        },
      });

      expect(captured.lines).toEqual(expect.arrayContaining([expect.stringContaining("hello")]));
    } finally {
      await killTerminalIfPresent(terminalId);
    }
  });

  test("kill_terminal removes terminal", async () => {
    let terminalId: string | null = null;
    try {
      const created = await callToolStructured(agentScopedClient, "create_terminal", {
        name: "Parity kill terminal",
      });
      terminalId = str(created.id);

      await callToolStructured(agentScopedClient, "kill_terminal", { terminalId });
      terminalId = null;

      const listed = await waitFor({
        timeoutMs: 5_000,
        intervalMs: 100,
        label: "terminal removal",
        check: async () => {
          const payload = await callToolStructured(agentScopedClient, "list_terminals");
          const terminals = recordArr(payload.terminals);
          return terminals.some((terminal) => terminal.id === created.id) ? null : payload;
        },
      });
      const terminals = recordArr(listed.terminals);
      expect(terminals.some((terminal) => terminal.id === created.id)).toBe(false);
    } finally {
      await killTerminalIfPresent(terminalId);
    }
  });

  test("kill_terminal with invalid id throws", async () => {
    await expectToolError(
      agentScopedClient,
      "kill_terminal",
      { terminalId: "missing-terminal-id" },
      /not found/i,
    );
  });
});

describe("Suite C: Schedule Tools", () => {
  test.each(["host", "agent"])(
    "binds, rebinds and clears an existing workspace through %s MCP",
    async (scope) => {
      const mcp = scope === "host" ? topLevelClient : agentScopedClient;
      const workspaces = [];
      let id: string | null = null;
      try {
        for (const title of ["Reports", "Monthly reports"]) {
          workspaces.push(
            await callToolStructured(topLevelClient, "create_workspace", {
              isolation: "local",
              path: await makeCwd("schedule-workspace"),
              title,
            }),
          );
        }
        const [first, second] = workspaces;
        const created = await callToolStructured(mcp, "create_schedule", {
          prompt: "Write a report",
          cron: "0 9 * * *",
          ...(scope === "host" ? { provider: "claude" } : {}),
          workspaceId: first.workspaceId,
        });
        id = str(created.id);
        expect(created.target).toMatchObject({
          config: { workspaceId: first.workspaceId, cwd: first.cwd },
        });
        const rebound = await callToolStructured(mcp, "update_schedule", {
          id,
          workspaceId: second.workspaceId,
        });
        expect(rebound.target).toMatchObject({
          config: { workspaceId: second.workspaceId, cwd: second.cwd },
        });
        await expectToolError(mcp, "update_schedule", { id, workspaceId: null }, /requires cwd/);
        const cleared = await callToolStructured(mcp, "update_schedule", {
          id,
          workspaceId: null,
          cwd: first.cwd,
        });
        expect(cleared.target).toMatchObject({ config: { cwd: first.cwd } });
        expect(cleared.target).not.toHaveProperty("config.workspaceId");
      } finally {
        await deleteScheduleIfPresent(id);
        for (const workspace of workspaces) {
          await topLevelClient.callTool({
            name: "archive_workspace",
            args: { workspaceId: workspace.workspaceId },
          });
        }
      }
    },
  );

  test("create_schedule and list_schedules", async () => {
    let scheduleId: string | null = null;
    try {
      const created = await callToolStructured(topLevelClient, "create_schedule", {
        prompt: "say hello",
        cron: "*/5 * * * *",
        name: "Parity schedule list",
        provider: "claude",
      });
      scheduleId = str(created.id);

      const listed = await callToolStructured(topLevelClient, "list_schedules");
      const schedules = recordArr(listed.schedules);
      expect(schedules).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: scheduleId,
            name: "Parity schedule list",
          }),
        ]),
      );
    } finally {
      await deleteScheduleIfPresent(scheduleId);
    }
  });

  test("create_schedule accepts provider/model syntax", async () => {
    let scheduleId: string | null = null;
    try {
      const created = await callToolStructured(topLevelClient, "create_schedule", {
        prompt: "say hello",
        cron: "*/5 * * * *",
        name: "Parity provider schedule",
        provider: "codex/gpt-5.4",
      });
      scheduleId = str(created.id);
      expect(created.target).toMatchObject({
        type: "new-agent",
        config: {
          provider: "codex",
          model: "gpt-5.4",
        },
      });
    } finally {
      await deleteScheduleIfPresent(scheduleId);
    }
  });

  test("create_schedule and update_schedule set archive on finish", async () => {
    let scheduleId: string | null = null;
    try {
      const createArgs = {
        prompt: "say hello",
        cron: "*/5 * * * *",
        name: "Parity archive on finish schedule",
        provider: "claude",
      };
      const created = await callToolStructured(topLevelClient, "create_schedule", createArgs);
      scheduleId = str(created.id);
      expect(created.target).toMatchObject({ type: "new-agent", config: {} });
      expect(created.target).not.toHaveProperty("config.archiveOnFinish");

      const recreated = await callToolStructured(topLevelClient, "create_schedule", {
        ...createArgs,
        archiveOnFinish: false,
      });
      expect(recreated.id).toBe(scheduleId);
      expect(recreated.target).toMatchObject({ config: { archiveOnFinish: false } });

      for (const archiveOnFinish of [true, false]) {
        const updated = await callToolStructured(topLevelClient, "update_schedule", {
          id: scheduleId,
          archiveOnFinish,
        });
        expect(updated.target).toMatchObject({ config: { archiveOnFinish } });
      }

      const listed = await callToolStructured(topLevelClient, "list_schedules", {});
      const named = recordArr(listed.schedules).filter(
        (schedule) => schedule.name === createArgs.name,
      );
      expect(named).toHaveLength(1);
    } finally {
      await deleteScheduleIfPresent(scheduleId);
    }
  });

  test("inspect_schedule returns details", async () => {
    let scheduleId: string | null = null;
    try {
      const created = await callToolStructured(topLevelClient, "create_schedule", {
        prompt: "say hello",
        cron: "*/5 * * * *",
        name: "Parity inspect schedule",
        provider: "claude",
      });
      scheduleId = str(created.id);

      const inspected = await callToolStructured(topLevelClient, "inspect_schedule", {
        id: scheduleId,
      });
      expect(inspected).toMatchObject({
        id: scheduleId,
        name: "Parity inspect schedule",
        prompt: "say hello",
        status: "active",
      });
    } finally {
      await deleteScheduleIfPresent(scheduleId);
    }
  });

  test("pause and resume schedule", async () => {
    let scheduleId: string | null = null;
    try {
      const created = await callToolStructured(topLevelClient, "create_schedule", {
        prompt: "say hello",
        cron: "*/5 * * * *",
        name: "Parity pause schedule",
        provider: "claude",
      });
      scheduleId = str(created.id);

      await callToolStructured(topLevelClient, "pause_schedule", { id: scheduleId });
      const paused = await callToolStructured(topLevelClient, "inspect_schedule", {
        id: scheduleId,
      });
      expect(paused.status).toBe("paused");

      await callToolStructured(topLevelClient, "resume_schedule", { id: scheduleId });
      const resumed = await callToolStructured(topLevelClient, "inspect_schedule", {
        id: scheduleId,
      });
      expect(resumed.status).toBe("active");
    } finally {
      await deleteScheduleIfPresent(scheduleId);
    }
  });

  test("delete_schedule removes schedule", async () => {
    let scheduleId: string | null = null;
    try {
      const created = await callToolStructured(topLevelClient, "create_schedule", {
        prompt: "say hello",
        cron: "*/5 * * * *",
        name: "Parity delete schedule",
        provider: "claude",
      });
      scheduleId = str(created.id);

      await callToolStructured(topLevelClient, "delete_schedule", { id: scheduleId });
      scheduleId = null;

      const listed = await callToolStructured(topLevelClient, "list_schedules");
      const schedules = recordArr(listed.schedules);
      expect(schedules.some((schedule) => schedule.id === created.id)).toBe(false);
    } finally {
      await deleteScheduleIfPresent(scheduleId);
    }
  });

  test("create_heartbeat targets the scoped agent", async () => {
    let scheduleId: string | null = null;
    try {
      const created = await callToolStructured(agentScopedClient, "create_heartbeat", {
        prompt: "say hello",
        cron: "*/5 * * * *",
        name: "Parity heartbeat",
      });
      scheduleId = str(created.id);
      expect(created.target).toMatchObject({
        type: "agent",
        agentId: parentAgentId,
      });
    } finally {
      await deleteScheduleIfPresent(scheduleId);
    }
  });

  test("create_schedule on agent MCP accepts provider/model override for new-agent", async () => {
    let scheduleId: string | null = null;
    try {
      const created = await callToolStructured(agentScopedClient, "create_schedule", {
        prompt: "say hello",
        cron: "*/5 * * * *",
        provider: "codex/gpt-5.4",
      });
      scheduleId = str(created.id);
      expect(created.target).toMatchObject({
        type: "new-agent",
        config: {
          provider: "codex",
          model: "gpt-5.4",
        },
      });
    } finally {
      await deleteScheduleIfPresent(scheduleId);
    }
  });

  test("create_heartbeat is omitted without callerAgentId", async () => {
    const listed = await topLevelClient.listTools();
    expect(listed.tools.some((tool) => tool.name === "create_heartbeat")).toBe(false);
    await expect(
      topLevelClient.callTool({
        name: "create_heartbeat",
        args: {
          prompt: "say hello",
          cron: "*/5 * * * *",
        },
      }),
    ).rejects.toThrow(/create_heartbeat/i);
  });
});

describe("Suite D: Provider Tools", () => {
  test("list_providers returns providers", async () => {
    const payload = await callToolStructured(topLevelClient, "list_providers");
    const providers = recordArr(payload.providers);
    expect(Array.isArray(providers)).toBe(true);
    expect(providers.length).toBeGreaterThan(0);
    expect(providers[0]).toEqual(
      expect.objectContaining({
        id: expect.any(String),
        label: expect.any(String),
        modes: expect.any(Array),
      }),
    );
  });

  test("list_models returns models for provider", async () => {
    const payload = await callToolStructured(topLevelClient, "list_models", {
      provider: "claude",
    });
    expect(payload.provider).toBe("claude");
    expect(Array.isArray(payload.models)).toBe(true);
  });

  test("list_models uses the caller's workspace and keeps top-level discovery global", async () => {
    const cwdA = await makeCwd("list-models-a");
    const cwdB = await makeCwd("list-models-b");
    const agentA = await createTopLevelAgent({ cwd: cwdA });
    const agentB = await createTopLevelAgent({ cwd: cwdB });
    const localRequest = ownerRequest(daemonHandle.ownerEndpoint!);
    const clientA = await createMcpClient(
      `http://127.0.0.1:${daemonHandle.port}/_internal/mcp/agents?callerAgentId=${agentA}`,
      localRequest,
    );
    const clientB = await createMcpClient(
      `http://127.0.0.1:${daemonHandle.port}/_internal/mcp/agents?callerAgentId=${agentB}`,
      localRequest,
    );
    try {
      const modelIds = async (client: McpClient) =>
        recordArr(
          (await callToolStructured(client, "list_models", { provider: "opencode" })).models,
        ).map((model) => model.id);
      expect(await modelIds(clientA)).toEqual([`model-for-${path.basename(cwdA)}`]);
      expect(await modelIds(clientB)).toEqual([`model-for-${path.basename(cwdB)}`]);
      expect(await modelIds(topLevelClient)).toEqual(["global-model"]);
    } finally {
      await clientA.close();
      await clientB.close();
      for (const agentId of [agentA, agentB]) {
        const status = await callToolStructured(topLevelClient, "get_agent_status", { agentId });
        await archiveAgentIfPresent(agentId);
        await topLevelClient
          .callTool({
            name: "archive_workspace",
            args: { workspaceId: str((status.snapshot as StructuredContent).workspaceId) },
          })
          .catch(() => undefined);
      }
    }
  });

  test("list_profiles returns configured agent profiles, including notes", async () => {
    const payload = await callToolStructured(topLevelClient, "list_profiles");
    const profiles = recordArr(payload.profiles);
    expect(profiles).toEqual([seededAgentProfile]);
  });
});

describe("Suite E: Workspace Tools", () => {
  test.each([false, true])(
    "archive_workspace respects force=%s for untracked files",
    async (force) => {
      const created = await callToolStructured(topLevelClient, "create_workspace", {
        isolation: "worktree",
        path: worktreeRepoCwd,
        baseBranch: "main",
        branchName: `parity-archive-${force}`,
      });
      const workspaceId = str(created.workspaceId);
      const cwd = str(created.cwd);
      const file = path.join(cwd, "untracked.txt");
      await writeFile(file, "keep this file");

      if (force) {
        const result = await callToolStructured(topLevelClient, "archive_workspace", {
          workspaceId,
          force: true,
        });
        expect(result.removedDirectory).toBe(true);
        await expect(readFile(file, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        const response = await topLevelClient.callTool({
          name: "archive_workspace",
          args: { workspaceId },
        });
        expect(response.isError).toBe(true);
        const text = response.content
          .filter((item): item is { type: "text"; text: string } => item.type === "text")
          .map((item) => item.text)
          .join("\n");
        expect(text).toContain("1 file has uncommitted changes that will be deleted.");
        expect(text).toContain("Nothing was changed.");
        await expect(readFile(file, "utf8")).resolves.toBe("keep this file");
        const remaining = await callToolStructured(topLevelClient, "list_workspaces", {});
        expect(recordArr(remaining.workspaces).map((workspace) => workspace.workspaceId)).toContain(
          workspaceId,
        );
        // Clean up so the worktree does not linger for later tests.
        await callToolStructured(topLevelClient, "archive_workspace", {
          workspaceId,
          force: true,
        });
      }
    },
  );

  test("background worktree creation, discovery and archive use ordinary workspace ownership", async () => {
    const created = await callToolStructured(topLevelClient, "create_workspace", {
      isolation: "worktree",
      path: worktreeRepoCwd,
      baseBranch: "main",
      branchName: `parity-background-${Date.now()}`,
      background: true,
    });
    const workspaceId = str(created.workspaceId);
    try {
      expect(created.background).toBe(true);
      const ordinary = await callToolStructured(topLevelClient, "list_workspaces", {});
      expect(
        recordArr(ordinary.workspaces).map((workspace) => workspace.workspaceId),
      ).not.toContain(workspaceId);
      const inclusive = await callToolStructured(topLevelClient, "list_workspaces", {
        includeBackground: true,
      });
      expect(recordArr(inclusive.workspaces)).toContainEqual(
        expect.objectContaining({ workspaceId, background: true }),
      );
      const child = await callToolStructured(topLevelClient, "create_agent", {
        workspaceId,
        title: "Background worker",
        provider: "claude/claude-test-model",
        initialPrompt: "Say done.",
      });
      const agentId = str(child.agentId);
      const workerClient = await createMcpClient(
        `http://127.0.0.1:${daemonHandle.port}/_internal/mcp/agents?callerAgentId=${agentId}`,
        ownerRequest(daemonHandle.ownerEndpoint!),
      );
      let terminalId: string;
      try {
        const terminal = await callToolStructured(workerClient, "create_terminal", {
          name: "Background terminal",
        });
        terminalId = str(terminal.id);
        expect(terminal.cwd).toBe(created.cwd);
      } finally {
        await workerClient.close();
      }
      const status = await callToolStructured(topLevelClient, "get_agent_status", { agentId });
      expect((status.snapshot as StructuredContent).workspaceId).toBe(workspaceId);
      const archived = await callToolStructured(topLevelClient, "archive_workspace", {
        workspaceId,
      });
      expect(archived.archivedAgentIds).toContain(agentId);
      const terminals = await callToolStructured(topLevelClient, "list_terminals", { all: true });
      expect(recordArr(terminals.terminals).map((terminal) => terminal.id)).not.toContain(
        terminalId,
      );
      const remaining = await callToolStructured(topLevelClient, "list_workspaces", {
        includeBackground: true,
      });
      expect(
        recordArr(remaining.workspaces).map((workspace) => workspace.workspaceId),
      ).not.toContain(workspaceId);
    } finally {
      await topLevelClient
        .callTool({ name: "archive_workspace", args: { workspaceId } })
        .catch(() => undefined);
    }
  }, 30_000);

  test("agent-scoped workspace creation inherits visibility and permits an explicit false override", async () => {
    const parentWorkspace = await callToolStructured(topLevelClient, "create_workspace", {
      isolation: "local",
      path: worktreeRepoCwd,
      background: true,
    });
    const parentWorkspaceId = str(parentWorkspace.workspaceId);
    let scoped: McpClient | null = null;
    const ownedWorkspaces: string[] = [parentWorkspaceId];
    try {
      const parent = await callToolStructured(topLevelClient, "create_agent", {
        workspaceId: parentWorkspaceId,
        title: "Background parent",
        provider: "claude/claude-test-model",
        initialPrompt: "Say done.",
      });
      scoped = await createMcpClient(
        `http://127.0.0.1:${daemonHandle.port}/_internal/mcp/agents?callerAgentId=${str(parent.agentId)}`,
        ownerRequest(daemonHandle.ownerEndpoint!),
      );
      const inherited = await callToolStructured(scoped, "create_workspace", {
        isolation: "local",
      });
      ownedWorkspaces.push(str(inherited.workspaceId));
      expect(inherited.background).toBe(true);
      expect(inherited.parentWorkspaceId).toBe(parentWorkspaceId);
      const visible = await callToolStructured(scoped, "create_workspace", {
        isolation: "local",
        background: false,
      });
      ownedWorkspaces.push(str(visible.workspaceId));
      expect(visible.background).toBe(false);
      expect(visible.parentWorkspaceId).toBe(parentWorkspaceId);
      const worktree = await callToolStructured(scoped, "create_workspace", {
        isolation: "worktree",
        branchName: "parentage-child",
        baseBranch: "main",
        background: false,
      });
      ownedWorkspaces.push(str(worktree.workspaceId));
      expect(worktree.parentWorkspaceId).toBe(parentWorkspaceId);
      const client = new DaemonClient({ url: `ws://127.0.0.1:${daemonHandle.port}/ws` });
      try {
        await client.connect();
        const created = await client.createWorkspace({
          source: { kind: "directory", path: worktreeRepoCwd },
          callerAgentId: str(parent.agentId),
          background: false,
        });
        const workspaceId = str(created.workspace?.id);
        ownedWorkspaces.push(workspaceId);
        expect(created.workspace?.parentWorkspaceId).toBe(parentWorkspaceId);
        const listed = await client.fetchWorkspaces();
        expect(listed.entries).toContainEqual(
          expect.objectContaining({
            id: workspaceId,
            parentWorkspaceId: parentWorkspaceId,
          }),
        );
      } finally {
        await client.close();
      }
    } finally {
      await scoped?.close();
      for (const workspaceId of ownedWorkspaces.toReversed())
        await topLevelClient
          .callTool({ name: "archive_workspace", args: { workspaceId } })
          .catch(() => undefined);
    }
  }, 30_000);

  test("workspace metadata create, update, delete, list, and live snapshot work end-to-end over MCP", async () => {
    const created = await callToolStructured(topLevelClient, "create_workspace", {
      isolation: "local",
      path: worktreeRepoCwd,
      title: "Metadata flow",
      metadata: {
        issues: ["https://github.com/getpaseo/paseo/issues/10"],
        body: "Initial body",
      },
    });
    const workspaceId = str(created.workspaceId);
    expect(created.metadata).toEqual({
      issues: ["https://github.com/getpaseo/paseo/issues/10"],
      body: "Initial body",
    });

    let scoped: McpClient | null = null;
    const daemonClient = new DaemonClient({ url: `ws://127.0.0.1:${daemonHandle.port}/ws` });
    try {
      const listedBefore = await callToolStructured(topLevelClient, "list_workspaces", {});
      expect(recordArr(listedBefore.workspaces)).toContainEqual(
        expect.objectContaining({
          workspaceId,
          name: "Metadata flow",
          hasMetadata: true,
        }),
      );
      const listedBeforeRow = recordArr(listedBefore.workspaces).find(
        (entry) => entry.workspaceId === workspaceId,
      );
      expect(listedBeforeRow).not.toHaveProperty("metadata");

      const inspectedBefore = await callToolStructured(topLevelClient, "inspect_workspace", {
        workspaceId,
      });
      expect(inspectedBefore).toMatchObject({
        workspaceId,
        title: "Metadata flow",
        metadata: {
          issues: ["https://github.com/getpaseo/paseo/issues/10"],
          body: "Initial body",
        },
      });

      const child = await callToolStructured(topLevelClient, "create_agent", {
        workspaceId,
        title: "Metadata worker",
        provider: "claude/claude-test-model",
        initialPrompt: "Say done.",
      });
      scoped = await createMcpClient(
        `http://127.0.0.1:${daemonHandle.port}/_internal/mcp/agents?callerAgentId=${str(child.agentId)}`,
        ownerRequest(daemonHandle.ownerEndpoint!),
      );

      // Omit workspaceId to update caller's workspace; clear body with null and update issues.
      const patched = await callToolStructured(scoped, "update_workspace", {
        metadata: {
          issues: [
            "https://github.com/getpaseo/paseo/issues/10",
            "https://github.com/getpaseo/paseo/issues/20",
          ],
          notes: "Added second issue",
          body: null,
        },
      });
      expect(patched).toMatchObject({
        workspaceId,
        title: "Metadata flow",
        metadata: {
          issues: [
            "https://github.com/getpaseo/paseo/issues/10",
            "https://github.com/getpaseo/paseo/issues/20",
          ],
          notes: "Added second issue",
        },
      });

      const inspectedScoped = await callToolStructured(scoped, "inspect_workspace", {});
      expect(inspectedScoped).toMatchObject({
        workspaceId,
        title: "Metadata flow",
        metadata: {
          issues: [
            "https://github.com/getpaseo/paseo/issues/10",
            "https://github.com/getpaseo/paseo/issues/20",
          ],
          notes: "Added second issue",
        },
      });

      const listedAfter = await callToolStructured(topLevelClient, "list_workspaces", {});
      expect(recordArr(listedAfter.workspaces)).toContainEqual(
        expect.objectContaining({
          workspaceId,
          hasMetadata: true,
        }),
      );

      await daemonClient.connect();
      const snapshots = await daemonClient.fetchWorkspaces();
      expect(snapshots.entries).toContainEqual(
        expect.objectContaining({
          id: workspaceId,
          metadata: {
            issues: [
              "https://github.com/getpaseo/paseo/issues/10",
              "https://github.com/getpaseo/paseo/issues/20",
            ],
            notes: "Added second issue",
          },
        }),
      );
    } finally {
      await daemonClient.close().catch(() => undefined);
      await scoped?.close().catch(() => undefined);
      await topLevelClient
        .callTool({ name: "archive_workspace", args: { workspaceId } })
        .catch(() => undefined);
    }
  }, 30_000);

  test("a background agent's children and workspaces are background unless it overrides", async () => {
    const visibleAgentId = await createTopLevelAgent();
    const workspaceId = daemonHandle.daemon.agentManager.getAgent(visibleAgentId)?.workspaceId;
    const caller = await callToolStructured(topLevelClient, "create_agent", {
      workspaceId,
      title: "Background caller",
      provider: "claude/claude-test-model",
      initialPrompt: "Say done.",
      background: true,
    });
    const callerId = str(caller.agentId);
    const background = (agentId: string) =>
      daemonHandle.daemon.agentManager.getAgent(agentId)?.background;
    expect(background(callerId)).toBe(true);
    const scoped = await createMcpClient(
      `http://127.0.0.1:${daemonHandle.port}/_internal/mcp/agents?callerAgentId=${callerId}`,
      ownerRequest(daemonHandle.ownerEndpoint!),
    );
    const ownedWorkspaces: string[] = [];
    try {
      const inheritedChild = await callToolStructured(scoped, "create_agent", {
        relationship: { kind: "subagent" },
        workspace: { kind: "current" },
        title: "Inherited child",
        provider: "claude/claude-test-model",
        initialPrompt: "Say done.",
        subscribe: false,
      });
      expect(background(str(inheritedChild.agentId))).toBe(true);
      const visibleChild = await callToolStructured(scoped, "create_agent", {
        relationship: { kind: "subagent" },
        workspace: { kind: "current" },
        title: "Visible child",
        provider: "claude/claude-test-model",
        initialPrompt: "Say done.",
        subscribe: false,
        background: false,
      });
      expect(background(str(visibleChild.agentId))).toBe(false);
      const inheritedWorkspace = await callToolStructured(scoped, "create_workspace", {
        isolation: "local",
      });
      ownedWorkspaces.push(str(inheritedWorkspace.workspaceId));
      expect(inheritedWorkspace.background).toBe(true);
    } finally {
      await scoped.close();
      await archiveAgentIfPresent(callerId);
      await archiveAgentIfPresent(visibleAgentId);
      for (const id of ownedWorkspaces)
        await topLevelClient
          .callTool({ name: "archive_workspace", args: { workspaceId: id } })
          .catch(() => undefined);
    }
  });

  test("a background subagent stays out of default lists, notifies its parent and archives with it", async () => {
    const callerPrompts: string[] = [];
    const daemon = await createTestPaseoDaemon({
      agentClients: createTestAgentClients({
        onStartTurn(prompt, config) {
          if (config.title === "Background parent" && typeof prompt === "string")
            callerPrompts.push(prompt);
        },
      }),
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    let mcp: McpClient | undefined;
    try {
      await client.connect();
      const caller = await client.createAgent({
        provider: "claude",
        cwd: daemon.paseoHome,
        title: "Background parent",
        modeId: "bypassPermissions",
      });
      mcp = await createMcpClient(
        buildExpectedAgentMcpUrl({ host: "127.0.0.1", port: daemon.port, agentId: caller.id }),
        ownerRequest(daemon.ownerEndpoint!),
      );
      const created = await callToolStructured(mcp, "create_agent", {
        relationship: { kind: "subagent" },
        workspace: { kind: "current" },
        provider: "codex/gpt-5.4",
        title: "Background child",
        initialPrompt: "say done and stop",
        subscribe: true,
        background: true,
        settings: { modeId: "full-access" },
      });
      const childId = str(created.agentId);
      expect((await client.fetchAgent(childId))?.agent).toMatchObject({
        background: true,
        workspaceId: caller.workspaceId,
        labels: { [PARENT_AGENT_ID_LABEL]: caller.id },
      });
      expect((await client.fetchAgents()).entries.map((entry) => entry.agent.id)).not.toContain(
        childId,
      );
      expect(
        (await client.fetchAgents({ filter: { includeBackground: true } })).entries.map(
          (entry) => entry.agent.id,
        ),
      ).toContain(childId);

      await waitFor({
        timeoutMs: 10000,
        label: "parent finish notification",
        check: () => (callerPrompts.length > 0 ? true : null),
      });
      expect(parseAgentMessage(callerPrompts[0]).source).toMatchObject({
        kind: "agent-notification",
        agentId: childId,
        event: "finished",
      });
      expect((await client.fetchAgent(childId))?.agent.requiresAttention).toBe(false);

      await waitFor({
        timeoutMs: 10000,
        label: "parent idle",
        check: () =>
          daemon.daemon.agentManager.getAgent(caller.id)?.lifecycle === "idle" ? true : null,
      });
      await client.archiveAgent(caller.id);
      await waitFor({
        timeoutMs: 10000,
        label: "child archived with parent",
        check: async () => ((await client.fetchAgent(childId))?.agent.archivedAt ? true : null),
      });
    } finally {
      await mcp?.close();
      await client.close();
      await daemon.close();
    }
  }, 30_000);

  test("get_agent_activity defaults to the newest 200 entries locally and honors explicit limit 250", async () => {
    const daemon = await createTestPaseoDaemon({
      agentClients: createTestAgentClients(),
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    let mcp: McpClient | undefined;
    try {
      await client.connect();
      const caller = await client.createAgent({
        provider: "claude",
        cwd: daemon.paseoHome,
        title: "Activity caller",
        modeId: "bypassPermissions",
      });
      for (let index = 1; index <= 250; index += 1) {
        await daemon.daemon.agentManager.appendTimelineItem(caller.id, {
          type: "user_message",
          text: `entry-${index}`,
        });
      }
      mcp = await createMcpClient(
        buildExpectedAgentMcpUrl({ host: "127.0.0.1", port: daemon.port, agentId: caller.id }),
        ownerRequest(daemon.ownerEndpoint!),
      );

      const defaultActivity = await callToolStructured(mcp, "get_agent_activity", {
        agentId: caller.id,
      });
      expect(defaultActivity.updateCount).toBe(250);
      const defaultLines = str(defaultActivity.content).split("\n");
      expect(defaultLines[0]).toBe("Showing 200 of 250 activities (limited to 200)");
      expect(defaultLines.slice(2)).toEqual(
        Array.from({ length: 200 }, (_, offset) => `[User] entry-${offset + 51}`),
      );

      const fullActivity = await callToolStructured(mcp, "get_agent_activity", {
        agentId: caller.id,
        limit: 250,
      });
      expect(fullActivity.updateCount).toBe(250);
      const fullLines = str(fullActivity.content).split("\n");
      expect(fullLines[0]).toBe("Showing all 250 activities");
      expect(fullLines.slice(2)).toEqual(
        Array.from({ length: 250 }, (_, offset) => `[User] entry-${offset + 1}`),
      );

      // Wire fetch emits O(1) totalCount so remote get_agent_activity matches local output exactly.
      const tailPage = await client.fetchAgentTimeline(caller.id, {
        direction: "tail",
        limit: 200,
      });
      expect(tailPage.totalCount).toBe(250);
      expect(tailPage.entries).toHaveLength(200);

      const unusedLocalOperation: HostOperations["getActivity"] = async () => {
        throw new Error("Unexpected local host operation call");
      };
      const unusedLocal: HostOperations = {
        createAgent: unusedLocalOperation,
        createWorkspace: unusedLocalOperation,
        listWorkspaces: unusedLocalOperation,
        inspectWorkspace: unusedLocalOperation,
        updateWorkspace: unusedLocalOperation,
        sendPrompt: unusedLocalOperation,
        getStatus: unusedLocalOperation,
        getActivity: unusedLocalOperation,
        listAgents: unusedLocalOperation,
      };
      const remoteResolver = createHostResolver({
        serverId: "origin",
        caller: () => null,
        callerPolicy: { assertMutableLabels() {} },
        local: unusedLocal,
        hosts: () => ({
          directory: async () => ({ self: { serverId: "origin", label: "Origin" }, hosts: [] }),
          use: (_serverId, action) => action(client),
        }),
      });
      const { serverId: _defaultServerId, ...localDefault } = defaultActivity;
      const remoteDefault = (
        await remoteResolver.use("srv_remote", (host) =>
          host.getActivity({ agentId: caller.id }, {}),
        )
      ).structuredContent;
      expect(remoteDefault).toEqual(localDefault);

      const { serverId: _fullServerId, ...localFull } = fullActivity;
      const remoteFull = (
        await remoteResolver.use("srv_remote", (host) =>
          host.getActivity({ agentId: caller.id, limit: 250 }, {}),
        )
      ).structuredContent;
      expect(remoteFull).toEqual(localFull);
    } finally {
      await mcp?.close();
      await client.close();
      await daemon.close();
    }
  }, 30_000);
});
