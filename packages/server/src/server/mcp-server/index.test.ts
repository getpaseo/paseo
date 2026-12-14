import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import pino from "pino";
import { z } from "zod";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { DaemonPermission, McpServerStatus } from "@getpaseo/protocol/messages";
import { OWNER_PERMISSIONS } from "../authorization/index.js";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import type { DaemonMcpServerConfig } from "../persisted-config.js";
import { TunnelManager, type RegisteredTunnelProvider } from "../tunnels/manager.js";
import { mcpServerSchema, PaseoMcpServer } from "./index.js";

const OWNER = new Set<DaemonPermission>(OWNER_PERMISSIONS);

/** One tool per granted permission, so a test can read the grant back from tools/list. */
function permissionServer(permissions: readonly DaemonPermission[]): McpServer {
  const server = new McpServer({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
  for (const permission of permissions) {
    server.registerTool(
      `tool_${permission.replace(".", "_")}`,
      { description: permission, inputSchema: z.object({}) },
      async () => ({ content: [{ type: "text", text: permission }] }),
    );
  }
  return server;
}

/** A tunnel provider that becomes ready at a fixed URL as soon as it opens. */
function fakeTunnelProvider(url: string, opened: string[]): RegisteredTunnelProvider {
  return {
    id: "fake",
    pluginId: "fake-plugin",
    label: "Fake",
    status: async () => ({ status: "available" }),
    open(exposureId, target, callbacks) {
      opened.push(`${exposureId} ${target.host}:${target.port}`);
      queueMicrotask(() => callbacks.onEvent({ type: "ready", url, stability: "ephemeral" }));
      return { close: async () => callbacks.onClosed() };
    },
  };
}

describe("PaseoMcpServer", () => {
  let home: string;
  let database: DaemonDatabase;
  let config: DaemonMcpServerConfig;
  let tunnels: TunnelManager;
  let mcpServer: PaseoMcpServer;

  function createMcpServer(): PaseoMcpServer {
    return new PaseoMcpServer({
      database,
      config: {
        read: () => config,
        update: async (change) => {
          config = change(config);
        },
      },
      tunnels,
      createMcpServer: permissionServer,
      logger: pino({ level: "silent" }),
      defaultPort: 0,
    });
  }

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "paseo-mcp-server-"));
    database = openDatabase();
    config = {};
    tunnels = new TunnelManager();
    mcpServer = createMcpServer();
    await mcpServer.start();
  });

  afterEach(async () => {
    await mcpServer.stop();
    database.close();
    await rm(home, { recursive: true, force: true });
  });

  function openDatabase(): DaemonDatabase {
    return openDaemonDatabase({
      path: path.join(home, "paseo.db"),
      modules: [mcpServerSchema],
      logger: pino({ level: "silent" }),
    });
  }

  async function listTools(url: string, token?: string): Promise<string[]> {
    const client = new McpClient({ name: "test", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
      }),
    );
    try {
      return (await client.listTools()).tools.map((tool) => tool.name);
    } finally {
      await client.close();
    }
  }

  function nextStatus(predicate: (status: McpServerStatus) => boolean) {
    return new Promise<McpServerStatus>((resolve) => {
      const stop = mcpServer.subscribeStatus((status) => {
        if (!predicate(status)) return;
        stop();
        resolve(status);
      });
    });
  }

  test("starts disabled with Bearer tokens required and no default permissions", () => {
    const status = mcpServer.getStatus();
    expect(status.enabled).toBe(false);
    expect(status.listener).toMatchObject({ host: "127.0.0.1", state: "stopped", url: null });
    expect(status.auth).toEqual({ bearerTokens: true, defaultPermissions: [] });
    expect(status.mcpUrls).toEqual([]);
  });

  test("preserves the saved tunnel provider while stopped and opens it when enabled", async () => {
    const opened: string[] = [];
    tunnels.registerProvider(fakeTunnelProvider("https://saved.tunnel.example", opened));

    const stopped = await mcpServer.configure({ enabled: false, tunnelProviderId: "fake" }, OWNER);
    expect(stopped.tunnel).toEqual({
      providerId: "fake",
      state: "closed",
      url: null,
      stability: null,
      detail: null,
      error: null,
    });
    expect(stopped.mcpUrls).toEqual([]);
    expect(opened).toEqual([]);

    const ready = nextStatus((status) => status.tunnel?.state === "ready");
    await mcpServer.configure({ enabled: true }, OWNER);
    const started = await ready;
    expect(started.tunnel).toMatchObject({
      providerId: "fake",
      state: "ready",
      url: "https://saved.tunnel.example",
    });
    expect(started.mcpUrls).toContain("https://saved.tunnel.example/mcp");
  });

  test("a tunnel attached before its provider loads opens once the provider registers", async () => {
    const waiting = await mcpServer.configure({ enabled: true, tunnelProviderId: "fake" }, OWNER);
    expect(waiting.tunnel).toMatchObject({ providerId: "fake", state: "error" });
    expect(waiting.tunnel?.error).toBeTruthy();
    const localUrl = waiting.listener.url!;
    expect(waiting.mcpUrls).toEqual([localUrl]);

    const opened: string[] = [];
    const ready = nextStatus((status) => status.tunnel?.state === "ready");
    tunnels.registerProvider(fakeTunnelProvider("https://abc.tunnel.example", opened));
    const status = await ready;
    expect(opened).toEqual([`mcp-server 127.0.0.1:${waiting.listener.port}`]);
    expect(status.tunnel).toMatchObject({
      url: "https://abc.tunnel.example",
      stability: "ephemeral",
    });
    expect(status.mcpUrls).toEqual(["https://abc.tunnel.example/mcp", localUrl]);

    const detached = await mcpServer.configure({ tunnelProviderId: null }, OWNER);
    expect(detached.tunnel).toBeNull();
    expect(tunnels.getExposure("mcp-server")).toBeNull();
    expect(detached.listener.state).toBe("listening");
  });

  test("auth settings apply to the next request without restarting the listener", async () => {
    const started = await mcpServer.configure(
      { enabled: true, auth: { defaultPermissions: ["daemon.read"] } },
      OWNER,
    );
    const url = started.listener.url!;
    const { token } = await mcpServer.createToken({
      label: "App",
      permissions: ["daemon.read", "workspace.read"],
      expiresAt: null,
      grantor: OWNER,
    });
    expect(await listTools(url, token)).toEqual(["tool_daemon_read", "tool_workspace_read"]);
    // While tokens are required, a missing or failed token never falls back to the defaults.
    await expect(listTools(url)).rejects.toThrow();
    await expect(listTools(url, `${token.slice(0, -1)}x`)).rejects.toThrow();

    const open = await mcpServer.configure({ auth: { bearerTokens: false } }, OWNER);
    expect(open.listener.port).toBe(started.listener.port);
    expect(open.auth).toEqual({ bearerTokens: false, defaultPermissions: ["daemon.read"] });
    expect(await listTools(url)).toEqual(["tool_daemon_read"]);

    await mcpServer.configure({ auth: { bearerTokens: true } }, OWNER);
    await expect(listTools(url)).rejects.toThrow();
    expect(await listTools(url, token)).toEqual(["tool_daemon_read", "tool_workspace_read"]);
  });

  test("an address being removed keeps the old auth settings until it stops serving", async () => {
    let closeStarted!: () => void;
    const closing = new Promise<void>((resolve) => {
      closeStarted = resolve;
    });
    let releaseClose!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    tunnels.registerProvider({
      ...fakeTunnelProvider("https://slow.tunnel.example", []),
      open(_exposureId, _target, callbacks) {
        queueMicrotask(() =>
          callbacks.onEvent({
            type: "ready",
            url: "https://slow.tunnel.example",
            stability: "ephemeral",
          }),
        );
        return {
          close: async () => {
            closeStarted();
            await released;
            callbacks.onClosed();
          },
        };
      },
    });
    const started = await mcpServer.configure({ enabled: true, tunnelProviderId: "fake" }, OWNER);
    const oldUrl = started.listener.url!;

    // One change both moves the listener and turns tokens off.
    const moving = mcpServer.configure(
      {
        listenHost: "localhost",
        auth: { bearerTokens: false, defaultPermissions: ["daemon.read"] },
      },
      OWNER,
    );
    await closing;
    await expect(listTools(oldUrl)).rejects.toThrow();

    releaseClose();
    const moved = await moving;
    expect(await listTools(moved.listener.url!)).toEqual(["tool_daemon_read"]);
  });

  test("an owner cannot grant permissions or change settings their session does not hold", async () => {
    const accessManager = new Set<DaemonPermission>(["daemon.read", "access.manage"]);
    await expect(
      mcpServer.createToken({
        label: "App",
        permissions: ["daemon.read", "workspace.write"],
        expiresAt: null,
        grantor: accessManager,
      }),
    ).rejects.toMatchObject({ code: "permission_denied" });
    await expect(
      mcpServer.configure(
        { auth: { bearerTokens: false, defaultPermissions: ["workspace.write"] } },
        accessManager,
      ),
    ).rejects.toMatchObject({ code: "permission_denied" });
    // Network settings need tunnel.manage; who may connect needs access.manage.
    await expect(mcpServer.configure({ enabled: true }, accessManager)).rejects.toMatchObject({
      code: "permission_denied",
    });
    await expect(
      mcpServer.configure(
        { auth: { bearerTokens: false } },
        new Set<DaemonPermission>(["tunnel.manage"]),
      ),
    ).rejects.toMatchObject({ code: "permission_denied" });

    // Saved default permissions beyond the grantor's cannot be switched on by turning tokens off.
    await mcpServer.configure(
      { enabled: true, auth: { defaultPermissions: ["workspace.write"] } },
      OWNER,
    );
    await expect(
      mcpServer.configure({ auth: { bearerTokens: false } }, accessManager),
    ).rejects.toMatchObject({ code: "permission_denied" });
    expect(config.auth?.bearerTokens).toBeUndefined();

    // A tunnel operator can stop or narrow an open listener whose defaults exceed their
    // permissions, but cannot start it or widen where it serves.
    await mcpServer.configure({ enabled: false, auth: { bearerTokens: false } }, OWNER);
    const tunnelOperator = new Set<DaemonPermission>(["tunnel.manage"]);
    await expect(mcpServer.configure({ enabled: true }, tunnelOperator)).rejects.toMatchObject({
      code: "permission_denied",
    });

    await mcpServer.configure(
      { enabled: true, listenHost: "0.0.0.0", publicUrl: "https://old.example.com" },
      OWNER,
    );
    await expect(
      mcpServer.configure({ publicUrl: "https://new.example.com" }, tunnelOperator),
    ).rejects.toMatchObject({ code: "permission_denied" });
    const narrowedHost = await mcpServer.configure({ listenHost: "127.0.0.1" }, tunnelOperator);
    expect(narrowedHost.listener.host).toBe("127.0.0.1");
    await expect(
      mcpServer.configure({ listenHost: "0.0.0.0" }, tunnelOperator),
    ).rejects.toMatchObject({ code: "permission_denied" });
    const narrowed = await mcpServer.configure({ publicUrl: null }, tunnelOperator);
    expect(narrowed.publicUrl).toBeNull();
    const stopped = await mcpServer.configure({ enabled: false }, tunnelOperator);
    expect(stopped.enabled).toBe(false);
    expect(mcpServer.getAccess().credentials).toEqual([]);
  });

  test("tokens survive a daemon restart", async () => {
    const { credential, token } = await mcpServer.createToken({
      label: "Script",
      permissions: ["daemon.read"],
      expiresAt: null,
      grantor: OWNER,
    });
    await mcpServer.stop();
    database.close();

    database = openDatabase();
    mcpServer = createMcpServer();
    await mcpServer.start();
    const status = await mcpServer.configure({ enabled: true }, OWNER);
    expect(mcpServer.getAccess().credentials).toEqual([credential]);
    expect(await listTools(status.listener.url!, token)).toEqual(["tool_daemon_read"]);
  });

  test("refuses a token name that SQLite would cut short", async () => {
    await expect(
      mcpServer.createToken({
        label: "Bot\u0000hidden",
        permissions: ["daemon.read"],
        expiresAt: null,
        grantor: OWNER,
      }),
    ).rejects.toMatchObject({ code: "invalid_config" });
    expect(mcpServer.getAccess().credentials).toEqual([]);
  });

  test("a public URL written with a trailing slash still gives the /mcp address", async () => {
    config = { publicUrl: "https://mcp.example.com/" };
    const status = await mcpServer.configure({ enabled: true }, OWNER);
    expect(status.mcpUrls[0]).toBe("https://mcp.example.com/mcp");
  });

  test("a saved plain http public URL off this computer is not advertised", async () => {
    config = { publicUrl: "http://mcp.example.com" };
    const status = await mcpServer.configure({ enabled: true }, OWNER);
    expect(status.publicUrl).toBeNull();
    expect(status.mcpUrls).toEqual([status.listener.url]);

    config = { ...config, publicUrl: "http://localhost:8080" };
    expect((await mcpServer.configure({}, OWNER)).mcpUrls[0]).toBe("http://localhost:8080/mcp");
  });

  test("a public URL uses https unless it points at this computer", async () => {
    for (const publicUrl of ["http://mcp.example.com", "http://192.168.1.20:8080"]) {
      await expect(mcpServer.configure({ publicUrl }, OWNER)).rejects.toMatchObject({
        code: "invalid_config",
      });
    }
    for (const publicUrl of [
      "https://mcp.example.com",
      "http://localhost:8080",
      "http://127.0.0.1:9000",
      "http://[::1]:7000",
    ]) {
      await mcpServer.configure({ publicUrl }, OWNER);
      expect(config.publicUrl).toBe(publicUrl);
    }
  });

  test("rejects a public URL with a path", async () => {
    await expect(
      mcpServer.configure({ publicUrl: "https://mcp.example.com/paseo" }, OWNER),
    ).rejects.toMatchObject({ code: "invalid_config" });
    await mcpServer.configure({ publicUrl: "https://MCP.example.com/" }, OWNER);
    expect(config.publicUrl).toBe("https://mcp.example.com");
  });
});
