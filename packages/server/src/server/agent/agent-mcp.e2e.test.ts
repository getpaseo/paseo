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
import { readLocalCredential } from "../local-credential.js";
import { createPaseoDaemon, type PaseoDaemonConfig } from "../bootstrap.js";
import { resolveDaemonToolsFromConfigOptions } from "../tools-config.js";
import type { SpeechService } from "../speech/speech-runtime.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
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

async function createMcpClient(url: string, authToken?: string): Promise<McpClient> {
  const transport = new StreamableHTTPClientTransport(
    new URL(url),
    authToken ? { requestInit: { headers: { Authorization: `Bearer ${authToken}` } } } : undefined,
  );
  const rawClient = await experimental_createMCPClient({ transport });
  const boundCallTool: McpClient["callTool"] = Reflect.get(rawClient, "callTool").bind(rawClient);
  return { callTool: boundCallTool, close: () => rawClient.close() };
}

async function connectInjectedAgentMcp(config: AgentSessionConfig | undefined): Promise<McpClient> {
  const connection = config?.mcpServers?.paseo;
  if (connection?.type !== "http") throw new Error("Expected an injected HTTP connection");
  const token = connection.headers?.Authorization?.match(/^Bearer (.+)$/)?.[1];
  if (!token) throw new Error("Expected an injected MCP credential");
  return createMcpClient(connection.url, token);
}

interface OfflineDaemon {
  mcpUrl: string;
  localToken: string;
  stop: () => Promise<void>;
}

