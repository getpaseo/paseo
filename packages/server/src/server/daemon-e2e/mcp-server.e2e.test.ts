import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, readdir, readFile, stat, symlink } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  Client as McpClient,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthClientProvider,
} from "@modelcontextprotocol/client";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { MCP_SERVER_PERMISSION_PRESETS, type DaemonPermission } from "@getpaseo/protocol/messages";
import { WebSocket, WebSocketServer } from "ws";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { hashDaemonPassword } from "../auth.js";
import { openDaemonDatabase } from "../database/index.js";
import { mcpServerSchema } from "../mcp-server/index.js";
import { ownerRequest } from "../test-utils/owner-request.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { connectMcp } from "../test-utils/mcp-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";

async function listToolNames(url: string, token?: string): Promise<string[]> {
  const client = await connectMcp(url, token);
  try {
    return (await client.listTools()).tools.map((tool) => tool.name);
  } finally {
    await client.close();
  }
}

async function rawRequest(input: {
  port: number;
  path: string;
  method: string;
  headers?: Record<string, string>;
}): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> {
  return await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: input.port,
        path: input.path,
        method: input.method,
        headers: input.headers,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.once("error", reject);
    req.end();
  });
}

interface RoutedHello {
  sessionPermissions?: DaemonPermission[];
}

/**
 * A relay between two daemons that records the permissions each routed session asks for, and can
 * narrow the link's own permissions to prove the remote host intersects them.
 */
async function createInspectingHostWire(targetPort: number, cleanup: Array<() => Promise<void>>) {
  let forcedLinkPermissions: DaemonPermission[] | null = null;
  const routedHellos: RoutedHello[] = [];
  const wireHttp = createHttpServer();
  const wireWss = new WebSocketServer({ server: wireHttp });
  wireWss.on("connection", (downstream) => {
    const upstream = new WebSocket(`ws://127.0.0.1:${targetPort}/ws`);
    const pending: Array<() => void> = [];
    upstream.on("open", () => {
      for (const send of pending.splice(0)) send();
    });
    downstream.on("message", (data, binary) => {
      let bytes = Buffer.from(data as Buffer);
      if (!binary) {
        const envelope = JSON.parse(bytes.toString()) as {
          type?: string;
          sessionPermissions?: DaemonPermission[];
          message?: { type?: string; data?: string };
        };
        if (envelope.type === "session" && envelope.message?.type === "hosts.route.frame.request") {
          const inner = JSON.parse(envelope.message.data ?? "{}") as RoutedHello & {
            type?: string;
          };
          if (inner.type === "hello") {
            routedHellos.push({ sessionPermissions: inner.sessionPermissions });
          }
        }
        if (forcedLinkPermissions && envelope.type === "hello") {
          envelope.sessionPermissions = forcedLinkPermissions;
          bytes = Buffer.from(JSON.stringify(envelope));
        }
      }
      const send = () => {
        if (upstream.readyState === WebSocket.OPEN) upstream.send(bytes, { binary });
      };
      if (upstream.readyState === WebSocket.CONNECTING) pending.push(send);
      else send();
    });
    upstream.on("message", (data, binary) => {
      if (downstream.readyState === WebSocket.OPEN) {
        downstream.send(Buffer.from(data as Buffer), { binary });
      }
    });
    const closeBoth = () => {
      downstream.close();
      upstream.close();
    };
    upstream.on("error", closeBoth);
    upstream.on("close", closeBoth);
    downstream.on("close", closeBoth);
  });
  wireHttp.listen(0, "127.0.0.1");
  await once(wireHttp, "listening");
  cleanup.push(async () => {
    for (const socket of wireWss.clients) socket.terminate();
    await new Promise<void>((resolve) => wireWss.close(() => resolve()));
    await new Promise<void>((resolve) => wireHttp.close(() => resolve()));
  });
  const address = wireHttp.address();
  if (!address || typeof address === "string") throw new Error("Missing wire address");
  return {
    port: address.port,
    routedHellos,
    narrowLink(permissions: DaemonPermission[]) {
      forcedLinkPermissions = permissions;
    },
  };
}

