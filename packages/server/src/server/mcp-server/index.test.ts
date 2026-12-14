import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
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
import { mcpServerSchema, PaseoMcpServer, type McpServerDaemonAddress } from "./index.js";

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

/** A tunnel provider that records the target host:port it exposes and becomes ready immediately. */
function fakeTunnelProvider(
  url: string,
  opened: Array<{ exposureId: string; host: string; port: number }>,
): RegisteredTunnelProvider {
  return {
    id: "fake",
    pluginId: "fake-plugin",
    label: "Fake",
    status: async () => ({ status: "available" }),
    open(exposureId, target, callbacks) {
      opened.push({ exposureId, host: target.host, port: target.port });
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
  let daemonAddress: McpServerDaemonAddress;
  let daemonHttp: Server;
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
      getDaemonAddress: () => daemonAddress,
      tunnels,
      createMcpServer: permissionServer,
      logger: pino({ level: "silent" }),
    });
  }

  async function mountOnTestDaemonServer(instance: PaseoMcpServer): Promise<void> {
    const app = express();
    app.all("/mcp", instance.httpHandler);
    daemonHttp = createServer(app);
    await new Promise<void>((resolve) => daemonHttp.listen(0, "127.0.0.1", resolve));
    const addr = daemonHttp.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    daemonAddress = { host: "127.0.0.1", port: addr.port };
  }

  async function closeTestDaemonServer(): Promise<void> {
    daemonHttp.closeAllConnections();
    await new Promise<void>((resolve) => daemonHttp.close(() => resolve()));
  }

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "paseo-mcp-server-"));
    database = openDatabase();
    config = {};
    tunnels = new TunnelManager();
    daemonAddress = { host: "127.0.0.1", port: 6767 };
    mcpServer = createMcpServer();
    await mountOnTestDaemonServer(mcpServer);
    await mcpServer.start();
  });

  afterEach(async () => {
    await mcpServer.stop();
    await closeTestDaemonServer();
    database.close();
    await rm(home, { recursive: true, force: true });
  });

  function daemonMcpUrl(): string {
    return `http://127.0.0.1:${daemonAddress.port}/mcp`;
  }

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

  test("starts disabled with Bearer tokens required, no URLs, and /mcp returning 404", async () => {
    const status = mcpServer.getStatus();
    expect(status).toEqual({
      enabled: false,
      tunnel: null,
      publicUrl: null,
      mcpUrls: [],
      auth: { bearerTokens: true, defaultPermissions: [] },
    });
    expect((await fetch(daemonMcpUrl(), { method: "POST" })).status).toBe(404);
  });

  test("preserves the saved tunnel provider while stopped and opens an isolated ephemeral loopback listener when enabled", async () => {
    const opened: Array<{ exposureId: string; host: string; port: number }> = [];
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
    expect(started.mcpUrls).toEqual(["https://saved.tunnel.example/mcp", daemonMcpUrl()]);

    // The tunnel targets an internal ephemeral loopback listener, never the main daemon port.
    expect(opened).toHaveLength(1);
    expect(opened[0]?.exposureId).toBe("mcp-server");
    expect(opened[0]?.host).toBe("127.0.0.1");
    expect(opened[0]?.port).not.toBe(daemonAddress.port);

    const ephemeralBase = `http://127.0.0.1:${opened[0]?.port}`;
    const { token } = await mcpServer.createToken({
      label: "Tunnel client",
      permissions: ["daemon.read"],
      expiresAt: null,
      grantor: OWNER,
    });
    expect(await listTools(`${ephemeralBase}/mcp`, token)).toEqual(["tool_daemon_read"]);
    expect((await fetch(`${ephemeralBase}/api/health`)).status).toBe(404);
    expect((await fetch(`${ephemeralBase}/_internal/mcp/agents`, { method: "POST" })).status).toBe(
      404,
    );

    // Turning off MCP Server closes both the tunnel exposure and the ephemeral listener.
    await mcpServer.configure({ enabled: false }, OWNER);
    expect(tunnels.getExposure("mcp-server")).toBeNull();
    await expect(fetch(`${ephemeralBase}/mcp`, { method: "POST" })).rejects.toThrow();
  });

  test("a tunnel attached before its provider loads opens once the provider registers and tears down cleanly", async () => {
    const waiting = await mcpServer.configure({ enabled: true, tunnelProviderId: "fake" }, OWNER);
    expect(waiting.tunnel).toMatchObject({ providerId: "fake", state: "error" });
    expect(waiting.tunnel?.error).toBeTruthy();
    expect(waiting.mcpUrls).toEqual([daemonMcpUrl()]);

    const opened: Array<{ exposureId: string; host: string; port: number }> = [];
    const ready = nextStatus((status) => status.tunnel?.state === "ready");
    tunnels.registerProvider(fakeTunnelProvider("https://abc.tunnel.example", opened));
    const status = await ready;
    expect(opened).toHaveLength(1);
    expect(opened[0]?.host).toBe("127.0.0.1");
    expect(opened[0]?.port).not.toBe(daemonAddress.port);
    expect(status.tunnel).toMatchObject({
      url: "https://abc.tunnel.example",
      stability: "ephemeral",
    });
    expect(status.mcpUrls).toEqual(["https://abc.tunnel.example/mcp", daemonMcpUrl()]);

    const ephemeralUrl = `http://127.0.0.1:${opened[0]?.port}/mcp`;
    const detached = await mcpServer.configure({ tunnelProviderId: null }, OWNER);
    expect(detached.tunnel).toBeNull();
    expect(tunnels.getExposure("mcp-server")).toBeNull();
    expect(detached.mcpUrls).toEqual([daemonMcpUrl()]);
    // The ephemeral listener is closed when no tunnel is active.
    await expect(fetch(ephemeralUrl, { method: "POST" })).rejects.toThrow();
  });

  test("closes the ephemeral tunnel listener when the provider closes the tunnel on its own", async () => {
    let triggerClose!: (error?: string) => void;
    let openedPort = 0;
    tunnels.registerProvider({
      id: "fake",
      pluginId: "fake-plugin",
      label: "Fake",
      status: async () => ({ status: "available" }),
      open(_exposureId, target, callbacks) {
        openedPort = target.port;
        triggerClose = (error?: string) => callbacks.onClosed(error);
        queueMicrotask(() =>
          callbacks.onEvent({
            type: "ready",
            url: "https://drop.tunnel.example",
            stability: "ephemeral",
          }),
        );
        return { close: async () => callbacks.onClosed() };
      },
    });

    const ready = nextStatus((status) => status.tunnel?.state === "ready");
    await mcpServer.configure({ enabled: true, tunnelProviderId: "fake" }, OWNER);
    await ready;
    const ephemeralUrl = `http://127.0.0.1:${openedPort}/mcp`;
    expect((await fetch(ephemeralUrl, { method: "POST" })).status).toBe(401);

    const closed = nextStatus((status) => status.tunnel?.state === "closed");
    triggerClose("tunnel exited");
    await closed;
    await expect
      .poll(async () => {
        try {
          await fetch(ephemeralUrl, { method: "POST" });
          return "open";
        } catch {
          return "closed";
        }
      })
      .toBe("closed");
  });

  test("refuses configuring or keeping a tunnel while Bearer tokens are off", async () => {
    // Turning tokens off while a tunnel is set is refused.
    await mcpServer.configure({ enabled: true, tunnelProviderId: "fake" }, OWNER);
    await expect(
      mcpServer.configure({ auth: { bearerTokens: false } }, OWNER),
    ).rejects.toMatchObject({ code: "invalid_config" });
    expect(mcpServer.getStatus().auth.bearerTokens).toBe(true);

    // Removing the tunnel lets tokens be turned off.
    await mcpServer.configure({ tunnelProviderId: null, auth: { bearerTokens: false } }, OWNER);
    expect(mcpServer.getStatus().auth.bearerTokens).toBe(false);

    // Configuring a tunnel while tokens are off is refused (enabled or disabled).
    await expect(mcpServer.configure({ tunnelProviderId: "fake" }, OWNER)).rejects.toMatchObject({
      code: "invalid_config",
    });
    await mcpServer.configure({ enabled: false }, OWNER);
    await expect(mcpServer.configure({ tunnelProviderId: "fake" }, OWNER)).rejects.toMatchObject({
      code: "invalid_config",
    });

    // Even a hand-edited config with tunnelProviderId + bearerTokens: false never opens a tunnel.
    const opened: Array<{ exposureId: string; host: string; port: number }> = [];
    tunnels.registerProvider(fakeTunnelProvider("https://never.tunnel.example", opened));
    config = { enabled: true, tunnelProviderId: "fake", auth: { bearerTokens: false } };
    await mcpServer.stop();
    mcpServer = createMcpServer();
    await mcpServer.start();
    expect(opened).toEqual([]);
    expect(mcpServer.getStatus().tunnel).toMatchObject({
      providerId: "fake",
      state: "error",
    });
  });

  test("auth settings apply to the next request on the daemon /mcp route", async () => {
    await mcpServer.configure(
      { enabled: true, auth: { defaultPermissions: ["daemon.read"] } },
      OWNER,
    );
    const url = daemonMcpUrl();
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
    expect(open.auth).toEqual({ bearerTokens: false, defaultPermissions: ["daemon.read"] });
    expect(await listTools(url)).toEqual(["tool_daemon_read"]);

    await mcpServer.configure({ auth: { bearerTokens: true } }, OWNER);
    await expect(listTools(url)).rejects.toThrow();
    expect(await listTools(url, token)).toEqual(["tool_daemon_read", "tool_workspace_read"]);
  });

  test("closing a tunnel finishes before looser auth settings take effect", async () => {
    let closeStarted!: () => void;
    const closing = new Promise<void>((resolve) => {
      closeStarted = resolve;
    });
    let releaseClose!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const opened: Array<{ exposureId: string; host: string; port: number }> = [];
    tunnels.registerProvider({
      ...fakeTunnelProvider("https://slow.tunnel.example", opened),
      open(exposureId, target, callbacks) {
        opened.push({ exposureId, host: target.host, port: target.port });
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
    await mcpServer.configure({ enabled: true, tunnelProviderId: "fake" }, OWNER);
    const ephemeralUrl = `http://127.0.0.1:${opened[0]?.port}/mcp`;

    // One change both detaches the tunnel and turns tokens off.
    const loosening = mcpServer.configure(
      {
        tunnelProviderId: null,
        auth: { bearerTokens: false, defaultPermissions: ["daemon.read"] },
      },
      OWNER,
    );
    await closing;
    // While the tunnel is still closing, neither the tunnel listener nor /mcp allows unauthenticated calls.
    await expect(listTools(ephemeralUrl)).rejects.toThrow();
    await expect(listTools(daemonMcpUrl())).rejects.toThrow();

    releaseClose();
    await loosening;
    await expect(fetch(ephemeralUrl, { method: "POST" })).rejects.toThrow();
    expect(await listTools(daemonMcpUrl())).toEqual(["tool_daemon_read"]);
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

    // A tunnel operator can stop or narrow an open MCP Server whose defaults exceed their
    // permissions, but cannot start it or add a new public URL.
    await mcpServer.configure({ enabled: false, auth: { bearerTokens: false } }, OWNER);
    const tunnelOperator = new Set<DaemonPermission>(["tunnel.manage"]);
    await expect(mcpServer.configure({ enabled: true }, tunnelOperator)).rejects.toMatchObject({
      code: "permission_denied",
    });

    await mcpServer.configure({ enabled: true, publicUrl: "https://old.example.com" }, OWNER);
    await expect(
      mcpServer.configure({ publicUrl: "https://new.example.com" }, tunnelOperator),
    ).rejects.toMatchObject({ code: "permission_denied" });
    const narrowed = await mcpServer.configure({ publicUrl: null }, tunnelOperator);
    expect(narrowed.publicUrl).toBeNull();
    const stopped = await mcpServer.configure({ enabled: false }, tunnelOperator);
    expect(stopped.enabled).toBe(false);
    expect(mcpServer.getAccess().credentials).toEqual([]);
  });

  test("orders mcpUrls as public URL, tunnel, LAN addresses when wildcard, and local daemon URL", async () => {
    const opened: Array<{ exposureId: string; host: string; port: number }> = [];
    tunnels.registerProvider(fakeTunnelProvider("https://abc.tunnel.example", opened));
    daemonAddress = { host: "0.0.0.0", port: 6767 };

    const ready = nextStatus((status) => status.tunnel?.state === "ready");
    await mcpServer.configure(
      { enabled: true, tunnelProviderId: "fake", publicUrl: "https://mcp.example.com" },
      OWNER,
    );
    const status = await ready;
    expect(status.mcpUrls[0]).toBe("https://mcp.example.com/mcp");
    expect(status.mcpUrls[1]).toBe("https://abc.tunnel.example/mcp");
    expect(status.mcpUrls.at(-1)).toBe("http://127.0.0.1:6767/mcp");
  });

  test("tokens survive a daemon restart", async () => {
    const { credential, token } = await mcpServer.createToken({
      label: "Script",
      permissions: ["daemon.read"],
      expiresAt: null,
      grantor: OWNER,
    });
    await mcpServer.stop();
    await closeTestDaemonServer();
    database.close();

    database = openDatabase();
    mcpServer = createMcpServer();
    await mountOnTestDaemonServer(mcpServer);
    await mcpServer.start();
    await mcpServer.configure({ enabled: true }, OWNER);
    expect(mcpServer.getAccess().credentials).toEqual([credential]);
    expect(await listTools(daemonMcpUrl(), token)).toEqual(["tool_daemon_read"]);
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
    expect(status.mcpUrls).toEqual([daemonMcpUrl()]);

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
