import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, test } from "vitest";

import { hashDaemonPassword } from "../auth.js";
import { DaemonPasswordStore } from "../auth/daemon-password-store.js";
import { PasswordAttemptLimiter } from "../auth/password-attempt-limiter.js";
import { ownerRequest } from "../test-utils/owner-request.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import type { AgentSessionConfig } from "./agent-sdk-types.js";

const MCP_INIT_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "mcp-auth-test", version: "1.0.0" },
  },
});

async function connectMcpClient(url: string, token?: string | RequestInit): Promise<Client> {
  const client = new Client({ name: "mcp-token-auth-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(url),
    token
      ? {
          requestInit:
            typeof token !== "string"
              ? token
              : {
                  headers: {
                    Authorization: `Bearer ${token}`,
                  },
                },
        }
      : undefined,
  );
  await client.connect(transport);
  return client;
}

describe("Agent MCP per-agent capability token authentication", () => {
  const daemons: TestPaseoDaemon[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (daemons.length > 0) {
      await daemons.pop()!.close();
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function makeWorkdir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-mcp-auth-"));
    tempDirs.push(dir);
    return dir;
  }

  test("rejects unauthenticated requests with 401 on passwordless, password-protected, and mcp-disabled daemons", async () => {
    const passwordless = await createTestPaseoDaemon({ mcpEnabled: true });
    const passwordProtected = await createTestPaseoDaemon({
      mcpEnabled: true,
      auth: { password: hashDaemonPassword("secret-pass") },
    });
    const disabledMcp = await createTestPaseoDaemon({ mcpEnabled: false });
    daemons.push(passwordless, passwordProtected, disabledMcp);

    for (const daemon of [passwordless, passwordProtected, disabledMcp]) {
      const url = `http://127.0.0.1:${daemon.port}/_internal/mcp/agents`;
      const missingAuth = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: MCP_INIT_BODY,
      });
      expect(missingAuth.status).toBe(401);

      const unknownAuth = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer unknown-token",
        },
        body: MCP_INIT_BODY,
      });
      expect(unknownAuth.status).toBe(401);
    }

    const ownerInit = ownerRequest(passwordless.ownerEndpoint!);
    const legacy = await fetch(`http://127.0.0.1:${passwordless.port}/mcp/agents`, {
      method: "POST",
      ...ownerInit,
      headers: { "content-type": "application/json" },
      body: MCP_INIT_BODY,
    });
    // /mcp/agents aliases External MCP (off by default here) and never serves the internal agent bridge.
    expect(legacy.status).toBe(404);

    // Authenticated owner caller observes 404 when mcpEnabled=false.
    const disabledInit = ownerRequest(disabledMcp.ownerEndpoint!);
    const disabledAuth = await fetch(`http://127.0.0.1:${disabledMcp.port}/_internal/mcp/agents`, {
      method: "POST",
      ...disabledInit,
      headers: {
        "content-type": "application/json",
      },
      body: MCP_INIT_BODY,
    });
    expect(disabledAuth.status).toBe(404);
  });

  test("scopes injected loopback MCP URL per agent, binds caller from the per-agent token, and rejects mismatched or unauthenticated callerAgentId", async () => {
    const workdir = await makeWorkdir();
    const launches: Array<{ provider: string; config: AgentSessionConfig }> = [];
    const baseClients = createTestAgentClients();
    const wrappedClaude = new Proxy(baseClients.claude, {
      get(target, prop, receiver) {
        if (prop === "createSession") {
          return (
            config: AgentSessionConfig,
            launchContext?: Parameters<typeof target.createSession>[1],
            options?: Parameters<typeof target.createSession>[2],
          ) => {
            launches.push({ provider: "claude", config });
            return target.createSession(config, launchContext, options);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const daemon = await createTestPaseoDaemon({
      mcpEnabled: true,
      agentClients: { ...baseClients, claude: wrappedClaude },
      providerOverrides: {
        claude: {
          paseoTools: {
            disabledTools: ["list_hosts"],
          },
        },
      },
    });
    daemons.push(daemon);

    const agentA = await daemon.daemon.agentManager.createAgent(
      { provider: "claude", cwd: workdir, modeId: "plan" },
      undefined,
      { workspaceId: undefined },
    );
    const agentB = await daemon.daemon.agentManager.createAgent(
      { provider: "claude", cwd: workdir, modeId: "bypassPermissions" },
      undefined,
      { workspaceId: undefined },
    );

    const tokenA = daemon.daemon.agentManager.getAgentMcpToken(agentA.id);
    const tokenB = daemon.daemon.agentManager.getAgentMcpToken(agentB.id);
    expect(tokenA).toBeTruthy();
    expect(tokenB).toBeTruthy();
    expect(tokenA).not.toBe(tokenB);

    const expectedUrlA = `http://127.0.0.1:${daemon.port}/_internal/mcp/agents?callerAgentId=${encodeURIComponent(agentA.id)}`;
    const expectedUrlB = `http://127.0.0.1:${daemon.port}/_internal/mcp/agents?callerAgentId=${encodeURIComponent(agentB.id)}`;

    // Each agent gets a distinct callerAgentId-scoped loopback URL alongside its per-agent bearer token.
    const launchA = launches[0]?.config.mcpServers?.paseo;
    const launchB = launches[1]?.config.mcpServers?.paseo;
    expect(launchA).toEqual({
      type: "http",
      url: expectedUrlA,
      headers: { Authorization: `Bearer ${tokenA!}` },
    });
    expect(launchB).toEqual({
      type: "http",
      url: expectedUrlB,
      headers: { Authorization: `Bearer ${tokenB!}` },
    });
    expect(launchA && "url" in launchA ? launchA.url : null).not.toBe(
      launchB && "url" in launchB ? launchB.url : null,
    );

    // Stored agent records must never contain capability tokens or internal paseo MCP server.
    await daemon.daemon.agentStorage.flush();
    const database = new DatabaseSync(path.join(daemon.paseoHome, "paseo.db"), { readOnly: true });
    const stored = database.prepare("SELECT record_json FROM agents").all();
    database.close();
    expect(stored.length).toBeGreaterThanOrEqual(2);
    for (const { record_json: content } of stored) {
      expect(content).not.toContain(tokenA!);
      expect(content).not.toContain(tokenB!);
      expect(content).not.toContain("/_internal/mcp/agents");
    }

    // ?callerAgentId= alone never grants access without a valid token.
    const unauthenticatedScoped = await fetch(expectedUrlA, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: MCP_INIT_BODY,
    });
    expect(unauthenticatedScoped.status).toBe(401);

    // Mismatched ?callerAgentId= is rejected with 403 Forbidden (both directions).
    const mismatchedAB = await fetch(expectedUrlB, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${tokenA!}`,
      },
      body: MCP_INIT_BODY,
    });
    expect(mismatchedAB.status).toBe(403);

    const mismatchedBA = await fetch(expectedUrlA, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${tokenB!}`,
      },
      body: MCP_INIT_BODY,
    });
    expect(mismatchedBA.status).toBe(403);

    // Connecting to the injected scoped URL with the matching per-agent token works cleanly,
    // applies claude's paseoToolPolicy (list_hosts disabled), and enforces agent-caller-policy.
    const mcpA = await connectMcpClient(expectedUrlA, tokenA!);
    try {
      const { tools } = await mcpA.listTools();
      const toolNames = tools.map((tool) => tool.name);
      expect(toolNames).not.toContain("list_hosts");
      expect(toolNames).toContain("update_agent");
      expect(toolNames).toContain("set_agent_mode");

      // Agent A cannot respond to permissions on unrelated Agent B (lineage enforced via token-bound callerAgentId).
      const respondOther = await mcpA.callTool({
        name: "respond_to_permission",
        arguments: { agentId: agentB.id, requestId: "req-1", response: { behavior: "allow" } },
      });
      expect(respondOther.isError).toBe(true);
      expect(JSON.stringify(respondOther.content)).toMatch(/descendant/i);

      // Agent A cannot write reserved `paseo.*` labels via update_agent.
      const reservedLabel = await mcpA.callTool({
        name: "update_agent",
        arguments: { agentId: agentA.id, labels: { "paseo.parent": agentB.id } },
      });
      expect(reservedLabel.isError).toBe(true);
      expect(JSON.stringify(reservedLabel.content)).toMatch(/reserved Paseo labels/i);

      // Agent A (in "plan" mode) cannot escalate its own mode to "bypassPermissions" (ceiling enforced).
      const escalateSelf = await mcpA.callTool({
        name: "set_agent_mode",
        arguments: { agentId: agentA.id, modeId: "bypassPermissions" },
      });
      expect(escalateSelf.isError).toBe(true);
      expect(JSON.stringify(escalateSelf.content)).toMatch(/mode|ceiling|plan/i);
    } finally {
      await mcpA.close();
    }

    // Connecting with ONLY Bearer <tokenA> (no query string) still binds callerAgentId=agentA.id.
    const mcpAUnscoped = await connectMcpClient(
      `http://127.0.0.1:${daemon.port}/_internal/mcp/agents`,
      tokenA!,
    );
    try {
      const { tools } = await mcpAUnscoped.listTools();
      expect(tools.map((tool) => tool.name)).not.toContain("list_hosts");
    } finally {
      await mcpAUnscoped.close();
    }
  });

  test("revokes tokens immediately on close, archive, and delete, and mints a fresh token on resume", async () => {
    const workdir = await makeWorkdir();
    const daemon = await createTestPaseoDaemon({ mcpEnabled: true });
    daemons.push(daemon);

    const mcpUrl = `http://127.0.0.1:${daemon.port}/_internal/mcp/agents`;

    // 1. Close -> old token immediately returns 401; resume -> mints fresh working token.
    const closable = await daemon.daemon.agentManager.createAgent(
      { provider: "claude", cwd: workdir },
      undefined,
      { workspaceId: undefined },
    );
    const originalToken = daemon.daemon.agentManager.getAgentMcpToken(closable.id);
    expect(originalToken).toBeTruthy();
    const persistence = closable.persistence;
    expect(persistence).toBeTruthy();

    await daemon.daemon.agentManager.closeAgent(closable.id);
    expect(daemon.daemon.agentManager.getAgentMcpToken(closable.id)).toBeNull();

    const afterClose = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${originalToken!}`,
      },
      body: MCP_INIT_BODY,
    });
    expect(afterClose.status).toBe(401);

    await daemon.daemon.agentManager.resumeAgentFromPersistence(
      persistence!,
      { cwd: workdir },
      closable.id,
      { workspaceId: undefined },
    );
    const resumedToken = daemon.daemon.agentManager.getAgentMcpToken(closable.id);
    expect(resumedToken).toBeTruthy();
    expect(resumedToken).not.toBe(originalToken);

    // Old token still rejected after resume.
    const oldAfterResume = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${originalToken!}`,
      },
      body: MCP_INIT_BODY,
    });
    expect(oldAfterResume.status).toBe(401);

    // New token authenticates cleanly.
    const resumedClient = await connectMcpClient(mcpUrl, resumedToken!);
    try {
      const { tools } = await resumedClient.listTools();
      expect(tools.length).toBeGreaterThan(0);
    } finally {
      await resumedClient.close();
    }

    // 2. Archive -> token immediately returns 401.
    await daemon.daemon.agentManager.archiveAgent(closable.id);
    expect(daemon.daemon.agentManager.getAgentMcpToken(closable.id)).toBeNull();
    const afterArchive = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${resumedToken!}`,
      },
      body: MCP_INIT_BODY,
    });
    expect(afterArchive.status).toBe(401);

    // 3. Delete state -> token immediately returns 401.
    const deletable = await daemon.daemon.agentManager.createAgent(
      { provider: "claude", cwd: workdir },
      undefined,
      { workspaceId: undefined },
    );
    const deletableToken = daemon.daemon.agentManager.getAgentMcpToken(deletable.id);
    expect(deletableToken).toBeTruthy();
    await daemon.daemon.agentManager.deleteAgentState(deletable.id);
    expect(daemon.daemon.agentManager.getAgentMcpToken(deletable.id)).toBeNull();
    const afterDelete = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${deletableToken!}`,
      },
      body: MCP_INIT_BODY,
    });
    expect(afterDelete.status).toBe(401);
  });

  test("authenticates local IPC and daemon password as owner and returns 429 when password verification is throttled", async () => {
    let releaseCompare!: () => void;
    let compareStarted!: () => void;
    const compareStartedPromise = new Promise<void>((resolve) => {
      compareStarted = resolve;
    });
    const compareGate = new Promise<void>((resolve) => {
      releaseCompare = resolve;
    });

    const passwordHash = hashDaemonPassword("owner-secret");
    const limiter = new PasswordAttemptLimiter({ maxConcurrent: 1, maxQueued: 0 });
    let holdFirstWrong = false;
    const passwordStore = new DaemonPasswordStore({
      initialHash: passwordHash,
      limiter,
      comparePassword: async (candidate, hash) => {
        if (holdFirstWrong && candidate === "slow-wrong") {
          holdFirstWrong = false;
          compareStarted();
          await compareGate;
          return false;
        }
        return candidate === "owner-secret" && hash === passwordHash;
      },
    });

    const daemon = await createTestPaseoDaemon({
      mcpEnabled: true,
      auth: {
        password: passwordHash,
        passwordStore,
        getPasswordHash: () => passwordStore.getPasswordHash(),
        verifyPassword: (candidate) => passwordStore.verify(candidate),
      },
    });
    daemons.push(daemon);

    const mcpUrl = `http://127.0.0.1:${daemon.port}/_internal/mcp/agents`;
    const localRequest = ownerRequest(daemon.ownerEndpoint!);

    // Local IPC authenticates as owner.
    const localClient = await connectMcpClient(mcpUrl, localRequest);
    try {
      const { tools } = await localClient.listTools();
      expect(tools.some((tool) => tool.name === "list_agents")).toBe(true);
    } finally {
      await localClient.close();
    }

    // Daemon password authenticates as owner.
    const passwordClient = await connectMcpClient(mcpUrl, "owner-secret");
    try {
      const { tools } = await passwordClient.listTools();
      expect(tools.some((tool) => tool.name === "list_agents")).toBe(true);
    } finally {
      await passwordClient.close();
    }

    // Throttled wrong password attempt returns 429 Too Many Requests while the single slot is held.
    holdFirstWrong = true;
    const firstAttempt = fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer slow-wrong",
      },
      body: MCP_INIT_BODY,
    });
    await compareStartedPromise;

    const throttledAttempt = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer another-wrong",
      },
      body: MCP_INIT_BODY,
    });
    expect(throttledAttempt.status).toBe(429);

    releaseCompare();
    expect((await firstAttempt).status).toBe(401);
  });
});