describe("MCP Server", () => {
  let daemon: TestPaseoDaemon;
  let owner: DaemonClient;
  const cleanup: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    daemon = await createTestPaseoDaemon();
    owner = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    await owner.connect();
  }, 60_000);

  afterEach(async () => {
    for (const close of cleanup.splice(0).toReversed()) {
      await close();
    }
    await owner?.close();
    await daemon?.close();
  }, 60_000);

  function daemonMcpUrl(): string {
    return `http://127.0.0.1:${daemon.port}/mcp`;
  }

  async function startMcpServer(): Promise<string> {
    const status = await owner.configureMcpServer({ enabled: true });
    expect(status.enabled).toBe(true);
    expect(status.mcpUrls).toEqual([daemonMcpUrl()]);
    return daemonMcpUrl();
  }

  async function agentToolNames(agentId: string): Promise<string[]> {
    const token = daemon.daemon.agentManager.getAgentMcpToken(agentId);
    if (!token) throw new Error(`Agent ${agentId} has no MCP token`);
    return listToolNames(`http://127.0.0.1:${daemon.port}/_internal/mcp/agents`, token);
  }

  test("is off until the owner turns it on, and /mcp and /mcp/agents return 404 while disabled", async () => {
    const status = await owner.getMcpServerStatus();
    expect(status).toEqual({
      enabled: false,
      tunnel: null,
      publicUrl: null,
      mcpUrls: [],
      auth: { bearerTokens: true, oauth: false, defaultPermissions: [] },
    });
    expect((await owner.listMcpServerAccess()).credentials).toEqual([]);
    for (const pathname of ["/mcp", "/mcp/agents"]) {
      const url = `http://127.0.0.1:${daemon.port}${pathname}`;
      expect((await fetch(url, { method: "POST" })).status, `POST ${pathname}`).toBe(404);
      expect((await fetch(url, { method: "GET" })).status, `GET ${pathname}`).toBe(404);
    }
  }, 60_000);

  test("with agent tools off, a token client works on the daemon port until its token is revoked", async () => {
    await owner.patchDaemonConfig({ tools: { enabled: false, groups: { schedules: false } } });
    const mcpUrl = await startMcpServer();

    const full = await owner.createMcpServerToken({
      label: "Full",
      permissions: [...MCP_SERVER_PERMISSION_PRESETS.full],
    });
    const fullTools = await listToolNames(mcpUrl, full.token);
    // Agent tool settings shape only what agents see.
    expect(fullTools).toEqual(expect.arrayContaining(["create_agent", "create_schedule"]));
    // Tools that only make sense inside an agent never reach outside clients.
    for (const agentOnly of ["speak", "create_heartbeat", "browser_snapshot"]) {
      expect(fullTools).not.toContain(agentOnly);
    }

    const read = await owner.createMcpServerToken({
      label: "Read only",
      permissions: [...MCP_SERVER_PERMISSION_PRESETS.read],
    });
    const client = await connectMcp(mcpUrl, read.token);
    try {
      const tools = (await client.listTools()).tools.map((tool) => tool.name);
      expect(tools).toEqual(expect.arrayContaining(["list_workspaces", "list_agents"]));
      expect(tools).not.toContain("create_agent");
      const listed = await client.callTool({ name: "list_workspaces", arguments: {} });
      expect(listed.isError).not.toBe(true);
      await expect(
        client.callTool({
          name: "create_agent",
          arguments: { provider: "claude/claude-test-model", initialPrompt: "hi" },
        }),
      ).rejects.toThrow("Tool create_agent not found");

      expect(await owner.revokeMcpServerCredential(read.credential.id)).toBe(true);
      await expect(client.callTool({ name: "list_workspaces", arguments: {} })).rejects.toThrow();
    } finally {
      await client.close().catch(() => undefined);
    }
  }, 60_000);

  test("an agent keeps its own tools while the MCP Server is off or narrowly granted", async () => {
    const agent = await owner.createAgent({
      provider: "claude",
      cwd: daemon.workDir,
      title: "Internal tools",
    });
    expect((await owner.getMcpServerStatus()).enabled).toBe(false);
    const withServerOff = await agentToolNames(agent.id);
    expect(withServerOff).toEqual(
      expect.arrayContaining(["create_agent", "create_schedule", "create_heartbeat"]),
    );

    // Outside-client settings never shape the agent's catalog.
    const mcpUrl = await startMcpServer();
    await owner.configureMcpServer({ auth: { bearerTokens: false, defaultPermissions: [] } });
    expect(await listToolNames(mcpUrl)).toEqual([]);
    expect(await agentToolNames(agent.id)).toEqual(withServerOff);

    // Agent tool settings shape the agent's catalog and nothing else.
    await owner.patchDaemonConfig({ tools: { groups: { schedules: false } } });
    expect(await agentToolNames(agent.id)).not.toContain("create_schedule");
    await owner.configureMcpServer({ auth: { defaultPermissions: ["automation.manage"] } });
    expect(await listToolNames(mcpUrl)).toContain("create_schedule");
  }, 60_000);

  test("with tokens off, enforces Origin 403 before global CORS", async () => {
    const mcpUrl = await startMcpServer();
    const status = await owner.configureMcpServer({
      auth: { bearerTokens: false, defaultPermissions: ["daemon.read", "workspace.read"] },
    });
    expect(status.auth).toEqual({
      bearerTokens: false,
      oauth: false,
      defaultPermissions: ["daemon.read", "workspace.read"],
    });

    const tools = await listToolNames(mcpUrl);
    expect(tools).toEqual(expect.arrayContaining(["list_hosts", "list_workspaces"]));
    expect(tools).not.toContain("create_agent");

    await owner.configureMcpServer({ auth: { defaultPermissions: ["daemon.read"] } });
    const narrowed = await listToolNames(mcpUrl);
    expect(narrowed).toContain("list_hosts");
    expect(narrowed).not.toContain("list_workspaces");

    // Even a same-origin or allowed-CORS browser Origin is refused with 403 before global CORS
    // on both /mcp and the /mcp/agents alias.
    for (const url of [mcpUrl, `http://127.0.0.1:${daemon.port}/mcp/agents`]) {
      for (const origin of ["https://evil.example", `http://127.0.0.1:${daemon.port}`]) {
        const fromBrowser = await fetch(url, {
          method: "POST",
          headers: { Origin: origin, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
        expect(fromBrowser.status, `${url} ${origin}`).toBe(403);
        expect(fromBrowser.headers.get("access-control-allow-origin")).toBeNull();

        const preflight = await fetch(url, {
          method: "OPTIONS",
          headers: { Origin: origin },
        });
        expect(preflight.status, `OPTIONS ${url} ${origin}`).toBe(403);
        expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
      }
    }

    // /mcp/agents serves the same defaultPermissions catalog when tokens are off.
    expect(await listToolNames(`http://127.0.0.1:${daemon.port}/mcp/agents`)).toEqual(narrowed);

    // Turning tokens back on refuses a client without one instead of granting the defaults.
    await owner.configureMcpServer({ auth: { bearerTokens: true } });
    await expect(listToolNames(mcpUrl)).rejects.toThrow();
  }, 60_000);

  test("aliases /mcp/agents to /mcp on the daemon port and isolates tunnels on an ephemeral loopback listener", async () => {
    const daemonBase = `http://127.0.0.1:${daemon.port}`;
    const aliasUrl = `${daemonBase}/mcp/agents`;
    // While MCP Server is disabled, /mcp/agents returns 404 even over IPC.
    const disabledAlias = await fetch(aliasUrl, {
      method: "POST",
      ...ownerRequest(daemon.ownerEndpoint!),
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(disabledAlias.status).toBe(404);

    const opened: Array<{ host: string; port: number }> = [];
    daemon.daemon.tunnelManager.registerProvider({
      id: "e2e-fake",
      pluginId: "e2e-fake-plugin",
      label: "E2E Fake",
      status: async () => ({ status: "available" }),
      open(_exposureId, target, callbacks) {
        opened.push({ host: target.host, port: target.port });
        queueMicrotask(() =>
          callbacks.onEvent({
            type: "ready",
            url: "https://e2e.tunnel.example",
            stability: "ephemeral",
          }),
        );
        return { close: async () => callbacks.onClosed() };
      },
    });

    await startMcpServer();
    const { token } = await owner.createMcpServerToken({
      label: "Tunnel",
      permissions: ["daemon.read"],
    });
    // When enabled, /mcp/agents uses the exact same External MCP auth, 405 check, and tool catalog as /mcp.
    expect((await fetch(aliasUrl, { method: "POST" })).status).toBe(401);
    expect(
      (
        await fetch(aliasUrl, {
          method: "POST",
          ...ownerRequest(daemon.ownerEndpoint!),
        })
      ).status,
    ).toBe(401);
    const aliasGet = await fetch(aliasUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(aliasGet.status).toBe(405);
    expect(aliasGet.headers.get("allow")).toBe("POST");
    expect(await listToolNames(aliasUrl, token)).toEqual(
      await listToolNames(daemonMcpUrl(), token),
    );

    await owner.configureMcpServer({ tunnelProviderId: "e2e-fake" });
    expect(opened).toHaveLength(1);
    const ephemeral = opened[0]!;
    expect(ephemeral.host).toBe("127.0.0.1");
    expect(ephemeral.port).not.toBe(daemon.port);

    // Ephemeral tunnel listener serves /mcp only and returns 404 for /mcp/agents and daemon routes.
    const ephemeralBase = `http://127.0.0.1:${ephemeral.port}`;
    expect(await listToolNames(`${ephemeralBase}/mcp`, token)).toContain("list_hosts");
    expect((await fetch(`${ephemeralBase}/mcp/agents`, { method: "POST" })).status).toBe(404);
    expect((await fetch(`${ephemeralBase}/api/health`)).status).toBe(404);
    expect((await fetch(`${ephemeralBase}/_internal/mcp/agents`, { method: "POST" })).status).toBe(
      404,
    );
    expect((await fetch(`${ephemeralBase}/ws`)).status).toBe(404);

    // Disabling MCP Server returns 404 on /mcp and /mcp/agents, and closes the ephemeral tunnel listener.
    const stopped = await owner.configureMcpServer({ enabled: false });
    expect(stopped.enabled).toBe(false);
    expect(stopped.mcpUrls).toEqual([]);
    expect((await fetch(`${daemonBase}/mcp`, { method: "POST" })).status).toBe(404);
    expect((await fetch(aliasUrl, { method: "POST" })).status).toBe(404);
    await expect(fetch(`${ephemeralBase}/mcp`, { method: "POST" })).rejects.toThrow();
  }, 60_000);

  test("a tool call routed to a connected host carries the token's permissions", async () => {
    const remote = await createTestPaseoDaemon();
    cleanup.push(() => remote.close());
    const remoteAdmin = createHostClient(`127.0.0.1:${remote.port}`, {
      clientId: "remote-admin",
      reconnect: { enabled: false },
    });
    await remoteAdmin.connect();
    cleanup.push(() => remoteAdmin.close());
    const remoteApi = createPaseoApi(remoteAdmin);
    cleanup.push(async () => remoteApi.dispose());
    const remoteWorkspace = await remoteApi.workspaces.create({
      source: { kind: "directory", path: remote.workDir },
      title: "Remote workspace",
    });

    const wire = await createInspectingHostWire(remote.port, cleanup);
    const localAdmin = createHostClient(`127.0.0.1:${daemon.port}`, {
      clientId: "local-admin",
      reconnect: { enabled: false },
    });
    await localAdmin.connect();
    cleanup.push(() => localAdmin.close());
    const localApi = createPaseoApi(localAdmin);
    cleanup.push(async () => localApi.dispose());
    const savedHost = await localApi.hosts.add({
      connection: `127.0.0.1:${wire.port}`,
      label: "Remote",
    });
    let remoteServerId = "";
    await expect
      .poll(
        async () => {
          const directory = await localApi.hosts.list();
          remoteServerId = directory.hosts[0]?.serverId ?? "";
          return directory.hosts[0]?.status;
        },
        { timeout: 15_000 },
      )
      .toBe("online");

    const mcpUrl = await startMcpServer();

    // The link holds owner permissions, but the routed session gets only the token's.
    const read = await owner.createMcpServerToken({
      label: "Read fleet",
      permissions: ["daemon.read", "workspace.read"],
    });
    const readClient = await connectMcp(mcpUrl, read.token);
    try {
      const listed = await readClient.callTool({
        name: "list_workspaces",
        arguments: { serverId: remoteServerId },
      });
      expect(listed.isError).not.toBe(true);
      expect(JSON.stringify(listed.structuredContent)).toContain(remoteWorkspace.id);
      expect(wire.routedHellos).toEqual([
        { sessionPermissions: ["daemon.read", "workspace.read"] },
      ]);
    } finally {
      await readClient.close();
    }

    // A link narrower than the token wins on the remote host.
    wire.narrowLink(["daemon.read", "workspace.read"]);
    await localApi.hosts.update(savedHost.registrationId, { enabled: false });
    await localApi.hosts.update(savedHost.registrationId, { enabled: true });
    await expect
      .poll(async () => (await localApi.hosts.list()).hosts[0]?.status, { timeout: 15_000 })
      .toBe("online");
    const write = await owner.createMcpServerToken({
      label: "Write",
      permissions: ["daemon.read", "workspace.read", "workspace.write"],
    });
    const writeClient = await connectMcp(mcpUrl, write.token);
    try {
      const denied = await writeClient.callTool({
        name: "create_agent",
        arguments: {
          serverId: remoteServerId,
          workspaceId: remoteWorkspace.id,
          provider: "claude/claude-test-model",
          initialPrompt: "hi",
        },
      });
      expect(denied.isError).toBe(true);
    } finally {
      await writeClient.close();
    }
  }, 60_000);

  describe("create_terminal placement", () => {
    let mcp: McpClient;
    let repo: string;

    beforeEach(async () => {
      const mcpUrl = await startMcpServer();
      const { token } = await owner.createMcpServerToken({
        label: "Terminals",
        permissions: [...MCP_SERVER_PERMISSION_PRESETS.full],
      });
      mcp = await connectMcp(mcpUrl, token);
      cleanup.push(mcp.close.bind(mcp));

      repo = path.join(daemon.workDir, "repo");
      await mkdir(path.join(repo, "nested"), { recursive: true });
      git("init", "-b", "main");
      git("commit", "--allow-empty", "-m", "init");
    }, 60_000);

    function git(...args: string[]): void {
      const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
      execFileSync("git", [...identity, "-c", "commit.gpgsign=false", ...args], {
        cwd: repo,
        stdio: "pipe",
      });
    }

    async function call(
      name: string,
      args: Record<string, unknown>,
      client = mcp,
    ): Promise<Record<string, unknown>> {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      return result.structuredContent as Record<string, unknown>;
    }

    async function refusal(args: Record<string, unknown>, client = mcp): Promise<string> {
      const result = await client.callTool({ name: "create_terminal", arguments: args });
      expect(result.isError, JSON.stringify(result.structuredContent)).toBe(true);
      return JSON.stringify(result.content);
    }

    async function openWorkspace(args: Record<string, unknown>): Promise<{
      id: string;
      cwd: string;
    }> {
      const workspace = await call("create_workspace", args);
      return { id: String(workspace.workspaceId), cwd: String(workspace.cwd) };
    }

    async function openTerminal(args: Record<string, unknown>, client = mcp) {
      const terminal = await call("create_terminal", args, client);
      const id = String(terminal.id);
      const workspaceId = daemon.daemon.terminalManager.getTerminal(id)?.workspaceId;
      await call("kill_terminal", { terminalId: id });
      return { workspaceId, name: terminal.name, cwd: terminal.cwd };
    }

    /** Every registered project and open workspace, background ones included. */
    async function openRecords() {
      const { workspaces } = await call("list_workspaces", { includeBackground: true, limit: 100 });
      return {
        projects: (await owner.listProjects()).projects,
        workspaces: (workspaces as Record<string, unknown>[]).map(
          ({ workspaceId, projectId, cwd, background }) => ({
            workspaceId,
            projectId,
            cwd,
            background,
          }),
        ),
      };
    }

    test("100 terminals join the workspaces already open and add no project or workspace", async () => {
      const main = await openWorkspace({ isolation: "local", path: repo });
      const feature = await openWorkspace({
        isolation: "worktree",
        path: repo,
        baseBranch: "main",
        branchName: "feature",
      });
      await mkdir(path.join(feature.cwd, "nested"));
      const linked = path.join(daemon.workDir, "linked");
      git("worktree", "add", "-b", "linked", linked);
      const alias = path.join(daemon.workDir, "alias");
      await symlink(repo, alias, "junction");
      const places = [
        { cwd: repo, workspaceId: main.id },
        { cwd: path.join(repo, "nested"), workspaceId: main.id },
        { cwd: path.join(alias, "nested"), workspaceId: main.id },
        { cwd: feature.cwd, workspaceId: feature.id },
        { cwd: path.join(feature.cwd, "nested"), workspaceId: feature.id },
        // A linked worktree nobody opened belongs with its main checkout.
        { cwd: linked, workspaceId: main.id },
      ];
      const before = await openRecords();

      for (let index = 0; index < 100; index += 1) {
        const place = places[index % places.length]!;
        const name = `terminal ${index}`;
        expect(await openTerminal({ cwd: place.cwd, name })).toEqual({ ...place, name });
      }
      expect(await openTerminal({ cwd: linked, workspaceId: main.id })).toMatchObject({
        cwd: linked,
        workspaceId: main.id,
      });

      expect(await openRecords()).toEqual(before);
    }, 120_000);

    test("a directory with several workspaces, or none, needs an explicit choice", async () => {
      const first = await openWorkspace({ isolation: "local", path: repo });
      const second = await openWorkspace({ isolation: "local", path: repo });
      const archived = await openWorkspace({ isolation: "local", path: repo });
      await call("archive_workspace", { workspaceId: archived.id });
      const hiddenDir = path.join(repo, "hidden");
      const elsewhereDir = path.join(daemon.workDir, "elsewhere");
      const unknownDir = path.join(daemon.workDir, "unknown");
      for (const directory of [hiddenDir, elsewhereDir, unknownDir]) await mkdir(directory);
      const hidden = await openWorkspace({ isolation: "local", path: hiddenDir, background: true });
      const elsewhere = await openWorkspace({ isolation: "local", path: elsewhereDir });
      const before = await openRecords();

      const ambiguous = await refusal({ cwd: repo });
      expect(ambiguous).toContain(first.id);
      expect(ambiguous).toContain(second.id);
      expect(ambiguous).not.toContain(archived.id);

      expect(await refusal({ cwd: unknownDir })).toContain("No open workspace");
      const hiddenRefusal = await refusal({ cwd: hiddenDir });
      expect(hiddenRefusal).toContain("No open workspace");
      expect(hiddenRefusal).not.toContain(hidden.id);

      for (const workspaceId of [archived.id, "wks_missing"]) {
        expect(await refusal({ cwd: repo, workspaceId })).toContain("not active or does not exist");
      }
      expect(await refusal({ cwd: repo, workspaceId: elsewhere.id })).toContain("does not cover");
      expect(await refusal({ cwd: unknownDir, workspaceId: first.id })).toContain("does not cover");
      expect(await call("list_terminals", { all: true })).toEqual({ terminals: [] });

      for (const [cwd, workspaceId] of [
        [repo, second.id],
        [hiddenDir, hidden.id],
        // A workspace opened on a subfolder shares the checkout around it.
        [repo, hidden.id],
      ]) {
        expect(await openTerminal({ cwd, workspaceId })).toMatchObject({ cwd, workspaceId });
      }
      expect(await openRecords()).toEqual(before);
    }, 60_000);

    test("an agent's terminal stays in the agent's workspace", async () => {
      const own = await openWorkspace({ isolation: "local", path: repo });
      const otherDir = path.join(daemon.workDir, "other");
      await mkdir(otherDir);
      const other = await openWorkspace({ isolation: "local", path: otherDir });
      const agent = await owner.createAgent({
        provider: "claude",
        cwd: repo,
        workspaceId: own.id,
        title: "Terminal owner",
      });
      const token = daemon.daemon.agentManager.getAgentMcpToken(agent.id);
      const agentMcp = await connectMcp(
        `http://127.0.0.1:${daemon.port}/_internal/mcp/agents`,
        token!,
      );
      cleanup.push(agentMcp.close.bind(agentMcp));
      const before = await openRecords();

      for (const args of [{}, { cwd: otherDir }, { workspaceId: own.id }]) {
        expect((await openTerminal(args, agentMcp)).workspaceId).toBe(own.id);
      }
      expect(await refusal({ cwd: otherDir, workspaceId: other.id }, agentMcp)).toContain(own.id);
      expect(await openRecords()).toEqual(before);
    }, 60_000);
  });
});

describe("MCP Server on a password-protected daemon", () => {
  test("authenticates /mcp with its own token independent of the daemon password, honors Host allowlist, and returns 404 when disabled", async () => {
    const daemon = await createTestPaseoDaemon({
      auth: { password: hashDaemonPassword("correct horse") },
      hostnames: [],
    });
    const owner = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      password: "correct horse",
    });
    try {
      await owner.connect();
      const mcpUrl = `http://127.0.0.1:${daemon.port}/mcp`;
      expect((await fetch(mcpUrl, { method: "POST" })).status).toBe(404);

      await owner.configureMcpServer({ enabled: true });
      const { token } = await owner.createMcpServerToken({
        label: "External",
        permissions: ["daemon.read"],
      });
      // DNS-rebinding Host allowlist runs before /mcp on the main daemon port.
      const badHost = await rawRequest({
        port: daemon.port,
        path: "/mcp",
        method: "POST",
        headers: { Host: "evil.attacker.example", Authorization: `Bearer ${token}` },
      });
      expect(badHost.status).toBe(403);

      // Daemon password is NOT accepted on /mcp, while the MCP Server token IS accepted.
      await expect(listToolNames(mcpUrl, "correct horse")).rejects.toThrow();
      expect(await listToolNames(mcpUrl, token)).toContain("list_hosts");
    } finally {
      await owner.close();
      await daemon.close();
    }
  }, 60_000);
});

describe("MCP Server across a restart", () => {
  test("keeps its settings, and its tokens as hashes in the private daemon database", async () => {
    const root = await createTempDir("paseo-mcp-restart-");
    const workDir = await createTempDir("paseo-mcp-restart-work-");
    let token: string;
    const first = await createTestPaseoDaemon({ paseoHomeRoot: root, workDir, cleanup: false });
    const firstOwner = new DaemonClient({ url: `ws://127.0.0.1:${first.port}/ws` });
    try {
      await firstOwner.connect();
      await firstOwner.configureMcpServer({ enabled: true });
      ({ token } = await firstOwner.createMcpServerToken({
        label: "Survives",
        permissions: ["daemon.read"],
      }));
    } finally {
      await firstOwner.close();
      await first.close();
    }

    const file = path.join(first.paseoHome, "paseo.db");
    // Windows has no POSIX file modes.
    if (process.platform !== "win32") {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
    expect((await readFile(file)).includes(token.slice(-43))).toBe(false);
    expect(await readdir(first.paseoHome)).not.toContain("mcp-server");
    const database = openDaemonDatabase({
      path: file,
      modules: [mcpServerSchema],
      logger: pino({ level: "silent" }),
    });
    try {
      const rows = database.read((sql) =>
        sql.all("SELECT label, permissions_json FROM mcp_server_credentials"),
      );
      expect(rows).toEqual([{ label: "Survives", permissions_json: '["daemon.read"]' }]);
    } finally {
      database.close();
    }

    const second = await createTestPaseoDaemon({ paseoHomeRoot: root, workDir, cleanup: false });
    try {
      expect(await listToolNames(`http://127.0.0.1:${second.port}/mcp`, token)).toContain(
        "list_hosts",
      );
    } finally {
      await second.close();
    }
  }, 90_000);
});

const APP_REDIRECT = "http://127.0.0.1:9/callback";

/** An MCP app's OAuth state, kept in memory the way a real app keeps it on disk. */
class AppOAuthProvider implements OAuthClientProvider {
  authorizationUrl: URL | null = null;
  private information: Awaited<ReturnType<OAuthClientProvider["clientInformation"]>>;
  private saved: Awaited<ReturnType<OAuthClientProvider["tokens"]>>;
  private verifier = "";

  get redirectUrl() {
    return APP_REDIRECT;
  }
  get clientMetadata() {
    return {
      client_name: "Test App",
      redirect_uris: [APP_REDIRECT],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  clientInformation() {
    return this.information;
  }
  saveClientInformation(information: NonNullable<typeof this.information>) {
    this.information = information;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(tokens: NonNullable<typeof this.saved>) {
    this.saved = tokens;
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }
  codeVerifier() {
    return this.verifier;
  }
}

async function connectApp(mcpUrl: string, provider: AppOAuthProvider): Promise<McpClient> {
  const client = new McpClient({ name: "test-app", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider }),
  );
  return client;
}

/** Follows the sign-in the way a browser would, one hop at a time. */
async function browserGet(url: string | URL): Promise<Response> {
  return await fetch(url, { redirect: "manual" });
}

interface StartedSignIn {
  clientId: string;
  verifier: string;
  waitingUrl: URL;
  codeUrl: URL;
}

/** Registers an app and opens its sign-in page against `base`, the address the app was given. */
async function startSignIn(base: string, clientName: string): Promise<StartedSignIn> {
  const registered = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: clientName, redirect_uris: [APP_REDIRECT] }),
  });
  expect(registered.status).toBe(201);
  const { client_id: clientId } = (await registered.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const authorizeUrl = new URL(`${base}/oauth/authorize`);
  authorizeUrl.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: APP_REDIRECT,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "xyz",
  }).toString();
  const authorize = await browserGet(authorizeUrl);
  expect(authorize.status).toBe(303);
  const waitingUrl = new URL(authorize.headers.get("location")!, base);
  const page = await (await browserGet(waitingUrl)).text();
  const match = /(?:href|action)="(\/oauth\/authorize\/code\?[^"]+)"/u.exec(page);
  if (!match) throw new Error("The sign-in page has no approval code link");
  return {
    clientId,
    verifier,
    waitingUrl,
    codeUrl: new URL(match[1]!.replaceAll("&amp;", "&"), base),
  };
}

