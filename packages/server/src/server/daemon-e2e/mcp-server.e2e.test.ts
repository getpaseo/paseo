import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { MCP_SERVER_PERMISSION_PRESETS, type DaemonPermission } from "@getpaseo/protocol/messages";
import { WebSocket, WebSocketServer } from "ws";
import { hashDaemonPassword } from "../auth.js";
import { openDaemonDatabase } from "../database/index.js";
import { mcpServerSchema } from "../mcp-server/index.js";
import { readLocalCredential } from "../local-credential.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (typeof address !== "object" || !address) throw new Error("No port");
  return address.port;
}

async function connectMcp(url: string, token?: string): Promise<McpClient> {
  const client = new McpClient({ name: "mcp-server-e2e", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
    }),
  );
  return client;
}

async function listToolNames(url: string, token?: string): Promise<string[]> {
  const client = await connectMcp(url, token);
  try {
    return (await client.listTools()).tools.map((tool) => tool.name);
  } finally {
    await client.close();
  }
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

const RETIRED_ROUTE_MESSAGE =
  "This endpoint moved. Open Settings → MCP Server in Paseo for the new URL and access settings.";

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

  async function startMcpServer(): Promise<string> {
    const port = await freePort();
    const status = await owner.configureMcpServer({ enabled: true, port });
    expect(status.listener).toMatchObject({ state: "listening", port });
    return `http://127.0.0.1:${port}/mcp`;
  }

  async function agentToolNames(agentId: string): Promise<string[]> {
    const token = daemon.daemon.agentManager.getAgentMcpToken(agentId);
    if (!token) throw new Error(`Agent ${agentId} has no MCP token`);
    return listToolNames(`http://127.0.0.1:${daemon.port}/_internal/mcp/agents`, token);
  }

  test("is off until the owner turns it on", async () => {
    const status = await owner.getMcpServerStatus();
    expect(status).toMatchObject({
      enabled: false,
      listener: { host: "127.0.0.1", port: 6770, state: "stopped", url: null },
      tunnel: null,
      publicUrl: null,
      mcpUrls: [],
      auth: { bearerTokens: true, defaultPermissions: [] },
    });
    expect((await owner.listMcpServerAccess()).credentials).toEqual([]);
  }, 60_000);

  test("with agent tools off, a token client works until its token is revoked", async () => {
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
    expect((await owner.getMcpServerStatus()).listener.state).toBe("stopped");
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

  test("with tokens off, every client gets the default permissions and browsers are refused", async () => {
    const mcpUrl = await startMcpServer();
    const status = await owner.configureMcpServer({
      auth: { bearerTokens: false, defaultPermissions: ["daemon.read", "workspace.read"] },
    });
    expect(status.auth).toEqual({
      bearerTokens: false,
      defaultPermissions: ["daemon.read", "workspace.read"],
    });

    const tools = await listToolNames(mcpUrl);
    expect(tools).toEqual(expect.arrayContaining(["list_hosts", "list_workspaces"]));
    expect(tools).not.toContain("create_agent");

    await owner.configureMcpServer({ auth: { defaultPermissions: ["daemon.read"] } });
    const narrowed = await listToolNames(mcpUrl);
    expect(narrowed).toContain("list_hosts");
    expect(narrowed).not.toContain("list_workspaces");

    const fromBrowser = await fetch(mcpUrl, {
      method: "POST",
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(fromBrowser.status).toBe(403);

    // Turning tokens back on refuses a client without one instead of granting the defaults.
    await owner.configureMcpServer({ auth: { bearerTokens: true } });
    await expect(listToolNames(mcpUrl)).rejects.toThrow();
  }, 60_000);

  test("the listener serves only /mcp, and the daemon port serves no outside MCP", async () => {
    const mcpUrl = await startMcpServer();
    const base = new URL(mcpUrl).origin;
    expect((await fetch(`${base}/api/health`)).status).toBe(404);
    expect((await fetch(`${base}/_internal/mcp/agents`, { method: "POST" })).status).toBe(404);

    const daemonBase = `http://127.0.0.1:${daemon.port}`;
    // A client still configured with the old agent bridge URL gets directions, never tools.
    await expect(
      connectMcp(`${daemonBase}/mcp/agents`, readLocalCredential(daemon.paseoHome) ?? undefined),
    ).rejects.toThrow(RETIRED_ROUTE_MESSAGE);
    expect((await fetch(`${daemonBase}/mcp`, { method: "POST" })).status).toBe(404);

    const stopped = await owner.configureMcpServer({ enabled: false });
    expect(stopped.listener.state).toBe("stopped");
    expect(stopped.mcpUrls).toEqual([]);
    await expect(fetch(mcpUrl, { method: "POST" })).rejects.toThrow();
    const restarted = await owner.configureMcpServer({ enabled: true });
    expect(restarted.listener).toMatchObject({
      state: "listening",
      port: stopped.listener.port,
    });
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
});

describe("the retired agent bridge URL", () => {
  test("answers 410 Gone with directions, even when the old credential no longer works", async () => {
    const daemon = await createTestPaseoDaemon({
      auth: { password: hashDaemonPassword("correct horse") },
    });
    try {
      const response = await fetch(`http://127.0.0.1:${daemon.port}/mcp/agents`, {
        method: "POST",
        headers: { Authorization: "Bearer stale-credential", "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(response.status).toBe(410);
      expect(await response.json()).toEqual({
        error: "gone",
        error_description: RETIRED_ROUTE_MESSAGE,
      });
    } finally {
      await daemon.close();
    }
  }, 60_000);
});

describe("MCP Server across a restart", () => {
  test("keeps its settings, and its tokens as hashes in the private daemon database", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-mcp-restart-"));
    const port = await freePort();
    let token: string;
    try {
      const first = await createTestPaseoDaemon({ paseoHomeRoot: root, cleanup: false });
      const firstOwner = new DaemonClient({ url: `ws://127.0.0.1:${first.port}/ws` });
      try {
        await firstOwner.connect();
        await firstOwner.configureMcpServer({ enabled: true, port });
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

      const second = await createTestPaseoDaemon({ paseoHomeRoot: root, cleanup: false });
      try {
        expect(await listToolNames(`http://127.0.0.1:${port}/mcp`, token)).toContain("list_hosts");
      } finally {
        await second.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 90_000);
});