async function startOfflineDaemon(logger = pino({ level: "silent" })): Promise<OfflineDaemon> {
  const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-home-"));
  const staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-static-"));
  const removeDirectories = async () => {
    await rm(paseoHome, { recursive: true, force: true });
    await rm(staticDir, { recursive: true, force: true });
  };
  const daemon = await createPaseoDaemon(
    {
      listen: "127.0.0.1:0",
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      staticDir,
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
    const localToken = readLocalCredential(paseoHome);
    if (!localToken) {
      throw new Error("Expected daemon local-credential to be written on startup");
    }
    return { mcpUrl: `http://${target.host}:${target.port}/mcp/agents`, localToken, stop };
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
    const client = await createMcpClient(daemon.mcpUrl, daemon.localToken);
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
  authToken?: string,
): Promise<StandardMcpSession> {
  const client = new StandardMcpClient(
    { name: "agent-mcp-e2e", version: "0.0.0" },
    { versionNegotiation: { mode } },
  );
  await client.connect(
    new StandardMcpHttpTransport(
      new URL(mcpUrl),
      authToken
        ? { requestInit: { headers: { Authorization: `Bearer ${authToken}` } } }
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
    const staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-static-"));
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agent-cwd-"));
    const port = await getAvailablePort();

    const daemonConfig: PaseoDaemonConfig = {
      listen: `127.0.0.1:${port}`,
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      staticDir,
      mcpDebug: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
    };

    const daemon = await createPaseoDaemon(daemonConfig, pino({ level: "silent" }));
    await daemon.start();

    const client = await createMcpClient(
      `http://127.0.0.1:${port}/mcp/agents`,
      readLocalCredential(paseoHome)!,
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
      await rm(paseoHome, { recursive: true, force: true });
      await rm(staticDir, { recursive: true, force: true });
      await rm(agentCwd, { recursive: true, force: true });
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
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("password-protected daemon authorizes the agent MCP via the capability token", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-home-"));
    const staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-static-"));
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agent-cwd-"));
    const port = await getAvailablePort();

    const daemonConfig: PaseoDaemonConfig = {
      listen: `127.0.0.1:${port}`,
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      staticDir,
      mcpDebug: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
      auth: { password: hashDaemonPassword("daemon-secret") },
    };

    const daemon = await createPaseoDaemon(daemonConfig, pino({ level: "silent" }));
    await daemon.start();

    const mcpUrl = `http://127.0.0.1:${port}/mcp/agents`;
    const localToken = readLocalCredential(paseoHome);
    expect(typeof localToken).toBe("string");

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

      // The local credential authenticates owner calls through the password-gated
      // /mcp/agents route, and the created agent receives its own capability token.
      client = await createMcpClient(mcpUrl, localToken!);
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
      await rm(paseoHome, { recursive: true, force: true });
      await rm(staticDir, { recursive: true, force: true });
      await rm(agentCwd, { recursive: true, force: true });
    }
  }, 30_000);

  test("create_agent auto-injects paseo MCP by default and can be disabled", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-home-"));
    const staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-static-"));
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agent-cwd-"));
    const port = await getAvailablePort();
    const recorder: LaunchRecorder = { recordedLaunches: [] };

    const daemonConfig: PaseoDaemonConfig = {
      listen: `127.0.0.1:${port}`,
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      staticDir,
      mcpDebug: false,
      agentClients: createMcpRecordingAgentClients(recorder),
      agentStoragePath: path.join(paseoHome, "agents"),
    };

    const daemon = await createPaseoDaemon(daemonConfig, pino({ level: "silent" }));
    await daemon.start();

    const client = await createMcpClient(
      `http://127.0.0.1:${port}/mcp/agents`,
      readLocalCredential(paseoHome)!,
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
      staticDir: disabledStaticDir,
      mcpDebug: false,
      agentClients: createMcpRecordingAgentClients(disabledRecorder),
      agentStoragePath: path.join(disabledPaseoHome, "agents"),
    };
    const disabledDaemon = await createPaseoDaemon(disabledDaemonConfig, pino({ level: "silent" }));
    await disabledDaemon.start();

    const disabledClient = await createMcpClient(
      `http://127.0.0.1:${disabledPort}/mcp/agents`,
      readLocalCredential(disabledPaseoHome)!,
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
          url: `http://127.0.0.1:${port}/mcp/agents`,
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
      await rm(disabledPaseoHome, { recursive: true, force: true });
      await rm(disabledStaticDir, { recursive: true, force: true });
      await rm(disabledAgentCwd, { recursive: true, force: true });
      await client.close();
      await daemon.stop();
      await rm(paseoHome, { recursive: true, force: true });
      await rm(staticDir, { recursive: true, force: true });
      await rm(agentCwd, { recursive: true, force: true });
    }
  }, 30_000);

  test("tool settings saved by a client change the agent's MCP catalog without a restart", async () => {
    const daemon = await createTestPaseoDaemon();
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agent-cwd-tools-"));
    const mcpUrl = `http://127.0.0.1:${daemon.port}/mcp/agents`;
    const client = await createMcpClient(mcpUrl, readLocalCredential(daemon.paseoHome)!);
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
      await rm(agentCwd, { recursive: true, force: true });
    }
  }, 30_000);

  test("create_agent injects a loopback MCP URL when the daemon listens on all interfaces", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-home-"));
    const staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-static-"));
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agent-cwd-"));
    const port = await getAvailablePort();
    const recorder: LaunchRecorder = { recordedLaunches: [] };

    const daemonConfig: PaseoDaemonConfig = {
      listen: `0.0.0.0:${port}`,
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      staticDir,
      mcpDebug: false,
      agentClients: createMcpRecordingAgentClients(recorder),
      agentStoragePath: path.join(paseoHome, "agents"),
    };

    const daemon = await createPaseoDaemon(daemonConfig, pino({ level: "silent" }));
    await daemon.start();

    const client = await createMcpClient(
      `http://127.0.0.1:${port}/mcp/agents`,
      readLocalCredential(paseoHome)!,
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
          url: `http://127.0.0.1:${port}/mcp/agents`,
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
      await rm(paseoHome, { recursive: true, force: true });
      await rm(staticDir, { recursive: true, force: true });
      await rm(agentCwd, { recursive: true, force: true });
    }
  }, 30_000);

  test.skipIf(process.platform === "win32")(
    "Unix-socket daemon serves MCP and terminal activity on a dedicated loopback endpoint and closes it on stop",
    async () => {
      const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-u-"));
      const staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-static-"));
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
          staticDir,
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
        expect(mcpUrl.pathname).toBe("/mcp/agents");
        expect(mcpUrl.searchParams.has("callerAgentId")).toBe(false);
        loopbackPort = Number(mcpUrl.port);
        expect(loopbackPort).toBeGreaterThan(0);

        // Capability token auth is enforced on the internal loopback endpoint.
        const unauthorized = await fetch(`http://127.0.0.1:${loopbackPort}/mcp/agents`, {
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
              path: "/mcp/agents",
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
        await rm(paseoHome, { recursive: true, force: true });
        await rm(staticDir, { recursive: true, force: true });
        await rm(agentCwd, { recursive: true, force: true });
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
    const staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-static-"));
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agent-cwd-"));
    const port = await getAvailablePort();

    const daemonConfig: PaseoDaemonConfig = {
      listen: `127.0.0.1:${port}`,
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      staticDir,
      mcpDebug: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
    };

    const daemon = await createPaseoDaemon(daemonConfig, pino({ level: "silent" }));
    await daemon.start();

    const client = await createMcpClient(
      `http://127.0.0.1:${port}/mcp/agents`,
      readLocalCredential(paseoHome)!,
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
      await rm(paseoHome, { recursive: true, force: true });
      await rm(staticDir, { recursive: true, force: true });
      await rm(agentCwd, { recursive: true, force: true });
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
    const staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-static-"));
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agent-cwd-"));
    const port = await getAvailablePort();

    const daemonConfig: PaseoDaemonConfig = {
      listen: `127.0.0.1:${port}`,
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      staticDir,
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
      `http://127.0.0.1:${port}/mcp/agents`,
      readLocalCredential(paseoHome)!,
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
      await rm(paseoHome, { recursive: true, force: true });
      await rm(staticDir, { recursive: true, force: true });
      await rm(agentCwd, { recursive: true, force: true });
    }
  }, 30_000);

  test("workspace creation owns async setup and terminal bootstrap before agent attachment", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-home-"));
    const staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-static-"));
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-worktree-repo-"));
    const port = await getAvailablePort();

    const daemonConfig: PaseoDaemonConfig = {
      listen: `127.0.0.1:${port}`,
      paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: true,
      staticDir,
      mcpDebug: false,
      agentClients: createTestAgentClients(),
      agentStoragePath: path.join(paseoHome, "agents"),
    };

    const daemon = await createPaseoDaemon(daemonConfig, pino({ level: "silent" }));
    await daemon.start();

    const client = await createMcpClient(
      `http://127.0.0.1:${port}/mcp/agents`,
      readLocalCredential(paseoHome)!,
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
      await rm(paseoHome, { recursive: true, force: true });
      await rm(staticDir, { recursive: true, force: true });
      await rm(repoRoot, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("agent MCP protocol negotiation", () => {
  test("injected HTTP connections keep restricted delegation attached to the calling session", async () => {
    const paseoHome = await mkdtemp(path.join(os.tmpdir(), "paseo-scoped-mcp-"));
    const agentCwd = await mkdtemp(path.join(os.tmpdir(), "paseo-scoped-workspace-"));
    const launches = new Map<string, AgentSessionConfig>();
    const daemon = await createPaseoDaemon(
      {
        listen: "127.0.0.1:0",
        paseoHome,
        corsAllowedOrigins: [],
        hostnames: true,
        mcpEnabled: true,
        tools: resolveDaemonToolsFromConfigOptions({ tools: { restrictAgentCreation: true } }),
        staticDir: paseoHome,
        agentStoragePath: path.join(paseoHome, "agents"),
        agentClients: createTestAgentClients({
          supportsMcpServers: true,
          beforeCreateSession: async (config) => {
            if (config.title) launches.set(config.title, config);
          },
        }),
      },
      pino({ level: "silent" }),
    );
    const clients: McpClient[] = [];
    try {
      await daemon.start();
      const target = daemon.getListenTarget();
      if (target?.type !== "tcp") throw new Error("Expected TCP listen target");
      const external = await createMcpClient(
        `http://${target.host}:${target.port}/mcp/agents`,
        readLocalCredential(paseoHome)!,
      );
      clients.push(external);
      const workspace = await createLocalWorkspace(external, agentCwd);
      if (!("workspaceId" in workspace) || typeof workspace.workspaceId !== "string") {
        throw new Error("Expected a workspace ID");
      }
      const workspaceId = workspace.workspaceId;
      const parents: Array<{ id: string; client: McpClient }> = [];
      for (const title of ["Parent A", "Parent B"]) {
        const result = await external.callTool({
          name: "create_agent",
          args: {
            title,
            provider: "claude/haiku",
            settings: { modeId: "bypassPermissions" },
            initialPrompt: "Reply with done",
            workspaceId,
          },
        });
        const id = getStructuredContent(result)?.agentId;
        if (typeof id !== "string") throw new Error("Expected a parent agent ID");
        const client = await connectInjectedAgentMcp(launches.get(title));
        clients.push(client);
        parents.push({ id, client });
      }

      const childByParent = new Map<string, string>();
      for (const parent of parents.toReversed()) {
        const input = {
          title: "Cross-provider child",
          provider: "codex/gpt-5.4",
          settings: { modeId: "full-access" },
          initialPrompt: "Reply with done",
          notifyOnFinish: false,
        };
        const rejected = await parent.client.callTool({
          name: "create_agent",
          args: { ...input, workspaceId },
        });
        expect(rejected.isError).toBe(true);

        const result = await parent.client.callTool({ name: "create_agent", args: input });
        const childId = getStructuredContent(result)?.agentId;
        if (typeof childId !== "string") throw new Error("Expected a child agent ID");
        childByParent.set(parent.id, childId);
        expect(daemon.agentManager.getAgent(childId)).toMatchObject({
          workspaceId,
          provider: "codex",
          labels: { "paseo.parent-agent-id": parent.id },
        });
      }
      for (const parent of parents) {
        const ownChild = childByParent.get(parent.id)!;
        const other = parents.find((candidate) => candidate.id !== parent.id)!;
        const otherChild = childByParent.get(other.id)!;
        const result = await parent.client.callTool({ name: "list_agents", args: {} });
        const agents = getStructuredContent(result)?.agents;
        expect(Array.isArray(agents)).toBe(true);
        expect(agents).toHaveLength(2);
        expect(agents).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ agentId: parent.id }),
            expect.objectContaining({ agentId: ownChild }),
          ]),
        );
        const wrong = await parent.client.callTool({
          name: "send_agent_prompt",
          args: { agentId: otherChild, prompt: "Wrong session", notifyOnFinish: false },
        });
        expect(wrong.isError).toBe(true);
        const own = await parent.client.callTool({
          name: "send_agent_prompt",
          args: { agentId: ownChild, prompt: "Continue your task", notifyOnFinish: false },
        });
        expect(own.isError).not.toBe(true);
      }
      expect(daemon.agentManager.listAgents()).toHaveLength(4);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await daemon.stop();
      await rm(paseoHome, { recursive: true, force: true });
      await rm(agentCwd, { recursive: true, force: true });
    }
  }, 30_000);

  test("a client pinned to 2026-07-28 lists and calls tools", async () => {
    const daemon = await startOfflineDaemon();
    try {
      const session = await runStandardMcpSession(
        daemon.mcpUrl,
        { pin: "2026-07-28" },
        daemon.localToken,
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
      const session = await runStandardMcpSession(daemon.mcpUrl, "auto", daemon.localToken);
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
      const session = await runStandardMcpSession(daemon.mcpUrl, "legacy", daemon.localToken);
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
      const staticDir = await mkdtemp(path.join(os.tmpdir(), "paseo-voice-static-"));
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
          staticDir,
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

        // When mcp.enabled=false, authenticated non-voice /mcp/agents requests still get 404.
        const localToken = readLocalCredential(paseoHome)!;
        if (!mcpEnabled) {
          const nonVoiceRes = await fetch(
            `http://127.0.0.1:${port}/mcp/agents?callerAgentId=${claudeAgent.id}`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                Authorization: `Bearer ${localToken}`,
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
            `http://127.0.0.1:${port}/mcp/agents?callerAgentId=${unsupportedAgent.id}`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                Authorization: `Bearer ${localToken}`,
              },
              body: "{}",
            },
          );
          expect(rejectedRes.status).toBe(404);
        }
      } finally {
        await wsClient.close();
        await daemon.stop();
        await rm(paseoHome, { recursive: true, force: true });
        await rm(staticDir, { recursive: true, force: true });
        await rm(agentCwd, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