/**
 * Types an approval code into the sign-in page and exchanges the returned code for a token.
 * `issuer` is the address the app was told about, which differs from `base` behind a tunnel.
 */
async function finishSignInWithCode(
  base: string,
  signIn: StartedSignIn,
  approvalCode: string,
  issuer = base,
): Promise<string> {
  const approved = await fetch(signIn.codeUrl, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: approvalCode }),
  });
  expect(approved.status).toBe(303);
  const callback = new URL(approved.headers.get("location")!);
  expect(callback.searchParams.get("iss")).toBe(issuer);
  const token = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: callback.searchParams.get("code")!,
      redirect_uri: APP_REDIRECT,
      client_id: signIn.clientId,
      code_verifier: signIn.verifier,
    }),
  });
  expect(token.status).toBe(200);
  return ((await token.json()) as { access_token: string }).access_token;
}

describe("MCP Server sign-in", () => {
  let daemon: TestPaseoDaemon;
  let owner: DaemonClient;

  beforeEach(async () => {
    daemon = await createTestPaseoDaemon();
    owner = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    await owner.connect();
  }, 60_000);

  afterEach(async () => {
    await owner?.close();
    await daemon?.close();
  }, 60_000);

  test("an app signs in on the daemon port after the owner approves it, and only gets what was granted", async () => {
    const base = `http://127.0.0.1:${daemon.port}`;
    const mcpUrl = `${base}/mcp`;
    expect((await fetch(`${base}/.well-known/oauth-authorization-server`)).status).toBe(404);
    const status = await owner.configureMcpServer({
      enabled: true,
      auth: { bearerTokens: false, oauth: true },
    });
    expect(status.auth).toEqual({ bearerTokens: false, oauth: true, defaultPermissions: [] });
    const { token: ownerToken } = await owner.createMcpServerToken({
      label: "Refused while tokens are off",
      permissions: ["daemon.read"],
    });
    const refused = await fetch(mcpUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toContain(
      `resource_metadata="${base}/.well-known/oauth-protected-resource"`,
    );

    const app = new AppOAuthProvider();
    await expect(connectApp(mcpUrl, app)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(app.authorizationUrl?.origin).toBe(base);
    const authorize = await browserGet(app.authorizationUrl!);
    expect(authorize.status).toBe(303);
    const waitingUrl = new URL(authorize.headers.get("location")!, base);
    const page = await (await browserGet(waitingUrl)).text();

    const { approvals } = await owner.listMcpServerAccess();
    expect(approvals).toEqual([
      expect.objectContaining({ clientName: "Test App", redirectHost: "127.0.0.1:9" }),
    ]);
    expect(page).toContain(approvals![0]!.verificationCode);
    await owner.decideMcpServerApproval({
      approvalId: approvals![0]!.id,
      decision: "approve",
      permissions: [...MCP_SERVER_PERMISSION_PRESETS.read],
    });

    const handoff = await browserGet(waitingUrl);
    expect(handoff.status).toBe(303);
    const callback = new URL(handoff.headers.get("location")!);
    await new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: app }).finishAuth(
      callback.searchParams,
    );
    const client = await connectApp(mcpUrl, app);
    try {
      const tools = (await client.listTools()).tools.map((tool) => tool.name);
      expect(tools).toContain("list_agents");
      expect(tools).not.toContain("create_agent");
    } finally {
      await client.close();
    }

    const access = await owner.listMcpServerAccess();
    expect(access.approvals).toEqual([]);
    const signedIn = access.credentials.find((credential) => credential.authKind === "oauth");
    expect(signedIn).toMatchObject({
      label: "Test App",
      redirectHost: "127.0.0.1:9",
      permissions: [...MCP_SERVER_PERMISSION_PRESETS.read],
    });
    expect(signedIn!.lastUsedAt).not.toBeNull();

    // Revoking signs the app out on its next request.
    expect(await owner.revokeMcpServerCredential(signedIn!.id)).toBe(true);
    const revoked = new AppOAuthProvider();
    revoked.saveTokens(app.tokens()!);
    await expect(connectApp(mcpUrl, revoked)).rejects.toBeInstanceOf(UnauthorizedError);
  }, 60_000);

  test("through a tunnel, sign-in uses the tunnel's address and the listener serves nothing else", async () => {
    const tunnelUrl = "https://e2e.tunnel.example";
    const opened: Array<{ port: number }> = [];
    daemon.daemon.tunnelManager.registerProvider({
      id: "e2e-fake",
      pluginId: "e2e-fake-plugin",
      label: "E2E Fake",
      status: async () => ({ status: "available" }),
      open(_exposureId, target, callbacks) {
        opened.push({ port: target.port });
        queueMicrotask(() =>
          callbacks.onEvent({ type: "ready", url: tunnelUrl, stability: "ephemeral" }),
        );
        return { close: async () => callbacks.onClosed() };
      },
    });
    await owner.configureMcpServer({
      enabled: true,
      auth: { bearerTokens: false, oauth: true },
      tunnelProviderId: "e2e-fake",
    });
    expect(opened).toHaveLength(1);
    const listener = `http://127.0.0.1:${opened[0]!.port}`;

    const challenge = await fetch(`${listener}/mcp`, { method: "POST" });
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get("www-authenticate")).toContain(
      `resource_metadata="${tunnelUrl}/.well-known/oauth-protected-resource"`,
    );
    expect(
      await (await fetch(`${listener}/.well-known/oauth-authorization-server`)).json(),
    ).toMatchObject({ issuer: tunnelUrl, token_endpoint: `${tunnelUrl}/oauth/token` });

    const signIn = await startSignIn(listener, "Tunnel App");
    const { code } = await owner.createMcpServerApprovalCode([
      ...MCP_SERVER_PERMISSION_PRESETS.orchestrate,
    ]);
    const accessToken = await finishSignInWithCode(listener, signIn, code, tunnelUrl);
    expect((await owner.listMcpServerAccess()).approvals).toEqual([]);
    const tools = await listToolNames(`${listener}/mcp`, accessToken);
    expect(tools).toContain("create_agent");
    // The same sign-in works on the daemon port: one credential store, two addresses.
    expect(await listToolNames(`http://127.0.0.1:${daemon.port}/mcp`, accessToken)).toEqual(tools);

    expect((await fetch(`${listener}/api/health`)).status).toBe(404);
    expect((await fetch(`${listener}/_internal/mcp/agents`, { method: "POST" })).status).toBe(404);

    // The last way in cannot be turned off while the tunnel is configured.
    await expect(owner.configureMcpServer({ auth: { oauth: false } })).rejects.toThrow(
      "Keep Bearer tokens or OAuth on while a tunnel is set.",
    );
  }, 60_000);
});

