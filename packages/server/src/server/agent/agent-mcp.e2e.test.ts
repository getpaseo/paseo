import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { describe, expect, test } from "vitest";
import { experimental_createMCPClient } from "ai";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  Client as StandardMcpClient,
  StreamableHTTPClientTransport as StandardMcpHttpTransport,
  type VersionNegotiationMode,
} from "@modelcontextprotocol/client";
import pino from "pino";

import { withTimeout } from "../../utils/promise-timeout.js";
import { hashDaemonPassword } from "../auth.js";
import { ownerRequest } from "../test-utils/owner-request.js";
import { createPaseoDaemon, type PaseoDaemonConfig } from "../bootstrap.js";
import type { SpeechService } from "../speech/speech-runtime.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { openDaemonDatabase } from "../database/index.js";
import { agentMessageQueueSchema, parseAgentMessages } from "./agent-messages/index.js";
import type {
  AgentClient,
  AgentPersistenceHandle,
  AgentRunResult,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
} from "./agent-sdk-types.js";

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
  close: () => Promise<void>;
}

async function waitForPathExists(options: {
  targetPath: string;
  timeoutMs: number;
}): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < options.timeoutMs) {
    if (existsSync(options.targetPath)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out after ${options.timeoutMs}ms waiting for path: ${options.targetPath}`);
}

async function getAvailablePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to acquire port")));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

function getStructuredContent(result: McpToolResult): StructuredContent | null {
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent;
  }
  const content = result.content?.[0];
  if (content && typeof content === "object" && "structuredContent" in content) {
    if (content.structuredContent) return content.structuredContent;
  }
  if (content && typeof content === "object") {
    return content;
  }
  return null;
}

async function createMcpClient(url: string, authToken?: string | RequestInit): Promise<McpClient> {
  const transport = new StreamableHTTPClientTransport(
    new URL(url),
    authToken
      ? {
          requestInit:
            typeof authToken === "string"
              ? { headers: { Authorization: `Bearer ${authToken}` } }
              : authToken,
        }
      : undefined,
  );
  const rawClient = await experimental_createMCPClient({ transport });
  const boundCallTool: McpClient["callTool"] = Reflect.get(rawClient, "callTool").bind(rawClient);
  return { callTool: boundCallTool, close: () => rawClient.close() };
}

const TEMP_DIR_RM_OPTIONS = {
  recursive: true,
  force: true,
  // Windows can briefly hold temp directory handles open (EBUSY) after daemon stop while child handles drain.
  maxRetries: 10,
  retryDelay: 100,
} as const;

interface OfflineDaemon {
  mcpUrl: string;
  localRequest: RequestInit;
  stop: () => Promise<void>;
}

async function startOfflineDaemon(logger = pino({ level: "silent" })): Promise<OfflineDaemon> {
  const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-home-"));
  const removeDirectories = async () => {
    await rm(paseoHome, TEMP_DIR_RM_OPTIONS);
  };
  const daemon = await createPaseoDaemon(
    {
      listen: "127.0.0.1:0",
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      mcpDebug: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
    },
    logger,
  ).catch(async (error: unknown) => {
    await removeDirectories();
    throw error;
  });
  const stop = async () => {
    await daemon.stop();
    await removeDirectories();
  };
  try {
    await daemon.start();
    const target = daemon.getListenTarget();
    if (target?.type !== "tcp") {
      throw new Error("Offline MCP daemon did not expose a TCP listen target");
    }
    const localRequest = ownerRequest(daemon.getOwnerEndpoint()!);
    return {
      mcpUrl: `http://${target.host}:${target.port}/_internal/mcp/agents`,
      localRequest,
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

interface OfflineMcpDaemon {
  client: McpClient;
  stop: () => Promise<void>;
}

async function startOfflineMcpDaemon(): Promise<OfflineMcpDaemon> {
  const daemon = await startOfflineDaemon();
  try {
    const client = await createMcpClient(daemon.mcpUrl, daemon.localRequest);
    return {
      client,
      stop: async () => {
        await client.close();
        await daemon.stop();
      },
    };
  } catch (error) {
    await daemon.stop();
    throw error;
  }
}

interface CapturedLog {
  level: number;
  msg?: string;
}

function createCapturingLogger(): { logger: pino.Logger; logs: CapturedLog[] } {
  const logs: CapturedLog[] = [];
  const logger = pino(
    { level: "warn" },
    {
      write: (line: string) => {
        logs.push(JSON.parse(line) as CapturedLog);
      },
    },
  );
  return { logger, logs };
}

interface StandardMcpSession {
  negotiatedProtocolVersion: string | undefined;
  toolNames: string[];
  listWorkspacesResult: unknown;
}

async function runStandardMcpSession(
  mcpUrl: string,
  mode: VersionNegotiationMode,
  authToken?: string | RequestInit,
): Promise<StandardMcpSession> {
  const client = new StandardMcpClient(
    { name: "agent-mcp-e2e", version: "0.0.0" },
    { versionNegotiation: { mode } },
  );
  await client.connect(
    new StandardMcpHttpTransport(
      new URL(mcpUrl),
      authToken
        ? {
            requestInit:
              typeof authToken === "string"
                ? { headers: { Authorization: `Bearer ${authToken}` } }
                : authToken,
          }
        : undefined,
    ),
  );
  try {
    const tools = await client.listTools();
    const workspaces = await client.callTool({ name: "list_workspaces", arguments: {} });
    return {
      negotiatedProtocolVersion: client.getNegotiatedProtocolVersion(),
      toolNames: tools.tools.map((tool) => tool.name),
      listWorkspacesResult: workspaces.structuredContent,
    };
  } finally {
    await client.close();
  }
}

type WorkspaceCreation = { workspaceId: unknown } | { error: unknown };

async function createLocalWorkspace(client: McpClient, cwd: string): Promise<WorkspaceCreation> {
  const result = await client.callTool({
    name: "create_workspace",
    args: { isolation: "local", path: cwd },
  });
  if (result.isError) {
    const content = result.content?.[0];
    return { error: content && "text" in content ? content.text : undefined };
  }
  return { workspaceId: getStructuredContent(result)?.workspaceId };
}

async function listWorkspaces(client: McpClient): Promise<WorkspaceCreation[]> {
  const result = await client.callTool({ name: "list_workspaces", args: {} });
  const workspaces = getStructuredContent(result)?.workspaces;
  if (!Array.isArray(workspaces)) return [];
  return workspaces.map((workspace: StructuredContent) => ({ workspaceId: workspace.workspaceId }));
}

interface LaunchRecorder {
  recordedLaunches: AgentSessionConfig[];
}

class RecordingAgentClient implements AgentClient {
  readonly provider: AgentClient["provider"];
  readonly capabilities: AgentClient["capabilities"];

  constructor(
    private readonly inner: AgentClient,
    private readonly recorder: LaunchRecorder,
  ) {
    this.provider = inner.provider;
    this.capabilities = {
      ...inner.capabilities,
      supportsMcpServers: true,
      supportsNativePaseoTools: false,
    };
  }

  async createSession(
    ...args: Parameters<AgentClient["createSession"]>
  ): ReturnType<AgentClient["createSession"]> {
    this.recorder.recordedLaunches.push(args[0]);
    return this.inner.createSession(...args);
  }

  async resumeSession(
    ...args: Parameters<AgentClient["resumeSession"]>
  ): ReturnType<AgentClient["resumeSession"]> {
    return this.inner.resumeSession(...args);
  }

  async fetchCatalog(
    ...args: Parameters<AgentClient["fetchCatalog"]>
  ): ReturnType<AgentClient["fetchCatalog"]> {
    return this.inner.fetchCatalog(...args);
  }

  async isAvailable(): Promise<boolean> {
    return this.inner.isAvailable();
  }
}

function createMcpRecordingAgentClients(recorder: LaunchRecorder) {
  const clients = createTestAgentClients();
  const claude = clients.claude;
  if (!claude) {
    throw new Error("Fake Claude client is not configured");
  }

  return {
    ...clients,
    claude: new RecordingAgentClient(claude, recorder),
  };
}

async function waitForAgentFinish(options: { client: McpClient; agentId: string }): Promise<void> {
  await expect
    .poll(
      async () => {
        const result = await options.client.callTool({
          name: "get_agent_status",
          args: { agentId: options.agentId },
        });
        return getStructuredContent(result)?.status;
      },
      { timeout: 10000 },
    )
    .toBe("idle");
}

describe("agent MCP end-to-end (offline)", () => {
  test("create_agent runs initial prompt and affects filesystem", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-home-"));
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agent-cwd-"));
    const port = await getAvailablePort();

    const daemonConfig: PaseoDaemonConfig = {
      listen: `127.0.0.1:${port}`,
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      mcpDebug: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
    };

    const daemon = await createPaseoDaemon(daemonConfig, pino({ level: "silent" }));
    await daemon.start();

    const client = await createMcpClient(
      `http://127.0.0.1:${port}/_internal/mcp/agents`,
      ownerRequest(daemon.getOwnerEndpoint()!),
    );

    let agentId: string | null = null;
    try {
      const filePath = path.join(agentCwd, "mcp-smoke.txt");
      await writeFile(filePath, "ok", "utf8");

      const initialPrompt = [
        "You must call the Bash command tool with the exact command `rm -f mcp-smoke.txt`.",
        "Run it and reply with done and stop.",
        "Do not respond before the command finishes.",
      ].join("\n");

      const result = await client.callTool({
        name: "create_agent",
        args: {
          cwd: agentCwd,
          title: "MCP e2e smoke",
          provider: "claude/claude-test-model",
          mode: "bypassPermissions",
          initialPrompt,
        },
      });

      const payload = getStructuredContent(result);
      agentId = typeof payload?.agentId === "string" ? payload.agentId : null;
      expect(agentId).toBeTruthy();

      await waitForAgentFinish({ client, agentId: agentId! });

      if (existsSync(filePath)) {
        const contents = await readFile(filePath, "utf8");
        throw new Error(
          `Expected mcp-smoke.txt to be removed, but it still exists with contents: ${contents}`,
        );
      }
    } finally {
      if (agentId) {
        await client.callTool({ name: "kill_agent", args: { agentId } });
      }
      await client.close();
      await daemon.stop();
      await rm(paseoHome, TEMP_DIR_RM_OPTIONS);
      await rm(agentCwd, TEMP_DIR_RM_OPTIONS);
    }
  }, 30_000);

  test("create_workspace with local isolation adopts only an existing directory", async () => {
    const daemon = await startOfflineMcpDaemon();
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-local-workspace-"));
    const missingPath = path.join(root, "does-not-exist");
    const filePath = path.join(root, "regular-file");
    await writeFile(filePath, "not a directory\n", "utf8");
    try {
      expect(await createLocalWorkspace(daemon.client, missingPath)).toEqual({
        error: expect.stringContaining(`Directory not found: ${missingPath}`),
      });
      expect(await createLocalWorkspace(daemon.client, filePath)).toEqual({
        error: expect.stringContaining(`Directory not found: ${filePath}`),
      });
      const created = await createLocalWorkspace(daemon.client, root);
      expect(await listWorkspaces(daemon.client)).toEqual([created]);
    } finally {
      await daemon.stop();
      await rm(root, TEMP_DIR_RM_OPTIONS);
    }
  }, 30_000);

  test("password-protected daemon authorizes the agent MCP via the capability token", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-home-"));
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agent-cwd-"));
    const port = await getAvailablePort();

    const daemonConfig: PaseoDaemonConfig = {
      listen: `127.0.0.1:${port}`,
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      mcpDebug: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
      auth: { password: hashDaemonPassword("daemon-secret") },
    };

    const daemon = await createPaseoDaemon(daemonConfig, pino({ level: "silent" }));
    await daemon.start();

    const mcpUrl = `http://127.0.0.1:${port}/_internal/mcp/agents`;
    const localRequest = ownerRequest(daemon.getOwnerEndpoint()!);

    let agentId: string | null = null;
    let client: McpClient | null = null;
    try {
      // Remote auth is not weakened: a request without credentials is rejected
      // before any MCP processing.
      const unauthorized = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(unauthorized.status).toBe(401);

      // Local IPC authenticates owner calls through the password-gated
      // /_internal/mcp/agents route, and the created agent receives its own capability token.
      client = await createMcpClient(mcpUrl, localRequest);
      const result = await client.callTool({
        name: "create_agent",
        args: {
          cwd: agentCwd,
          title: "Password MCP",
          provider: "claude/claude-test-model",
          mode: "bypassPermissions",
          initialPrompt: "reply with done and stop",
        },
      });
      const payload = getStructuredContent(result);
      agentId = typeof payload?.agentId === "string" ? payload.agentId : null;
      expect(agentId).toBeTruthy();

      const agentToken = daemon.agentManager.getAgentMcpToken(agentId!);
      expect(agentToken).toBeTruthy();
      const agentClient = await createMcpClient(mcpUrl, agentToken!);
      try {
        const listed = await agentClient.callTool({ name: "list_workspaces", args: {} });
        expect(listed.isError).not.toBe(true);
      } finally {
        await agentClient.close();
      }
    } finally {
      if (agentId) {
        await client?.callTool({ name: "kill_agent", args: { agentId } });
      }
      await client?.close();
      await daemon.stop();
      await rm(paseoHome, TEMP_DIR_RM_OPTIONS);
      await rm(agentCwd, TEMP_DIR_RM_OPTIONS);
    }
  }, 30_000);

  test("create_agent auto-injects paseo MCP by default and can be disabled", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-home-"));
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agent-cwd-"));
    const port = await getAvailablePort();
    const recorder: LaunchRecorder = { recordedLaunches: [] };

    const daemonConfig: PaseoDaemonConfig = {
      listen: `127.0.0.1:${port}`,
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      mcpDebug: false,
      agentClients: createMcpRecordingAgentClients(recorder),
      agentStoragePath: path.join(paseoHome, "agents"),
    };

    const daemon = await createPaseoDaemon(daemonConfig, pino({ level: "silent" }));
    await daemon.start();

    const client = await createMcpClient(
      `http://127.0.0.1:${port}/_internal/mcp/agents`,
      ownerRequest(daemon.getOwnerEndpoint()!),
    );

    const disabledPaseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-home-disabled-"));
    const disabledStaticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-static-disabled-"));
    const disabledAgentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agent-cwd-disabled-"));
    const disabledPort = await getAvailablePort();
    const disabledRecorder: LaunchRecorder = { recordedLaunches: [] };
    const disabledDaemonConfig: PaseoDaemonConfig = {
      listen: `127.0.0.1:${disabledPort}`,
      paseoHome: disabledPaseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      mcpInjectIntoAgents: false,
      mcpDebug: false,
      agentClients: createMcpRecordingAgentClients(disabledRecorder),
      agentStoragePath: path.join(disabledPaseoHome, "agents"),
    };
    const disabledDaemon = await createPaseoDaemon(disabledDaemonConfig, pino({ level: "silent" }));
    await disabledDaemon.start();

    const disabledClient = await createMcpClient(
      `http://127.0.0.1:${disabledPort}/_internal/mcp/agents`,
      ownerRequest(disabledDaemon.getOwnerEndpoint()!),
    );

    let agentId: string | null = null;
    let disabledAgentId: string | null = null;
    try {
      const result = await client.callTool({
        name: "create_agent",
        args: {
          cwd: agentCwd,
          title: "Injected MCP",
          provider: "claude/claude-test-model",
          mode: "bypassPermissions",
          initialPrompt: "reply with done and stop",
        },
      });
      const payload = getStructuredContent(result);
      agentId = typeof payload?.agentId === "string" ? payload.agentId : null;
      expect(agentId).toBeTruthy();

      expect(recorder.recordedLaunches.at(-1)?.mcpServers).toMatchObject({
        paseo: {
          type: "http",
          url: `http://127.0.0.1:${port}/_internal/mcp/agents`,
          headers: { Authorization: `Bearer ${daemon.agentManager.getAgentMcpToken(agentId!)}` },
        },
      });
      const injectedAgent = daemon.agentManager.getAgent(agentId!);
      expect(injectedAgent?.config.mcpServers?.paseo).toBeUndefined();

      const disabledResult = await disabledClient.callTool({
        name: "create_agent",
        args: {
          cwd: disabledAgentCwd,
          title: "No injected MCP",
          provider: "claude/claude-test-model",
          mode: "bypassPermissions",
          initialPrompt: "reply with done and stop",
        },
      });
      const disabledPayload = getStructuredContent(disabledResult);
      disabledAgentId =
        typeof disabledPayload?.agentId === "string" ? disabledPayload.agentId : null;
      expect(disabledAgentId).toBeTruthy();

      expect(disabledRecorder.recordedLaunches.at(-1)?.mcpServers?.paseo).toBeUndefined();
      const disabledAgent = disabledDaemon.agentManager.getAgent(disabledAgentId!);
      expect(disabledAgent?.config.mcpServers?.paseo).toBeUndefined();
    } finally {
      if (agentId) {
        await client.callTool({ name: "kill_agent", args: { agentId } });
      }
      if (disabledAgentId) {
        await disabledClient.callTool({ name: "kill_agent", args: { agentId: disabledAgentId } });
      }
      await disabledClient.close();
      await disabledDaemon.stop();
      await rm(disabledPaseoHome, TEMP_DIR_RM_OPTIONS);
      await rm(disabledStaticDir, TEMP_DIR_RM_OPTIONS);
      await rm(disabledAgentCwd, TEMP_DIR_RM_OPTIONS);
      await client.close();
      await daemon.stop();
      await rm(paseoHome, TEMP_DIR_RM_OPTIONS);
      await rm(agentCwd, TEMP_DIR_RM_OPTIONS);
    }
  }, 30_000);

  test("update_agent and set_agent_mode change settings on a closed agent (#12952)", async () => {
    const daemon = await createTestPaseoDaemon();
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agent-cwd-closed-"));
    const client = await createMcpClient(
      `http://127.0.0.1:${daemon.port}/_internal/mcp/agents`,
      ownerRequest(daemon.ownerEndpoint!),
    );
    try {
      const created = await client.callTool({
        name: "create_agent",
        args: {
          cwd: agentCwd,
          title: "Closed agent settings",
          provider: "claude/claude-test-model",
          mode: "bypassPermissions",
          initialPrompt: "reply with done and stop",
        },
      });
      const agentId = String(getStructuredContent(created)?.agentId);
      await waitForAgentFinish({ client, agentId });

      const live = await client.callTool({
        name: "update_agent",
        args: { agentId, settings: { modeId: "default" } },
      });
      expect(live.isError).not.toBe(true);

      await client.callTool({ name: "kill_agent", args: { agentId } });
      expect(daemon.daemon.agentManager.getAgent(agentId)).toBeNull();

      const updated = await client.callTool({
        name: "update_agent",
        args: {
          agentId,
          settings: {
            modeId: "default",
            model: "claude-sonnet-4-5",
            thinkingOptionId: "high",
            features: { alpha: true, beta: "keep" },
          },
        },
      });
      expect(updated.isError).not.toBe(true);
      // Asleep edits must not wake the provider session.
      expect(daemon.daemon.agentManager.getAgent(agentId)).toBeNull();
      const afterUpdate = await daemon.daemon.agentStorage.get(agentId);
      expect(afterUpdate?.lastModeId).toBe("default");
      expect(afterUpdate?.config).toEqual({
        modeId: "default",
        model: "claude-sonnet-4-5",
        thinkingOptionId: "high",
        providerOptions: { alpha: true, beta: "keep" },
      });

      const cleared = await client.callTool({
        name: "update_agent",
        args: {
          agentId,
          settings: {
            model: null,
            thinkingOptionId: null,
            features: { alpha: null },
          },
        },
      });
      expect(cleared.isError).not.toBe(true);
      expect(daemon.daemon.agentManager.getAgent(agentId)).toBeNull();
      const afterClear = await daemon.daemon.agentStorage.get(agentId);
      expect(afterClear?.config?.model).toBeUndefined();
      expect(afterClear?.config?.thinkingOptionId).toBeUndefined();
      expect(afterClear?.config?.providerOptions).toEqual({ beta: "keep" });

      const modeSet = await client.callTool({
        name: "set_agent_mode",
        args: { agentId, modeId: "bypassPermissions" },
      });
      expect(modeSet.isError).not.toBe(true);
      expect(daemon.daemon.agentManager.getAgent(agentId)).toBeNull();
      expect((await daemon.daemon.agentStorage.get(agentId))?.lastModeId).toBe("bypassPermissions");
    } finally {
      await client.close();
      await daemon.close();
      await rm(agentCwd, TEMP_DIR_RM_OPTIONS);
    }
  }, 30_000);

  test("tool settings saved by a client change the agent's MCP catalog without a restart", async () => {
    const daemon = await createTestPaseoDaemon();
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agent-cwd-tools-"));
    const mcpUrl = `http://127.0.0.1:${daemon.port}/_internal/mcp/agents`;
    const client = await createMcpClient(mcpUrl, ownerRequest(daemon.ownerEndpoint!));
    const settingsClient = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      appVersion: "0.18.2",
    });
    let agentId: string | null = null;
    async function agentToolNames(): Promise<string[]> {
      const agentClient = new StandardMcpClient({ name: "agent-mcp-e2e", version: "0.0.0" });
      const agentToken = daemon.daemon.agentManager.getAgentMcpToken(agentId!);
      await agentClient.connect(
        new StandardMcpHttpTransport(new URL(mcpUrl), {
          requestInit: { headers: { Authorization: `Bearer ${agentToken!}` } },
        }),
      );
      try {
        return (await agentClient.listTools()).tools.map((tool) => tool.name);
      } finally {
        await agentClient.close();
      }
    }

    try {
      await settingsClient.connect();
      const created = await client.callTool({
        name: "create_agent",
        args: {
          cwd: agentCwd,
          title: "Tool settings",
          provider: "claude/claude-test-model",
          mode: "bypassPermissions",
          initialPrompt: "reply with done and stop",
        },
      });
      const payload = getStructuredContent(created);
      agentId = typeof payload?.agentId === "string" ? payload.agentId : null;
      expect(agentId).toBeTruthy();

      const defaults = await agentToolNames();
      expect(defaults).toEqual(expect.arrayContaining(["create_agent", "create_schedule"]));

      await settingsClient.patchDaemonConfig({ tools: { groups: { schedules: false } } });
      const withoutSchedules = await agentToolNames();
      expect(withoutSchedules).toContain("create_agent");
      expect(withoutSchedules).not.toContain("create_schedule");
      expect(withoutSchedules).not.toContain("create_heartbeat");
    } finally {
      if (agentId) {
        await client.callTool({ name: "kill_agent", args: { agentId } });
      }
      await settingsClient.close();
      await client.close();
      await daemon.close();
      await rm(agentCwd, TEMP_DIR_RM_OPTIONS);
    }
  }, 30_000);

  test("create_agent injects a loopback MCP URL when the daemon listens on all interfaces", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-home-"));
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agent-cwd-"));
    const port = await getAvailablePort();
    const recorder: LaunchRecorder = { recordedLaunches: [] };

    const daemonConfig: PaseoDaemonConfig = {
      listen: `0.0.0.0:${port}`,
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      mcpDebug: false,
      agentClients: createMcpRecordingAgentClients(recorder),
      agentStoragePath: path.join(paseoHome, "agents"),
    };

    const daemon = await createPaseoDaemon(daemonConfig, pino({ level: "silent" }));
    await daemon.start();

    const client = await createMcpClient(
      `http://127.0.0.1:${port}/_internal/mcp/agents`,
      ownerRequest(daemon.getOwnerEndpoint()!),
    );

    let agentId: string | null = null;
    try {
      const result = await client.callTool({
        name: "create_agent",
        args: {
          cwd: agentCwd,
          title: "Wildcard MCP",
          provider: "claude/claude-test-model",
          mode: "bypassPermissions",
          initialPrompt: "reply with done and stop",
        },
      });
      const payload = getStructuredContent(result);
      agentId = typeof payload?.agentId === "string" ? payload.agentId : null;
      expect(agentId).toBeTruthy();

      expect(recorder.recordedLaunches.at(-1)?.mcpServers).toMatchObject({
        paseo: {
          type: "http",
          url: `http://127.0.0.1:${port}/_internal/mcp/agents`,
          headers: { Authorization: `Bearer ${daemon.agentManager.getAgentMcpToken(agentId!)}` },
        },
      });
      const injectedAgent = daemon.agentManager.getAgent(agentId!);
      expect(injectedAgent?.config.mcpServers?.paseo).toBeUndefined();
    } finally {
      if (agentId) {
        await client.callTool({ name: "kill_agent", args: { agentId } });
      }
      await client.close();
      await daemon.stop();
      await rm(paseoHome, TEMP_DIR_RM_OPTIONS);
      await rm(agentCwd, TEMP_DIR_RM_OPTIONS);
    }
  }, 30_000);

  test.skipIf(process.platform === "win32")(
    "Unix-socket daemon serves MCP and terminal activity on a dedicated loopback endpoint and closes it on stop",
    async () => {
      const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-u-"));
      const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agent-cwd-"));
      const socketPath = path.join(paseoHome, "d.sock");
      const recorder: LaunchRecorder = { recordedLaunches: [] };

      const daemon = await createPaseoDaemon(
        {
          listen: `unix://${socketPath}`,
          paseoHome,
          corsAllowedOrigins: [],
          hostnames: true,
          mcpEnabled: true,
          mcpDebug: false,
          agentClients: createMcpRecordingAgentClients(recorder),
          agentStoragePath: path.join(paseoHome, "agents"),
          auth: { password: hashDaemonPassword("daemon-secret") },
        },
        pino({ level: "silent" }),
      );
      await daemon.start();

      let mcpClient: McpClient | null = null;
      let loopbackPort: number | null = null;
      let agentId: string | null = null;
      let terminalId: string | null = null;
      try {
        expect(daemon.getListenTarget()).toEqual({ type: "socket", path: socketPath });

        const agent = await daemon.agentManager.createAgent(
          {
            provider: "claude",
            cwd: agentCwd,
            model: "claude-test-model",
            modeId: "bypassPermissions",
            title: "Unix MCP agent",
          },
          undefined,
          {},
        );
        agentId = agent.id;

        const injectedMcp = recorder.recordedLaunches.at(-1)?.mcpServers?.paseo;
        expect(injectedMcp).toBeDefined();
        expect(injectedMcp?.type).toBe("http");
        if (!injectedMcp || injectedMcp.type !== "http") {
          throw new Error("Expected injected HTTP Paseo MCP server");
        }

        const mcpUrl = new URL(injectedMcp.url);
        expect(mcpUrl.hostname).toBe("127.0.0.1");
        expect(mcpUrl.pathname).toBe("/_internal/mcp/agents");
        expect(mcpUrl.searchParams.has("callerAgentId")).toBe(false);
        loopbackPort = Number(mcpUrl.port);
        expect(loopbackPort).toBeGreaterThan(0);

        // Capability token auth is enforced on the internal loopback endpoint.
        const unauthorized = await fetch(`http://127.0.0.1:${loopbackPort}/_internal/mcp/agents`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        expect(unauthorized.status).toBe(401);

        // Non-agent daemon routes are not exposed on the internal loopback server.
        const statusResponse = await fetch(`http://127.0.0.1:${loopbackPort}/api/status`);
        expect(statusResponse.status).toBe(404);

        // Non-loopback Host headers are rejected (DNS rebinding protection).
        const badHostStatus = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              host: "127.0.0.1",
              port: loopbackPort!,
              path: "/_internal/mcp/agents",
              method: "POST",
              headers: {
                host: `evil.example:${loopbackPort!}`,
                "content-type": "application/json",
              },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.once("error", reject);
          req.end("{}");
        });
        expect(badHostStatus).toBe(403);

        // Authenticated MCP calls work end-to-end against the loopback endpoint.
        const capabilityToken = daemon.agentManager.getAgentMcpToken(agentId);
        expect(typeof capabilityToken).toBe("string");
        expect(injectedMcp.headers?.Authorization).toBe(`Bearer ${capabilityToken!}`);
        mcpClient = await createMcpClient(injectedMcp.url, capabilityToken!);
        expect(await listWorkspaces(mcpClient)).toEqual([]);
        const createdWorkspace = await createLocalWorkspace(mcpClient, agentCwd);
        if (
          !("workspaceId" in createdWorkspace) ||
          typeof createdWorkspace.workspaceId !== "string"
        ) {
          throw new Error("Expected create_workspace over loopback MCP to return a workspaceId");
        }

        // Terminal activity URL points to the same loopback endpoint and accepts reports.
        const envPath = path.join(agentCwd, "terminal-activity-env.json");
        const terminal = await daemon.terminalManager.createTerminal({
          workspaceId: createdWorkspace.workspaceId,
          cwd: agentCwd,
          command: process.execPath,
          args: [
            "-e",
            `
              const fs = require("node:fs");
              const envPath = ${JSON.stringify(envPath)};
              fs.writeFileSync(envPath + ".tmp", JSON.stringify({
                terminalId: process.env.PASEO_TERMINAL_ID,
                token: process.env.PASEO_ACTIVITY_TOKEN,
                url: process.env.PASEO_TERMINAL_ACTIVITY_URL,
              }));
              fs.renameSync(envPath + ".tmp", envPath);
              setInterval(() => {}, 1000);
            `,
          ],
        });
        terminalId = terminal.id;
        await waitForPathExists({ targetPath: envPath, timeoutMs: 10_000 });
        const terminalEnv = JSON.parse(await readFile(envPath, "utf8")) as {
          terminalId: string;
          token: string;
          url: string;
        };
        expect(terminalEnv.url).toBe(`http://127.0.0.1:${loopbackPort}/api/terminal-activity`);

        const activityResponse = await fetch(terminalEnv.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            terminalId: terminalEnv.terminalId,
            token: terminalEnv.token,
            state: "running",
          }),
        });
        expect(activityResponse.status).toBe(204);
        await expect.poll(() => terminal.getActivity()?.state, { timeout: 5_000 }).toBe("working");
      } finally {
        if (terminalId) {
          await daemon.terminalManager.killTerminalAndWait(terminalId).catch(() => undefined);
        }
        if (agentId) {
          await daemon.agentManager.closeAgent(agentId).catch(() => undefined);
        }
        await mcpClient?.close().catch(() => undefined);
        await daemon.stop();
        await rm(paseoHome, TEMP_DIR_RM_OPTIONS);
        await rm(agentCwd, TEMP_DIR_RM_OPTIONS);
      }

      // After daemon.stop(), the dedicated loopback listener is closed.
      if (loopbackPort !== null) {
        await expect(
          new Promise<void>((resolve, reject) => {
            const socket = net.createConnection({ host: "127.0.0.1", port: loopbackPort! });
            socket.once("connect", () => {
              socket.destroy();
              resolve();
            });
            socket.once("error", reject);
          }),
        ).rejects.toThrow();
      }
    },
    30_000,
  );

  test("create_agent with background initialPrompt reflects running state once the first turn starts", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-home-"));
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agent-cwd-"));
    const port = await getAvailablePort();

    const daemonConfig: PaseoDaemonConfig = {
      listen: `127.0.0.1:${port}`,
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      mcpDebug: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
    };

    const daemon = await createPaseoDaemon(daemonConfig, pino({ level: "silent" }));
    await daemon.start();

    const client = await createMcpClient(
      `http://127.0.0.1:${port}/_internal/mcp/agents`,
      ownerRequest(daemon.getOwnerEndpoint()!),
    );

    let agentId: string | null = null;
    try {
      const result = await client.callTool({
        name: "create_agent",
        args: {
          cwd: agentCwd,
          title: "MCP background create",
          provider: "codex/gpt-5.4-mini",
          mode: "full-access",
          initialPrompt: "Run exactly: sleep 30",
        },
      });

      const payload = getStructuredContent(result);
      agentId = typeof payload?.agentId === "string" ? payload.agentId : null;
      expect(agentId).toBeTruthy();
      expect(payload?.status).toBe("running");

      const statusResult = await client.callTool({
        name: "get_agent_status",
        args: { agentId },
      });
      const statusPayload = getStructuredContent(statusResult);
      expect(statusPayload?.status).toBe("running");
    } finally {
      if (agentId) {
        await client.callTool({ name: "kill_agent", args: { agentId } });
      }
      await client.close();
      await daemon.stop();
      await rm(paseoHome, TEMP_DIR_RM_OPTIONS);
      await rm(agentCwd, TEMP_DIR_RM_OPTIONS);
    }
  }, 30_000);

  test("create_agent propagates initial-turn start failure instead of returning success", async () => {
    class StartTurnFailureSession implements AgentSession {
      readonly provider = "codex" as const;
      readonly id = "mcp-start-turn-failure-session";
      readonly capabilities = {
        supportsStreaming: false,
        supportsSessionPersistence: true,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: false,
        supportsRewindConversation: false,
        supportsRewindFiles: false,
        supportsRewindBoth: false,
      } as const;

      async run(): Promise<AgentRunResult> {
        return {
          sessionId: this.id,
          finalText: "",
          timeline: [],
        };
      }

      async startTurn(): Promise<{ turnId: string }> {
        throw new Error("Initial turn failed to start");
      }

      subscribe(_callback: (event: AgentStreamEvent) => void): () => void {
        return () => undefined;
      }

      async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
        yield* [];
      }

      async getRuntimeInfo() {
        return {
          provider: "codex" as const,
          sessionId: this.id,
          model: "gpt-5.4-mini",
          modeId: "full-access",
        };
      }

      async getAvailableModes(): Promise<
        Array<{ id: string; label: string; description: string }>
      > {
        return [{ id: "full-access", label: "Full access", description: "No prompts" }];
      }

      async getCurrentMode(): Promise<string | null> {
        return "full-access";
      }

      async setMode(): Promise<void> {}

      getPendingPermissions() {
        return [];
      }

      async respondToPermission(): Promise<void> {}

      describePersistence(): AgentPersistenceHandle | null {
        return { provider: "codex", sessionId: this.id };
      }

      async interrupt(): Promise<void> {}

      async close(): Promise<void> {}
    }

    class StartTurnFailureClient implements AgentClient {
      readonly provider = "codex" as const;
      readonly capabilities = {
        supportsStreaming: false,
        supportsSessionPersistence: true,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: false,
        supportsRewindConversation: false,
        supportsRewindFiles: false,
        supportsRewindBoth: false,
      } as const;

      async isAvailable(): Promise<boolean> {
        return true;
      }

      async fetchCatalog(): Promise<{
        models: Array<{ provider: "codex"; id: string; label: string; isDefault: boolean }>;
        modes: Array<{ id: string; label: string; description: string }>;
      }> {
        return {
          models: [
            {
              provider: "codex",
              id: "gpt-5.4-mini",
              label: "gpt-5.4-mini",
              isDefault: true,
            },
          ],
          modes: [{ id: "full-access", label: "Full access", description: "No prompts" }],
        };
      }

      async createSession(_config: AgentSessionConfig): Promise<AgentSession> {
        return new StartTurnFailureSession();
      }

      async resumeSession(
        _handle: AgentPersistenceHandle,
        _config?: Partial<AgentSessionConfig>,
      ): Promise<AgentSession> {
        return new StartTurnFailureSession();
      }
    }

    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-home-"));
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agent-cwd-"));
    const port = await getAvailablePort();

    const daemonConfig: PaseoDaemonConfig = {
      listen: `127.0.0.1:${port}`,
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      mcpDebug: false,
      agentClients: {
        ...createTestAgentClients(),
        codex: new StartTurnFailureClient(),
      },
      agentStoragePath: path.join(paseoHome, "agents"),
    };

    const daemon = await createPaseoDaemon(daemonConfig, pino({ level: "silent" }));
    await daemon.start();

    const client = await createMcpClient(
      `http://127.0.0.1:${port}/_internal/mcp/agents`,
      ownerRequest(daemon.getOwnerEndpoint()!),
    );

    try {
      const result = await client.callTool({
        name: "create_agent",
        args: {
          cwd: agentCwd,
          title: "MCP start failure",
          provider: "codex/gpt-5.4-mini",
          mode: "full-access",
          initialPrompt: "Run exactly: sleep 30",
        },
      });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("Initial turn failed to start");
      expect(getStructuredContent(result)?.agentId).toBeUndefined();
    } finally {
      await client.close();
      await daemon.stop();
      await rm(paseoHome, TEMP_DIR_RM_OPTIONS);
      await rm(agentCwd, TEMP_DIR_RM_OPTIONS);
    }
  }, 30_000);

  test("workspace creation owns async setup and terminal bootstrap before agent attachment", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-home-"));
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-worktree-repo-"));
    const port = await getAvailablePort();

    const daemonConfig: PaseoDaemonConfig = {
      listen: `127.0.0.1:${port}`,
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      mcpDebug: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
    };

    const daemon = await createPaseoDaemon(daemonConfig, pino({ level: "silent" }));
    await daemon.start();

    const client = await createMcpClient(
      `http://127.0.0.1:${port}/_internal/mcp/agents`,
      ownerRequest(daemon.getOwnerEndpoint()!),
    );

    let agentId: string | null = null;
    try {
      const { execSync } = await import("node:child_process");
      execSync("git init -b main", { cwd: repoRoot, stdio: "pipe" });
      execSync("git config user.email 'test@test.com'", { cwd: repoRoot, stdio: "pipe" });
      execSync("git config user.name 'Test'", { cwd: repoRoot, stdio: "pipe" });
      await writeFile(path.join(repoRoot, "file.txt"), "hello\n", "utf8");
      execSync("git add .", { cwd: repoRoot, stdio: "pipe" });
      execSync("git -c commit.gpgsign=false commit -m 'initial'", { cwd: repoRoot, stdio: "pipe" });

      const setupCommand =
        'while [ ! -f "$PASEO_WORKTREE_PATH/allow-setup" ]; do sleep 0.05; done; echo "done" > "$PASEO_WORKTREE_PATH/setup-done.txt"';
      await writeFile(
        path.join(repoRoot, "paseo.json"),
        JSON.stringify({
          worktree: {
            setup: [setupCommand],
            terminals: [
              {
                name: "Dev Server",
                command: 'echo "dev-server" > dev-terminal.txt; tail -f /dev/null',
              },
            ],
          },
        }),
        "utf8",
      );
      execSync("git add paseo.json", { cwd: repoRoot, stdio: "pipe" });
      execSync("git -c commit.gpgsign=false commit -m 'add worktree config'", {
        cwd: repoRoot,
        stdio: "pipe",
      });

      const workspaceResult = await withTimeout({
        promise: client.callTool({
          name: "create_workspace",
          args: {
            isolation: "worktree",
            path: repoRoot,
            worktreeSlug: "mcp-worktree-setup-test",
            baseBranch: "main",
          },
        }),
        timeoutMs: 2500,
        label: "create_workspace should not block on setup",
      });
      const workspace = getStructuredContent(workspaceResult);
      if (typeof workspace?.workspaceId !== "string") throw new Error("Expected created workspace");
      const result = await client.callTool({
        name: "create_agent",
        args: {
          workspaceId: workspace.workspaceId,
          title: "MCP worktree setup terminals",
          provider: "claude/claude-test-model",
          settings: { modeId: "bypassPermissions" },
          initialPrompt: "say done and stop",
        },
      });

      const payload = getStructuredContent(result);
      agentId = typeof payload?.agentId === "string" ? payload.agentId : null;
      expect(agentId).toBeTruthy();
      const worktreePath = typeof payload?.cwd === "string" ? payload.cwd : "";
      expect(worktreePath).toContain(`${path.sep}worktrees${path.sep}`);
      expect(existsSync(path.join(worktreePath, "setup-done.txt"))).toBe(false);
      expect(existsSync(path.join(worktreePath, "dev-terminal.txt"))).toBe(false);

      await writeFile(path.join(worktreePath, "allow-setup"), "ok\n", "utf8");

      await waitForPathExists({
        targetPath: path.join(worktreePath, "setup-done.txt"),
        timeoutMs: 15000,
      });
      await waitForPathExists({
        targetPath: path.join(worktreePath, "dev-terminal.txt"),
        timeoutMs: 30000,
      });
    } finally {
      if (agentId) {
        await client.callTool({ name: "kill_agent", args: { agentId } });
      }
      await client.close();
      await daemon.stop();
      await rm(paseoHome, TEMP_DIR_RM_OPTIONS);
      await rm(repoRoot, TEMP_DIR_RM_OPTIONS);
    }
  }, 60_000);
});