describe("MCP Server sign-in across a restart", () => {
  test("keeps an app signed in with the same signing key", async () => {
    const root = await createTempDir("paseo-mcp-oauth-restart-");
    const workDir = await createTempDir("paseo-mcp-oauth-restart-work-");
    const first = await createTestPaseoDaemon({ paseoHomeRoot: root, workDir, cleanup: false });
    const firstOwner = new DaemonClient({ url: `ws://127.0.0.1:${first.port}/ws` });
    let accessToken: string;
    let clientId: string;
    try {
      await firstOwner.connect();
      await firstOwner.configureMcpServer({ enabled: true, auth: { oauth: true } });
      const base = `http://127.0.0.1:${first.port}`;
      const signIn = await startSignIn(base, "Survives");
      clientId = signIn.clientId;
      const { code } = await firstOwner.createMcpServerApprovalCode(["daemon.read"]);
      accessToken = await finishSignInWithCode(base, signIn, code);
    } finally {
      await firstOwner.close();
      await first.close();
    }

    const second = await createTestPaseoDaemon({ paseoHomeRoot: root, workDir, cleanup: false });
    const secondOwner = new DaemonClient({ url: `ws://127.0.0.1:${second.port}/ws` });
    try {
      await secondOwner.connect();
      const secondBase = `http://127.0.0.1:${second.port}`;
      expect(await listToolNames(`${secondBase}/mcp`, accessToken)).toContain("list_hosts");
      expect((await secondOwner.listMcpServerAccess()).credentials).toEqual([
        expect.objectContaining({ label: "Survives", authKind: "oauth" }),
      ]);
      // A client registered before the restart is still recognised, because the key is stored.
      const authorizeUrl = new URL(`${secondBase}/oauth/authorize`);
      authorizeUrl.search = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: APP_REDIRECT,
        code_challenge: createHash("sha256").update("verifier").digest("base64url"),
        code_challenge_method: "S256",
      }).toString();
      expect((await browserGet(authorizeUrl)).status).toBe(303);
    } finally {
      await secondOwner.close();
      await second.close();
    }
  }, 90_000);
});