describe("agent MCP protocol negotiation", () => {
  test("a client pinned to 2026-07-28 lists and calls tools", async () => {
    const daemon = await startOfflineDaemon();
    try {
      const session = await runStandardMcpSession(
        daemon.mcpUrl,
        { pin: "2026-07-28" },
        daemon.localRequest,
      );
      expect(session.negotiatedProtocolVersion).toBe("2026-07-28");
      expect(session.toolNames).toEqual(expect.arrayContaining(["create_agent", "update_agent"]));
      expect(session.listWorkspacesResult).toMatchObject({ workspaces: [] });
    } finally {
      await daemon.stop();
    }
  }, 30_000);

  test("an auto-negotiating client settles on 2026-07-28 without transport errors", async () => {
    const { logger, logs } = createCapturingLogger();
    const daemon = await startOfflineDaemon(logger);
    try {
      const session = await runStandardMcpSession(daemon.mcpUrl, "auto", daemon.localRequest);
      expect(session.negotiatedProtocolVersion).toBe("2026-07-28");
      expect(session.listWorkspacesResult).toMatchObject({ workspaces: [] });
      expect(logs.filter((log) => log.msg === "Agent MCP transport error")).toEqual([]);
    } finally {
      await daemon.stop();
    }
  }, 30_000);

  test("a legacy client still initializes over a 2025 protocol version", async () => {
    const daemon = await startOfflineDaemon();
    try {
      const session = await runStandardMcpSession(daemon.mcpUrl, "legacy", daemon.localRequest);
      expect(session.negotiatedProtocolVersion).toMatch(/^2025-/);
      expect(session.toolNames).toEqual(expect.arrayContaining(["create_agent", "update_agent"]));
      expect(session.listWorkspacesResult).toMatchObject({ workspaces: [] });
    } finally {
      await daemon.stop();
    }
  }, 30_000);

  test("agent tools resolve 7-char shortId returned by list_agents over HTTP MCP (#8556)", async () => {
    const daemon = await startOfflineMcpDaemon();
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-mcp-shortid-"));
    try {
      const created = await daemon.client.callTool({
        name: "create_agent",
        args: {
          cwd: agentCwd,
          title: "ShortId E2E worker",
          provider: "claude/claude-test-model",
          settings: { modeId: "bypassPermissions" },
          initialPrompt: "hello short id",
        },
      });
      expect(created.isError).not.toBe(true);
      const createdPayload = getStructuredContent(created);
      const fullId = String(createdPayload?.agentId ?? "");
      expect(fullId.length).toBeGreaterThan(7);

      const listed = await daemon.client.callTool({
        name: "list_agents",
        args: { cwd: agentCwd },
      });
      expect(listed.isError).not.toBe(true);
      const listedPayload = getStructuredContent(listed);
      const agents = listedPayload?.agents as Array<{ agentId: string }>;
      const listedAgent = agents.find((agent) => agent.agentId === fullId);
      expect(listedAgent?.agentId).toBe(fullId);

      const shortId = fullId.slice(0, 7);
      const status = await daemon.client.callTool({
        name: "get_agent_status",
        args: { agentId: shortId },
      });
      expect(status.isError).not.toBe(true);
      expect(getStructuredContent(status)?.snapshot).toMatchObject({
        id: fullId,
        title: "ShortId E2E worker",
      });

      const prompted = await daemon.client.callTool({
        name: "send_agent_prompt",
        args: { agentId: shortId, prompt: "follow-up via shortId" },
      });
      expect(prompted.isError).not.toBe(true);

      const activity = await daemon.client.callTool({
        name: "get_agent_activity",
        args: { agentId: shortId },
      });
      expect(activity.isError).not.toBe(true);
      expect(getStructuredContent(activity)).toMatchObject({
        agentId: fullId,
      });

      const archived = await daemon.client.callTool({
        name: "archive_agent",
        args: { agentId: shortId },
      });
      expect(archived.isError).not.toBe(true);
      expect(getStructuredContent(archived)).toEqual({ success: true });
    } finally {
      await daemon.stop();
      await rm(agentCwd, TEMP_DIR_RM_OPTIONS);
    }
  }, 30_000);

  test("agent tools resolve an exact agent title, and refuse one that names two agents", async () => {
    const daemon = await startOfflineMcpDaemon();
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-mcp-title-"));
    const create = async (title: string) => {
      const created = await daemon.client.callTool({
        name: "create_agent",
        args: {
          cwd: agentCwd,
          title,
          provider: "claude/claude-test-model",
          settings: { modeId: "bypassPermissions" },
          initialPrompt: "hello",
        },
      });
      expect(created.isError).not.toBe(true);
      return String(getStructuredContent(created)?.agentId ?? "");
    };
    try {
      const reviewer = await create("Title Lookup Reviewer");
      const status = await daemon.client.callTool({
        name: "get_agent_status",
        args: { agentId: "Title Lookup Reviewer" },
      });
      expect(status.isError).not.toBe(true);
      expect(getStructuredContent(status)?.snapshot).toMatchObject({ id: reviewer });

      const prompted = await daemon.client.callTool({
        name: "send_agent_prompt",
        args: { agentId: "Title Lookup Reviewer", prompt: "follow-up by title" },
      });
      expect(prompted.isError).not.toBe(true);

      await create("Title Lookup Twin");
      await create("Title Lookup Twin");
      const ambiguous = await daemon.client.callTool({
        name: "get_agent_status",
        args: { agentId: "Title Lookup Twin" },
      });
      expect(ambiguous.isError).toBe(true);
      expect(JSON.stringify(ambiguous.content)).toMatch(
        /More than one agent is named .{0,4}Title Lookup Twin/,
      );

      // An archived agent no longer answers to its title.
      const archived = await daemon.client.callTool({
        name: "archive_agent",
        args: { agentId: reviewer },
      });
      expect(archived.isError).not.toBe(true);
      const gone = await daemon.client.callTool({
        name: "get_agent_status",
        args: { agentId: "Title Lookup Reviewer" },
      });
      expect(gone.isError).toBe(true);
    } finally {
      await daemon.stop();
      await rm(agentCwd, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("voice-only speak MCP delivery", () => {
  function createFakeVoiceSpeechService(spokenTexts: string[]): SpeechService {
    const ready = {
      enabled: true,
      available: true,
      retryable: false,
      reasonCode: "ready" as const,
      message: "Ready",
      missingModelIds: [],
    };
    return {
      resolveStt: () => ({
        id: "local",
        createSession: () => {
          const session = new EventEmitter();
          return Object.assign(session, {
            requiredSampleRate: 16000,
            async connect() {},
            appendPcm16() {},
            commit() {},
            clear() {},
            close() {},
          });
        },
      }),
      resolveSttLanguage: () => "en",
      resolveTts: () => ({
        async synthesizeSpeech(text: string) {
          spokenTexts.push(text);
          return { stream: Readable.from([Buffer.from("pcm")]), format: "pcm;rate=24000" };
        },
      }),
      resolveTurnDetection: () => ({
        id: "local",
        createSession: () => {
          const session = new EventEmitter();
          return Object.assign(session, {
            requiredSampleRate: 16000,
            async connect() {},
            appendPcm16() {},
            flush() {},
            reset() {},
            close() {},
          });
        },
      }),
      resolveDictationStt: () => null,
      resolveDictationSttLanguage: () => "en",
      getReadiness: () => ({
        voiceFeature: ready,
        realtimeVoice: ready,
        dictation: ready,
        localModels: [],
      }),
      onReadinessChange: () => () => {},
      reconfigure: () => {},
      listLocalModels: async () => [],
      downloadLocalModel: () => {},
      deleteLocalModel: async () => {},
      start: () => {},
      stop: async () => {},
    };
  }

  async function listMcpToolsAndCallSpeak(
    mcpUrl: string,
    authToken: string | null,
    text?: string,
  ): Promise<{ toolNames: string[]; speakResult?: unknown }> {
    const client = new StandardMcpClient({ name: "voice-mcp-e2e", version: "0.0.0" });
    await client.connect(
      new StandardMcpHttpTransport(new URL(mcpUrl), {
        requestInit: authToken ? { headers: { Authorization: `Bearer ${authToken}` } } : undefined,
      }),
    );
    try {
      const tools = await client.listTools();
      const toolNames = tools.tools.map((tool) => tool.name);
      let speakResult: unknown;
      if (text !== undefined) {
        speakResult = await client.callTool({ name: "speak", arguments: { text } });
      }
      return { toolNames, speakResult };
    } finally {
      await client.close();
    }
  }

  class VoiceRecordingAgentClient implements AgentClient {
    readonly provider: AgentClient["provider"];
    readonly capabilities: AgentClient["capabilities"];

    constructor(
      private readonly inner: AgentClient,
      readonly launches: AgentSessionConfig[],
      supportsMcpServers: boolean,
    ) {
      this.provider = inner.provider;
      this.capabilities = {
        ...inner.capabilities,
        supportsMcpServers,
        supportsNativePaseoTools: false,
      };
    }

    private wrapSession(session: AgentSession): AgentSession {
      return Object.assign(Object.create(Object.getPrototypeOf(session)), session, {
        capabilities: this.capabilities,
      }) as AgentSession;
    }

    async createSession(
      ...args: Parameters<AgentClient["createSession"]>
    ): ReturnType<AgentClient["createSession"]> {
      this.launches.push(args[0]);
      return this.wrapSession(await this.inner.createSession(...args));
    }

    async resumeSession(
      ...args: Parameters<AgentClient["resumeSession"]>
    ): ReturnType<AgentClient["resumeSession"]> {
      this.launches.push({
        provider: this.provider,
        cwd: args[1]?.cwd ?? String(args[0].metadata?.cwd ?? ""),
        ...args[1],
      });
      return this.wrapSession(await this.inner.resumeSession(...args));
    }

    fetchCatalog(
      ...args: Parameters<AgentClient["fetchCatalog"]>
    ): ReturnType<AgentClient["fetchCatalog"]> {
      return this.inner.fetchCatalog(...args);
    }

    isAvailable(): Promise<boolean> {
      return this.inner.isAvailable();
    }
  }

  test.each([
    {
      name: "default config (mcp.injectIntoAgents=false, mcp.enabled=true)",
      mcpEnabled: true,
      mcpInjectIntoAgents: false,
      providerOverrides: undefined,
    },
    {
      name: "mcp.enabled=false on loopback",
      mcpEnabled: false,
      mcpInjectIntoAgents: false,
      providerOverrides: undefined,
    },
    {
      name: "per-provider paseoTools.enabled=false",
      mcpEnabled: true,
      mcpInjectIntoAgents: true,
      providerOverrides: { claude: { paseoTools: { enabled: false } } },
    },
  ])(
    "delivers only speak on voice enable under $name and rejects unsupported providers",
    async ({ mcpEnabled, mcpInjectIntoAgents, providerOverrides }) => {
      const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-voice-home-"));
      const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-voice-cwd-"));
      const port = await getAvailablePort();
      const spokenTexts: string[] = [];
      const claudeLaunches: AgentSessionConfig[] = [];
      const codexLaunches: AgentSessionConfig[] = [];
      const baseClients = createTestAgentClients();
      const claudeBase = baseClients.claude!;
      const codexBase = baseClients.codex!;

      const daemon = await createPaseoDaemon(
        {
          listen: `127.0.0.1:${port}`,
          paseoHome,
          corsAllowedOrigins: [],
          hostnames: true,
          mcpEnabled,
          mcpInjectIntoAgents,
          providerOverrides,
          mcpDebug: false,
          agentClients: {
            ...baseClients,
            claude: new VoiceRecordingAgentClient(claudeBase, claudeLaunches, true),
            codex: new VoiceRecordingAgentClient(codexBase, codexLaunches, false),
          },
          agentStoragePath: path.join(paseoHome, "agents"),
        },
        pino({ level: "silent" }),
        { speechService: createFakeVoiceSpeechService(spokenTexts) },
      );
      await daemon.start();

      const wsClient = new DaemonClient({ url: `ws://127.0.0.1:${port}/ws` });
      wsClient.on("audio_output", (msg) => {
        if (msg.type === "audio_output" && msg.payload.id) {
          void wsClient.sendSessionMessage({ type: "audio_played", id: msg.payload.id });
        }
      });

      try {
        await wsClient.connect();

        // Non-voice agent receives zero Paseo MCP servers.
        const claudeAgent = await daemon.agentManager.createAgent(
          {
            provider: "claude",
            cwd: agentCwd,
            model: "claude-test-model",
            modeId: "bypassPermissions",
          },
          undefined,
          { workspaceId: undefined },
        );
        expect(claudeLaunches.at(-1)?.mcpServers?.paseo).toBeUndefined();

        // When mcp.enabled=false, authenticated non-voice /_internal/mcp/agents requests still get 404.
        const localRequest = ownerRequest(daemon.getOwnerEndpoint()!);
        if (!mcpEnabled) {
          const nonVoiceRes = await fetch(
            `http://127.0.0.1:${port}/_internal/mcp/agents?callerAgentId=${claudeAgent.id}`,
            {
              method: "POST",
              ...localRequest,
              headers: {
                "content-type": "application/json",
              },
              body: "{}",
            },
          );
          expect(nonVoiceRes.status).toBe(404);
        }

        // Enabling voice mode injects loopback paseo MCP and exposes ONLY speak.
        await wsClient.setVoiceMode(true, claudeAgent.id);
        const injected = claudeLaunches.at(-1)?.mcpServers?.paseo;
        expect(injected).toBeDefined();
        expect(injected?.type).toBe("http");
        if (!injected || injected.type !== "http") {
          throw new Error("Expected HTTP paseo MCP server");
        }

        const { toolNames } = await listMcpToolsAndCallSpeak(
          injected.url,
          daemon.agentManager.getAgentMcpToken(claudeAgent.id),
          "Hello from voice mode",
        );
        expect(toolNames).toEqual(["speak"]);
        expect(spokenTexts).toEqual(["Hello from voice mode"]);

        // Disabling voice mode drops paseo MCP on the restored non-voice session.
        await wsClient.setVoiceMode(false, claudeAgent.id);
        expect(claudeLaunches.at(-1)?.mcpServers?.paseo).toBeUndefined();

        // Provider without MCP/native tools rejects set_voice_mode cleanly.
        const unsupportedAgent = await daemon.agentManager.createAgent(
          { provider: "codex", cwd: agentCwd },
          undefined,
          { workspaceId: undefined },
        );
        await expect(wsClient.setVoiceMode(true, unsupportedAgent.id)).rejects.toThrow(/speak/i);
        if (!mcpEnabled) {
          const rejectedRes = await fetch(
            `http://127.0.0.1:${port}/_internal/mcp/agents?callerAgentId=${unsupportedAgent.id}`,
            {
              method: "POST",
              ...localRequest,
              headers: {
                "content-type": "application/json",
              },
              body: "{}",
            },
          );
          expect(rejectedRes.status).toBe(404);
        }
      } finally {
        await wsClient.close();
        await daemon.stop();
        await rm(paseoHome, TEMP_DIR_RM_OPTIONS);
        await rm(agentCwd, TEMP_DIR_RM_OPTIONS);
      }
    },
    30_000,
  );
});

describe("queued send_agent_prompt closure notifications", () => {
  function extractNotifications(prompts: readonly string[]) {
    return prompts.flatMap((prompt) => {
      const parsed = parseAgentMessages(prompt) ?? [];
      return parsed.filter((msg) => msg.source?.kind === "agent-notification");
    });
  }

  function hasPrompt(prompts: readonly string[], needle: string): boolean {
    return prompts.some((prompt) => prompt.includes(needle));
  }

  async function openQueuedDaemon(options: {
    paseoHomeRoot?: string;
    cleanup?: boolean;
    holdPromptPredicate?: (prompt: string) => boolean;
  }) {
    const prompts: string[] = [];
    const gates: Array<() => void> = [];
    const testDaemon = await createTestPaseoDaemon({
      paseoHomeRoot: options.paseoHomeRoot,
      cleanup: options.cleanup,
      mcpEnabled: true,
      agentClients: createTestAgentClients({
        onStartTurn: (prompt) => {
          prompts.push(typeof prompt === "string" ? prompt : JSON.stringify(prompt));
        },
        beforeTurnComplete: async (prompt) => {
          const text = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
          if (options.holdPromptPredicate?.(text)) {
            await new Promise<void>((resolve) => {
              gates.push(resolve);
            });
          }
        },
      }),
    });
    const wsClient = new DaemonClient({ url: `ws://127.0.0.1:${testDaemon.port}/ws` });
    await wsClient.connect();
    const serverId = wsClient.getLastServerInfoMessage()?.serverId;
    if (!serverId) throw new Error("Expected connected daemon serverId");

    const mcpClients: McpClient[] = [];
    async function connectAgentMcp(agentId: string): Promise<McpClient> {
      const client = await createMcpClient(
        `http://127.0.0.1:${testDaemon.port}/_internal/mcp/agents?callerAgentId=${agentId}`,
        testDaemon.daemon.agentManager.getAgentMcpToken(agentId),
      );
      mcpClients.push(client);
      return client;
    }

    async function queuePrompt(mcp: McpClient, agentId: string, prompt: string): Promise<string> {
      const res = await mcp.callTool({
        name: "send_agent_prompt",
        args: { agentId, prompt, activeTurnBehavior: "queue" },
      });
      expect(res.isError).not.toBe(true);
      return String(getStructuredContent(res)?.messageId);
    }

    return {
      ...testDaemon,
      wsClient,
      serverId,
      prompts,
      connectAgentMcp,
      queuePrompt,
      async stop() {
        for (const release of gates.splice(0)) release();
        for (const client of mcpClients) await client.close();
        await wsClient.close();
        await testDaemon.close();
      },
    };
  }

  test("queued messages identify the renamed sender", async () => {
    const env = await openQueuedDaemon({});
    try {
      const cwd = env.workDir;
      const { workspace } = await env.wsClient.createWorkspace({
        source: { kind: "directory", path: cwd },
      });
      const workspaceId = workspace!.id;
      const sender = await env.daemon.agentManager.createAgent(
        { provider: "codex", cwd, title: "Original sender" },
        undefined,
        { workspaceId },
      );
      const mcp = await env.connectAgentMcp(sender.id);
      const renamed = await mcp.callTool({
        name: "update_agent",
        args: { agentId: sender.id, name: "Renamed sender" },
      });
      expect(renamed.isError).not.toBe(true);
      const child = await mcp.callTool({
        name: "create_agent",
        args: {
          title: "Child",
          provider: "codex/gpt-5.4-mini",
          workspaceId,
          initialPrompt: "First task",
        },
      });
      expect(child.isError).not.toBe(true);
      const id = String(getStructuredContent(child)?.agentId);
      const sourceFor = (text: string) =>
        env.prompts
          .flatMap((prompt) => parseAgentMessages(prompt) ?? [])
          .find((message) => message.text === text)?.source;
      const expectSender = async (text: string) => {
        await expect
          .poll(() => sourceFor(text), { timeout: 10000 })
          .toMatchObject({ agentId: sender.id, title: "Renamed sender" });
      };
      await expectSender("First task");
      await waitForAgentFinish({ client: mcp, agentId: id });
      await env.queuePrompt(mcp, id, "Second task");
      await expectSender("Second task");
      await env.wsClient.sendAgentMessage(id, "Third task", {
        sourceAgentId: sender.id,
      });
      await expectSender("Third task");
    } finally {
      await env.stop();
    }
  });

  test("live MCP archive/delete notifies subscribed queued callers (including active+queued) and preserves reopen and silence controls", async () => {
    const env = await openQueuedDaemon({
      holdPromptPredicate: (text) => text.includes("HOLD_TURN"),
    });
    try {
      const cwd = env.workDir;
      const createCodex = (title: string) =>
        env.daemon.agentManager.createAgent({ provider: "codex", cwd, title }, undefined, {
          workspaceId: undefined,
        });
      const [
        sender,
        archivedCaller,
        idleTarget,
        deleteTarget,
        optOutTarget,
        withdrawTarget,
        heldTarget,
        cascadeTarget,
      ] = await Promise.all([
        createCodex("Caller S"),
        createCodex("Archived Caller"),
        createCodex("Idle T"),
        createCodex("Delete T"),
        createCodex("OptOut T"),
        createCodex("Withdraw T"),
        createCodex("Held T"),
        createCodex("Cascade T"),
      ]);

      const senderMcp = await env.connectAgentMcp(sender.id);
      const archivedCallerMcp = await env.connectAgentMcp(archivedCaller.id);

      // Give deleteTarget a prior completed turn ("Hello world") to verify no prior response leaks.
      await env.wsClient.sendAgentMessage(deleteTarget.id, "Prior completed work");
      await expect
        .poll(() => env.daemon.agentManager.getAgent(deleteTarget.id)?.lifecycle)
        .toBe("idle");
      for (const target of [
        deleteTarget,
        optOutTarget,
        withdrawTarget,
        heldTarget,
        cascadeTarget,
      ]) {
        await env.wsClient.sendAgentMessage(target.id, `HOLD_TURN ${target.id}`);
        await expect
          .poll(() => env.daemon.agentManager.getAgent(target.id)?.lifecycle)
          .toBe("running");
      }

      // Active create_agent child + two queued follow-ups.
      const wsRes = await senderMcp.callTool({
        name: "create_workspace",
        args: { isolation: "local", path: cwd },
      });
      expect(wsRes.isError).not.toBe(true);
      const childRes = await senderMcp.callTool({
        name: "create_agent",
        args: {
          title: "Child C",
          provider: "codex/gpt-5.4-mini",
          workspaceId: String(getStructuredContent(wsRes)?.workspaceId),
          initialPrompt: "HOLD_TURN child initial",
          subscribe: true,
        },
      });
      expect(childRes.isError).not.toBe(true);
      const childId = String(getStructuredContent(childRes)?.agentId);
      await expect.poll(() => env.daemon.agentManager.getAgent(childId)?.lifecycle).toBe("running");

      // Self-initiated archive of target with queued prompt stays silent;
      // withdrawn, held-not-archived, and archived-caller controls also stay silent.
      await env.queuePrompt(senderMcp, optOutTarget.id, "SELF_ARCHIVE_MSG");
      await senderMcp.callTool({ name: "archive_agent", args: { agentId: optOutTarget.id } });

      const withdrawMsgId = await env.queuePrompt(senderMcp, withdrawTarget.id, "WITHDRAW_MSG");
      expect(
        (await env.wsClient.withdrawAgentQueueItem(withdrawTarget.id, withdrawMsgId)).withdrawn,
      ).toBe(true);

      const heldMsgId = await env.queuePrompt(senderMcp, heldTarget.id, "HELD_MSG");
      await env.wsClient.cancelAgent(heldTarget.id);
      await env.daemon.agentManager.closeAgent(heldTarget.id);
      expect(await env.wsClient.listAgentQueue(heldTarget.id)).toMatchObject({
        held: true,
        items: [{ id: heldMsgId }],
      });

      await env.queuePrompt(archivedCallerMcp, cascadeTarget.id, "ARCHIVED_CALLER_MSG");
      await env.wsClient.archiveAgent(archivedCaller.id);
      await env.wsClient.archiveAgent(cascadeTarget.id);

      // Idle quiet-window archive (immediately inside the 2 s quiet window; unsubscribed peer still gets #13284 receipt).
      const idleMsgId = await env.queuePrompt(senderMcp, idleTarget.id, "IDLE_QUIET_MSG");
      await env.wsClient.archiveAgent(idleTarget.id);

      // Active child + 2 queued follow-ups archived; busy unsubscribed target deleted.
      const m1 = await env.queuePrompt(senderMcp, childId, "QUEUED_FOLLOW_UP_1");
      const m2 = await env.queuePrompt(senderMcp, childId, "QUEUED_FOLLOW_UP_2");
      const deleteMsgId = await env.queuePrompt(senderMcp, deleteTarget.id, "BUSY_DELETE_MSG");
      await env.wsClient.archiveAgent(childId);
      await env.wsClient.deleteAgent(deleteTarget.id);

      // Exactly 4 notices (no duplicate closed notice for Child C when sender has queued prompts):
      // m1 + m2 + idleMsgId + deleteMsgId, each carrying the target's title.
      await expect
        .poll(() => extractNotifications(env.prompts).length, { timeout: 10_000 })
        .toBe(4);

      const notifications = extractNotifications(env.prompts);
      for (const [targetId, title, msgId, verb] of [
        [childId, "Child C", m1, "archived"],
        [childId, "Child C", m2, "archived"],
        [idleTarget.id, "Idle T", idleMsgId, "archived"],
        [deleteTarget.id, "Delete T", deleteMsgId, "deleted"],
      ] as const) {
        const notice = notifications.find((n) => n.text.includes(`(${msgId})`));
        expect(notice).toMatchObject({
          source: { kind: "agent-notification", agentId: targetId, event: "closed" },
          text: `Agent ${targetId} (${title}) was ${verb} before your queued message (${msgId}) was delivered.\n\nServer: ${env.serverId}`,
        });
        expect(notice?.text).not.toContain("<agent-response>");
        expect(notice?.text).not.toContain("Hello world");
      }

      expect((await env.daemon.agentStorage.get(archivedCaller.id))?.archivedAt).not.toBeNull();
      expect(env.daemon.agentManager.getAgent(archivedCaller.id)).toBeNull();

      // Reopen Child C with fresh work: dropped prompts must not replay and S gets no extra notice.
      await env.wsClient.sendAgentMessage(childId, "FRESH_REOPEN_WORK");
      await expect.poll(() => hasPrompt(env.prompts, "FRESH_REOPEN_WORK")).toBe(true);
      await expect.poll(() => env.daemon.agentManager.getAgent(childId)?.lifecycle).toBe("idle");
      expect(hasPrompt(env.prompts, "QUEUED_FOLLOW_UP_1")).toBe(false);
      expect(hasPrompt(env.prompts, "IDLE_QUIET_MSG")).toBe(false);
      expect(extractNotifications(env.prompts)).toHaveLength(4);
    } finally {
      await env.stop();
    }
  }, 30_000);

  test("restored queued subscription delivers closed notice when target is archived after daemon restart", async () => {
    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-queued-restart-"));
    let targetId = "";
    let messageId = "";
    const first = await openQueuedDaemon({
      paseoHomeRoot,
      cleanup: false,
      holdPromptPredicate: (text) => text.includes("HOLD_TURN"),
    });
    try {
      const sender = await first.daemon.agentManager.createAgent(
        { provider: "codex", cwd: first.workDir, title: "Caller S" },
        undefined,
        { workspaceId: undefined },
      );
      const target = await first.daemon.agentManager.createAgent(
        { provider: "codex", cwd: first.workDir, title: "Target Restart" },
        undefined,
        { workspaceId: undefined },
      );
      targetId = target.id;

      await first.wsClient.sendAgentMessage(targetId, "HOLD_TURN before restart");
      await expect
        .poll(() => first.daemon.agentManager.getAgent(targetId)?.lifecycle)
        .toBe("running");

      const senderMcp = await first.connectAgentMcp(sender.id);
      messageId = await first.queuePrompt(senderMcp, targetId, "QUEUED_ACROSS_RESTART");
      await first.wsClient.cancelAgent(targetId);
      expect((await first.wsClient.listAgentQueue(targetId)).held).toBe(true);
    } finally {
      await first.stop();
    }

    const second = await openQueuedDaemon({ paseoHomeRoot, cleanup: true });
    try {
      expect(await second.wsClient.listAgentQueue(targetId)).toMatchObject({
        held: true,
        items: [{ id: messageId }],
      });
      await second.wsClient.archiveAgent(targetId);

      await expect
        .poll(() => extractNotifications(second.prompts).length, { timeout: 10_000 })
        .toBe(1);
      expect(extractNotifications(second.prompts)[0]).toMatchObject({
        source: { kind: "agent-notification", agentId: targetId, event: "closed" },
        text: `Agent ${targetId} (Target Restart) was archived before your queued message (${messageId}) was delivered.\n\nServer: ${second.serverId}`,
      });
    } finally {
      await second.stop();
    }
  }, 30_000);

  test("persisted archivedQueueIds prevents stale idle and Stop-held replay after failed SQLite clear across restart while preserving post-archive sends and paseo.db recreation", async () => {
    const paseoHomeRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-archive-ids-restart-"));
    let idleTargetId = "";
    let heldTargetId = "";
    let otherTargetId = "";
    let senderId = "";
    let preIdleId = "";
    let preHeldId = "";
    let postArchiveId = "";
    let unrelatedId = "";
    let paseoHome = "";

    const first = await openQueuedDaemon({
      paseoHomeRoot,
      cleanup: false,
      holdPromptPredicate: (text) => text.includes("HOLD_TURN"),
    });
    try {
      paseoHome = first.paseoHome;
      const cwd = first.workDir;
      const createCodex = (title: string) =>
        first.daemon.agentManager.createAgent({ provider: "codex", cwd, title }, undefined, {
          workspaceId: undefined,
        });
      const [sender, idleTarget, heldTarget, otherTarget] = await Promise.all([
        createCodex("Caller S"),
        createCodex("Idle Archived T"),
        createCodex("Held Archived T"),
        createCodex("Other Active T"),
      ]);
      senderId = sender.id;
      idleTargetId = idleTarget.id;
      heldTargetId = heldTarget.id;
      otherTargetId = otherTarget.id;

      await first.wsClient.sendAgentMessage(heldTargetId, "HOLD_TURN held target");
      await expect
        .poll(() => first.daemon.agentManager.getAgent(heldTargetId)?.lifecycle)
        .toBe("running");
      await first.wsClient.sendAgentMessage(otherTargetId, "HOLD_TURN other target");
      await expect
        .poll(() => first.daemon.agentManager.getAgent(otherTargetId)?.lifecycle)
        .toBe("running");

      const senderMcp = await first.connectAgentMcp(senderId);

      // Fault real SQLite DELETE on agent_message_queue_items for idleTarget and heldTarget.
      const faultDb = openDaemonDatabase({
        path: path.join(paseoHome, "paseo.db"),
        modules: [agentMessageQueueSchema],
        logger: pino({ level: "silent" }),
      });
      try {
        faultDb.write((sql) => {
          sql.exec(
            `CREATE TRIGGER block_archive_clear BEFORE DELETE ON agent_message_queue_items
             WHEN OLD.recipient_id IN ('${idleTargetId}', '${heldTargetId}')
             BEGIN SELECT RAISE(ABORT, 'SQLITE_BUSY_TEST'); END;`,
          );
        });
      } finally {
        faultDb.close();
      }

      // Archive idleTarget immediately inside the 2 s quiet window; archive heldTarget after Stop-hold.
      preIdleId = await first.queuePrompt(senderMcp, idleTargetId, "STALE_PRE_IDLE");
      await first.wsClient.archiveAgent(idleTargetId);

      preHeldId = await first.queuePrompt(senderMcp, heldTargetId, "STALE_PRE_HELD");
      await first.wsClient.cancelAgent(heldTargetId);
      await first.wsClient.archiveAgent(heldTargetId);

      // Both live closed notifications settle despite SQLite fault.
      await expect
        .poll(() => extractNotifications(first.prompts).length, { timeout: 10_000 })
        .toBe(2);
      expect(extractNotifications(first.prompts).every((n) => n.source?.event === "closed")).toBe(
        true,
      );

      // AgentManager persisted archivedQueueIds on both records despite the SQLite clear failure.
      expect((await first.daemon.agentStorage.get(idleTargetId))?.archivedQueueIds).toEqual([
        preIdleId,
      ]);
      expect((await first.daemon.agentStorage.get(heldTargetId))?.archivedQueueIds).toEqual([
        preHeldId,
      ]);

      // Queue an unrelated Stop-held message on otherTarget first, then an intentionally new
      // post-archive send to idleTarget right before shutdown so it stays queued across restart.
      unrelatedId = await first.queuePrompt(senderMcp, otherTargetId, "UNRELATED_ACTIVE_MSG");
      await first.wsClient.cancelAgent(otherTargetId);
      postArchiveId = await first.queuePrompt(senderMcp, idleTargetId, "INTENTIONAL_POST_ARCHIVE");
    } finally {
      await first.stop();
    }

    // Remove the fault trigger before restart (simulating transient SQLite failure now recovered).
    const clearTriggerDb = openDaemonDatabase({
      path: path.join(paseoHome, "paseo.db"),
      modules: [agentMessageQueueSchema],
      logger: pino({ level: "silent" }),
    });
    try {
      const remainingBeforeRestart = clearTriggerDb.read((sql) =>
        sql.all<{ recipient_id: string; id_json: string }>(
          "SELECT recipient_id, id_json FROM agent_message_queue_items WHERE recipient_id IN (?, ?) ORDER BY seq ASC",
          idleTargetId,
          heldTargetId,
        ),
      );
      expect(remainingBeforeRestart.map((row) => JSON.parse(row.id_json))).toEqual(
        expect.arrayContaining([preIdleId, preHeldId]),
      );
      clearTriggerDb.write((sql) => sql.exec("DROP TRIGGER IF EXISTS block_archive_clear;"));
    } finally {
      clearTriggerDb.close();
    }

    // Restart 1: stale pre-archive idle + held rows are purged; post-archive and unrelated survive.
    const second = await openQueuedDaemon({
      paseoHomeRoot,
      cleanup: false,
      holdPromptPredicate: (text) => text.includes("HOLD_TURN"),
    });
    try {
      await expect.poll(() => hasPrompt(second.prompts, "INTENTIONAL_POST_ARCHIVE")).toBe(true);
      expect(hasPrompt(second.prompts, "STALE_PRE_IDLE")).toBe(false);
      expect(hasPrompt(second.prompts, "STALE_PRE_HELD")).toBe(false);

      // Startup self-cleaned archivedQueueIds once SQLite purge succeeded.
      expect(
        (await second.daemon.agentStorage.get(idleTargetId))?.archivedQueueIds,
      ).toBeUndefined();
      expect(
        (await second.daemon.agentStorage.get(heldTargetId))?.archivedQueueIds,
      ).toBeUndefined();

      // Reopen heldTarget with fresh work: stale Stop-held row must not replay.
      await second.wsClient.sendAgentMessage(heldTargetId, "FRESH_REOPEN_AFTER_FAULT");
      await expect.poll(() => hasPrompt(second.prompts, "FRESH_REOPEN_AFTER_FAULT")).toBe(true);
      await expect
        .poll(() => second.daemon.agentManager.getAgent(heldTargetId)?.lifecycle)
        .toBe("idle");
      expect(hasPrompt(second.prompts, "STALE_PRE_HELD")).toBe(false);

      // Unrelated queue on otherTarget stayed intact; zero duplicate closure notices fired.
      expect(await second.wsClient.listAgentQueue(otherTargetId)).toMatchObject({
        held: true,
        items: [{ id: unrelatedId }],
      });
      expect(extractNotifications(second.prompts)).toEqual([]);
      expect(postArchiveId).toBeTruthy();
    } finally {
      await second.stop();
    }

    // Simulate recreating paseo.db while agent JSON survives (even with stale archivedQueueIds on disk):
    // new work getting seq = 1 in the fresh DB must NOT be discarded on restart.
    await rm(path.join(paseoHome, "paseo.db"), { force: true });
    await rm(path.join(paseoHome, "paseo.db-wal"), { force: true });
    await rm(path.join(paseoHome, "paseo.db-shm"), { force: true });

    const third = await openQueuedDaemon({
      paseoHomeRoot,
      cleanup: false,
      holdPromptPredicate: (text) => text.includes("HOLD_TURN"),
    });
    try {
      await third.daemon.agentStorage.setArchivedQueueIds(heldTargetId, [preHeldId]);
      await third.wsClient.sendAgentMessage(senderId, "wake caller after db recreate");
      await expect.poll(() => third.daemon.agentManager.getAgent(senderId)?.lifecycle).toBe("idle");
      await third.wsClient.sendAgentMessage(heldTargetId, "HOLD_TURN before db recreate restart");
      await expect
        .poll(() => third.daemon.agentManager.getAgent(heldTargetId)?.lifecycle)
        .toBe("running");
      const senderMcp3 = await third.connectAgentMcp(senderId);
      await third.queuePrompt(senderMcp3, heldTargetId, "FRESH_AFTER_DB_RECREATE");
    } finally {
      await third.stop();
    }

    const fourth = await openQueuedDaemon({ paseoHomeRoot, cleanup: true });
    try {
      await expect.poll(() => hasPrompt(fourth.prompts, "FRESH_AFTER_DB_RECREATE")).toBe(true);
      expect(hasPrompt(fourth.prompts, "STALE_PRE_HELD")).toBe(false);
    } finally {
      await fourth.stop();
    }
  }, 45_000);

  test("durable agent subscriptions MCP lifecycle: create defaults, detached, detach cleanup, PR watch waitingOn, send_agent_prompt, subscribe/unsubscribe/list, and archive rules", async () => {
    const env = await openQueuedDaemon({
      holdPromptPredicate: (text) => text.includes("HOLD_TURN"),
    });
    try {
      const cwd = env.workDir;
      const wsResParent = await env.wsClient.createWorkspace({
        source: { kind: "directory", path: cwd },
      });
      const workspaceId = wsResParent.workspace!.id;

      const parent = await env.daemon.agentManager.createAgent(
        { provider: "codex", cwd, title: "Lead Parent" },
        undefined,
        { workspaceId },
      );
      const peer = await env.daemon.agentManager.createAgent(
        { provider: "codex", cwd, title: "Peer Lead" },
        undefined,
        { workspaceId },
      );

      const parentMcp = await env.connectAgentMcp(parent.id);
      const peerMcp = await env.connectAgentMcp(peer.id);

      // 1. Default attached create_agent -> parent labels + durable boundToParent subscription.
      const attachedRes = await parentMcp.callTool({
        name: "create_agent",
        args: {
          title: "Attached Child",
          provider: "codex/gpt-5.4-mini",
          workspaceId,
          initialPrompt: "HOLD_TURN attached child",
        },
      });
      expect(attachedRes.isError).not.toBe(true);
      expect(getStructuredContent(attachedRes)).toMatchObject({
        detached: false,
        subscribed: true,
      });
      const attachedChildId = String(getStructuredContent(attachedRes)?.agentId);
      const attachedAgent = env.daemon.agentManager.getAgent(attachedChildId);
      expect(attachedAgent?.labels["paseo.parent-agent-id"]).toBe(parent.id);
      expect(attachedAgent?.labels["paseo.parent-server-id"]).toBe(env.serverId);

      // 2. Detached create_agent -> NO parent labels, defaults subscribe: false.
      const detachedRes = await parentMcp.callTool({
        name: "create_agent",
        args: {
          title: "Detached Spinoff",
          provider: "codex/gpt-5.4-mini",
          workspaceId,
          initialPrompt: "Finish quickly",
          detached: true,
        },
      });
      expect(detachedRes.isError).not.toBe(true);
      expect(getStructuredContent(detachedRes)).toMatchObject({
        detached: true,
        subscribed: false,
      });
      const detachedChildId = String(getStructuredContent(detachedRes)?.agentId);
      const detachedAgent = env.daemon.agentManager.getAgent(detachedChildId);
      expect(detachedAgent?.labels["paseo.parent-agent-id"]).toBeUndefined();
      expect(detachedAgent?.labels["paseo.parent-server-id"]).toBeUndefined();

      // 3. Detached + explicit subscribe: true -> NO parent labels, subscribed: true (boundToParent: false).
      const detachedSubRes = await parentMcp.callTool({
        name: "create_agent",
        args: {
          title: "Detached Watched",
          provider: "codex/gpt-5.4-mini",
          workspaceId,
          initialPrompt: "HOLD_TURN detached watched",
          detached: true,
          subscribe: true,
        },
      });
      expect(detachedSubRes.isError).not.toBe(true);
      expect(getStructuredContent(detachedSubRes)).toMatchObject({
        detached: true,
        subscribed: true,
      });
      const detachedWatchedId = String(getStructuredContent(detachedSubRes)?.agentId);
      expect(
        env.daemon.agentManager.getAgent(detachedWatchedId)?.labels["paseo.parent-agent-id"],
      ).toBeUndefined();

      // 4. send_agent_prompt never auto-subscribes peers and reports accurate subscribed + guidance.
      const peerSendUnsub = await peerMcp.callTool({
        name: "send_agent_prompt",
        args: { agentId: attachedChildId, prompt: "Peer FYI" },
      });
      expect(peerSendUnsub.isError).not.toBe(true);
      expect(getStructuredContent(peerSendUnsub)).toMatchObject({
        subscribed: false,
        guidance: expect.stringContaining("subscribe_agent"),
      });

      // 5. Explicit subscribe_agent (idempotent) + list_agent_subscriptions.
      const peerSub1 = await peerMcp.callTool({
        name: "subscribe_agent",
        args: { agentId: attachedChildId.slice(0, 8) },
      });
      expect(peerSub1.isError).not.toBe(true);
      expect(getStructuredContent(peerSub1)).toMatchObject({
        subscription: { agentId: attachedChildId, boundToParent: false },
      });
      const peerSub2 = await peerMcp.callTool({
        name: "subscribe_agent",
        args: { agentId: attachedChildId },
      });
      expect(peerSub2.isError).not.toBe(true);

      const peerSendSub = await peerMcp.callTool({
        name: "send_agent_prompt",
        args: { agentId: attachedChildId, prompt: "Peer follow-up" },
      });
      expect(getStructuredContent(peerSendSub)).toMatchObject({
        subscribed: true,
        guidance: expect.stringContaining("You are subscribed"),
      });

      const parentList = await parentMcp.callTool({
        name: "list_agent_subscriptions",
        args: {},
      });
      expect(getStructuredContent(parentList)).toMatchObject({
        subscriptions: expect.arrayContaining([
          expect.objectContaining({ agentId: attachedChildId, boundToParent: true }),
          expect.objectContaining({ agentId: detachedWatchedId, boundToParent: false }),
        ]),
      });

      // 6. Human detach clears parent-agent-id + parent-server-id + open-agent-tab.*, eagerly
      // deletes parent's boundToParent subscription, and preserves peer's explicit subscription!
      await env.daemon.agentManager.setLabels(attachedChildId, {
        "paseo.open-agent-tab.client-1": "true",
      });
      await env.daemon.agentManager.detachAgent(attachedChildId);
      const afterDetach = env.daemon.agentManager.getAgent(attachedChildId);
      expect(afterDetach?.labels["paseo.parent-agent-id"]).toBeUndefined();
      expect(afterDetach?.labels["paseo.parent-server-id"]).toBeUndefined();
      expect(afterDetach?.labels["paseo.open-agent-tab.client-1"]).toBeUndefined();

      const parentListAfterDetach = (
        getStructuredContent(
          await parentMcp.callTool({ name: "list_agent_subscriptions", args: {} }),
        ) as { subscriptions: Array<{ agentId: string }> }
      ).subscriptions;
      expect(parentListAfterDetach.some((s) => s.agentId === attachedChildId)).toBe(false);
      expect(parentListAfterDetach.some((s) => s.agentId === detachedWatchedId)).toBe(true);

      const peerListAfterDetach = (
        getStructuredContent(
          await peerMcp.callTool({ name: "list_agent_subscriptions", args: {} }),
        ) as { subscriptions: Array<{ agentId: string }> }
      ).subscriptions;
      expect(peerListAfterDetach.some((s) => s.agentId === attachedChildId)).toBe(true);

      // 7. unsubscribe_agent is idempotent.
      const unsub1 = await peerMcp.callTool({
        name: "unsubscribe_agent",
        args: { agentId: attachedChildId },
      });
      expect(getStructuredContent(unsub1)).toMatchObject({
        unsubscribed: true,
        agentId: attachedChildId,
      });
      const unsub2 = await peerMcp.callTool({
        name: "unsubscribe_agent",
        args: { agentId: attachedChildId },
      });
      expect(getStructuredContent(unsub2)).toMatchObject({
        unsubscribed: false,
        agentId: attachedChildId,
      });

      // 8. Child with active PR watch stays waiting after Turn 1 (parent NOT notified, waitingOn=1),
      // then notifies parent once PR watch clears (waitingOn=0) and stays durable.
      const prChildRes = await parentMcp.callTool({
        name: "create_agent",
        args: {
          title: "PR Watcher Child",
          provider: "codex/gpt-5.4-mini",
          workspaceId,
          initialPrompt: "Open PR",
        },
      });
      const prChildId = String(getStructuredContent(prChildRes)?.agentId);
      // Register a change-request-watch background item on prChild while it runs.
      env.daemon.agentManager.setDaemonBackgroundWork({
        agentId: prChildId,
        namespace: "change-request-watch",
        id: "https://github.com/getpaseo/paseo/pull/99999",
        kind: "change-request-watch",
        description: "PR #99999",
        startedAt: new Date().toISOString(),
        countsAsRunning: true,
        stop: async () => undefined,
      });
      await expect.poll(() => env.daemon.agentManager.getAgent(prChildId)?.lifecycle).toBe("idle");
      expect(env.daemon.agentManager.getAgentWaitingOn(prChildId)).toBe(1);
      expect(env.daemon.agentManager.getAgentWaitingOn(parent.id)).toBeGreaterThanOrEqual(1);

      // Parent must NOT receive a premature finished notification while PR watch is active.
      await new Promise((r) => setTimeout(r, 2500));
      expect(
        extractNotifications(env.prompts).filter((n) => n.source?.agentId === prChildId),
      ).toHaveLength(0);

      // Clear PR watch -> waitingOn drops to 0 -> parent receives settled notification & sub stays durable!
      env.daemon.agentManager.removeDaemonBackgroundWork({
        agentId: prChildId,
        namespace: "change-request-watch",
        id: "https://github.com/getpaseo/paseo/pull/99999",
      });
      expect(env.daemon.agentManager.getAgentWaitingOn(prChildId)).toBe(0);

      const countPrChildNotices = () =>
        extractNotifications(env.prompts).filter((n) => n.source?.agentId === prChildId).length;
      await expect.poll(countPrChildNotices, { timeout: 10_000 }).toBe(1);
      expect(
        extractNotifications(env.prompts).find((n) => n.source?.agentId === prChildId)?.source,
      ).toMatchObject({ kind: "agent-notification", event: "finished" });

      // 9. Already-idle target archived by human -> silent (no closed wakeup for durable subscriber).
      const beforeIdleArchiveCount = extractNotifications(env.prompts).filter(
        (n) => n.source?.agentId === prChildId,
      ).length;
      await env.wsClient.archiveAgent(prChildId);
      await new Promise((r) => setTimeout(r, 2500));
      expect(
        extractNotifications(env.prompts).filter((n) => n.source?.agentId === prChildId).length,
      ).toBe(beforeIdleArchiveCount);

      // 10. Self-archive of active target (detachedWatchedId is still running) -> silent for actor!
      await parentMcp.callTool({ name: "archive_agent", args: { agentId: detachedWatchedId } });
      await new Promise((r) => setTimeout(r, 2500));
      expect(
        extractNotifications(env.prompts).filter((n) => n.source?.agentId === detachedWatchedId),
      ).toHaveLength(0);
    } finally {
      await env.stop();
    }
  }, 45_000);
});
