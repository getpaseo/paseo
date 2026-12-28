import { createHash, randomBytes } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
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
    app.use(instance.routes);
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
      auth: { bearerTokens: true, oauth: false, defaultPermissions: [] },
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

  test("reports connecting, then the provider's error, when a tunnel fails to open", async () => {
    let failOpen!: () => void;
    tunnels.registerProvider({
      id: "fake",
      pluginId: "fake-plugin",
      label: "Fake",
      status: async () => ({ status: "available" }),
      open(_exposureId, _target, callbacks) {
        failOpen = () => callbacks.onClosed("cloudflared is not installed or not on PATH.");
        return { close: async () => callbacks.onClosed() };
      },
    });

    const connecting = await mcpServer.configure(
      { enabled: true, tunnelProviderId: "fake" },
      OWNER,
    );
    expect(connecting.tunnel).toMatchObject({ providerId: "fake", state: "connecting" });

    const failed = nextStatus((status) => status.tunnel?.state === "error");
    failOpen();
    const status = await failed;
    expect(status.tunnel).toEqual({
      providerId: "fake",
      state: "error",
      url: null,
      stability: null,
      detail: null,
      error: "cloudflared is not installed or not on PATH.",
    });
    expect(status.mcpUrls).toEqual([daemonMcpUrl()]);
  });

  test("reports an error and closes the ephemeral listener when the provider ends the tunnel on its own", async () => {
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

    const failed = nextStatus((status) => status.tunnel?.state === "error");
    triggerClose("tunnel exited");
    const status = await failed;
    expect(status.tunnel).toMatchObject({ state: "error", error: "tunnel exited" });
    // The dead tunnel URL is no longer offered.
    expect(status.mcpUrls).toEqual([daemonMcpUrl()]);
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

  test("configuring the same provider again reopens a live tunnel that reports an error", async () => {
    const opened: number[] = [];
    let reportError!: () => void;
    tunnels.registerProvider({
      id: "fake",
      pluginId: "fake-plugin",
      label: "Fake",
      status: async () => ({ status: "available" }),
      open(_exposureId, target, callbacks) {
        opened.push(target.port);
        reportError = () =>
          callbacks.onEvent({ type: "error", message: "edge unreachable", recoverable: true });
        queueMicrotask(() =>
          callbacks.onEvent({
            type: "ready",
            url: `https://retry-${opened.length}.tunnel.example`,
            stability: "ephemeral",
          }),
        );
        return { close: async () => callbacks.onClosed() };
      },
    });

    const ready = nextStatus((status) => status.tunnel?.state === "ready");
    await mcpServer.configure({ enabled: true, tunnelProviderId: "fake" }, OWNER);
    await ready;

    const failed = nextStatus((status) => status.tunnel?.state === "error");
    reportError();
    expect((await failed).tunnel).toMatchObject({ state: "error", error: "edge unreachable" });

    const reopened = nextStatus(
      (status) =>
        status.tunnel?.state === "ready" && status.tunnel.url === "https://retry-2.tunnel.example",
    );
    await mcpServer.configure({ tunnelProviderId: "fake" }, OWNER);
    await reopened;
    expect(opened).toHaveLength(2);
  });

  test("refuses configuring or keeping a tunnel while tokens and sign-in are both off", async () => {
    // Turning the last auth method off while a tunnel is set is refused.
    await mcpServer.configure({ enabled: true, tunnelProviderId: "fake" }, OWNER);
    await expect(
      mcpServer.configure({ auth: { bearerTokens: false } }, OWNER),
    ).rejects.toMatchObject({ code: "invalid_config" });
    expect(mcpServer.getStatus().auth.bearerTokens).toBe(true);

    // Sign-in alone keeps a tunnel authenticated.
    await mcpServer.configure({ auth: { oauth: true } }, OWNER);
    await mcpServer.configure({ auth: { bearerTokens: false } }, OWNER);
    expect(mcpServer.getStatus().auth).toMatchObject({ bearerTokens: false, oauth: true });
    await expect(mcpServer.configure({ auth: { oauth: false } }, OWNER)).rejects.toMatchObject({
      code: "invalid_config",
    });
    await mcpServer.configure({ auth: { bearerTokens: true, oauth: false } }, OWNER);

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
    expect(open.auth).toEqual({
      bearerTokens: false,
      oauth: false,
      defaultPermissions: ["daemon.read"],
    });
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

  async function request(
    port: number,
    pathname: string,
    headers: Record<string, string>,
  ): Promise<{ status: number; body: string }> {
    return await new Promise((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: pathname, headers }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.once("error", reject);
      req.end();
    });
  }

  async function issuer(port: number, headers: Record<string, string>) {
    const response = await request(port, "/.well-known/oauth-authorization-server", headers);
    if (response.status !== 200) return response.status;
    return (JSON.parse(response.body) as { issuer: string }).issuer;
  }

  const REDIRECT = "https://claude.example/callback";

  /** Registers an app on the daemon port and opens its sign-in. Returns the waiting page path. */
  async function startSignIn(): Promise<{ clientId: string; pending: string; verifier: string }> {
    const base = `http://127.0.0.1:${daemonAddress.port}`;
    const registered = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT] }),
    });
    expect(registered.status).toBe(201);
    const { client_id: clientId } = (await registered.json()) as { client_id: string };
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    const authorize = await fetch(`${base}/oauth/authorize?${query}`, { redirect: "manual" });
    expect(authorize.status).toBe(303);
    return { clientId, pending: authorize.headers.get("location")!, verifier };
  }

  async function finishSignIn(input: {
    clientId: string;
    pending: string;
    verifier: string;
  }): Promise<string> {
    const base = `http://127.0.0.1:${daemonAddress.port}`;
    const back = await fetch(`${base}${input.pending}`, { redirect: "manual" });
    expect(back.status).toBe(303);
    const code = new URL(back.headers.get("location")!).searchParams.get("code")!;
    const token = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        client_id: input.clientId,
        code_verifier: input.verifier,
      }).toString(),
    });
    expect(token.status).toBe(200);
    return ((await token.json()) as { access_token: string }).access_token;
  }

  test("sign-in answers on the daemon port as the owner's addresses, and over a tunnel as the tunnel", async () => {
    const opened: Array<{ exposureId: string; host: string; port: number }> = [];
    tunnels.registerProvider(fakeTunnelProvider("https://abc.tunnel.example", opened));
    config = { publicUrl: "https://mcp.example.com/" };
    const ready = nextStatus((status) => status.tunnel?.state === "ready");
    await mcpServer.configure(
      {
        enabled: true,
        tunnelProviderId: "fake",
        auth: { bearerTokens: false, oauth: true, defaultPermissions: ["daemon.read"] },
      },
      OWNER,
    );
    const status = await ready;
    expect(status.mcpUrls).toEqual([
      "https://mcp.example.com/mcp",
      "https://abc.tunnel.example/mcp",
      daemonMcpUrl(),
    ]);
    const daemonPort = daemonAddress.port;
    const tunnelPort = opened[0]!.port;

    // The tunnel forwards with Host set to the address it forwards to.
    expect(await issuer(tunnelPort, { host: `127.0.0.1:${tunnelPort}` })).toBe(
      "https://abc.tunnel.example",
    );
    expect(await issuer(daemonPort, { host: `127.0.0.1:${daemonPort}` })).toBe(
      `http://127.0.0.1:${daemonPort}`,
    );
    expect(await issuer(daemonPort, { host: `localhost:${daemonPort}` })).toBe(
      `http://localhost:${daemonPort}`,
    );
    // A reverse proxy names the public URL in X-Forwarded-Host.
    expect(
      await issuer(daemonPort, {
        host: `127.0.0.1:${daemonPort}`,
        "x-forwarded-host": "mcp.example.com",
      }),
    ).toBe("https://mcp.example.com");
    // A caller cannot make the daemon port claim the tunnel or another host.
    expect(
      await issuer(daemonPort, {
        host: `127.0.0.1:${daemonPort}`,
        "x-forwarded-host": "abc.tunnel.example",
      }),
    ).toBe(`http://127.0.0.1:${daemonPort}`);
    expect(await issuer(daemonPort, { host: "evil.example" })).toBe(421);

    // Without a credential, neither address falls back to the default permissions.
    for (const port of [daemonPort, tunnelPort]) {
      await expect(listTools(`http://127.0.0.1:${port}/mcp`)).rejects.toThrow();
    }
    const unauthorized = await fetch(`http://127.0.0.1:${tunnelPort}/mcp`, { method: "POST" });
    expect(unauthorized.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://abc.tunnel.example/.well-known/oauth-protected-resource"',
    );
    // The tunnel listener still serves nothing but the MCP Server.
    expect((await request(tunnelPort, "/api/health", {})).status).toBe(404);
    expect((await request(tunnelPort, "/_internal/mcp/agents", {})).status).toBe(404);
  });

  test("the owner approves a waiting sign-in with access their session holds", async () => {
    await mcpServer.configure({ enabled: true, auth: { oauth: true } }, OWNER);
    const accessChanges: number[] = [];
    const stopAccess = mcpServer.subscribeAccess((access) => {
      accessChanges.push(access.approvals?.length ?? 0);
    });
    const signIn = await startSignIn();
    const [approval] = mcpServer.getAccess().approvals ?? [];
    expect(approval).toMatchObject({ clientName: "Claude", redirectHost: "claude.example" });
    expect(approval?.verificationCode).toMatch(/^\d{3}-\d{3}$/u);
    expect(accessChanges).toEqual([1]);

    const accessManager = new Set<DaemonPermission>(["daemon.read", "access.manage"]);
    expect(() =>
      mcpServer.decideApproval(
        approval!.id,
        { kind: "approve", permissions: ["daemon.read", "workspace.write"] },
        accessManager,
      ),
    ).toThrow(expect.objectContaining({ code: "permission_denied" }));

    mcpServer.decideApproval(
      approval!.id,
      { kind: "approve", permissions: ["daemon.read"] },
      accessManager,
    );
    expect(() => mcpServer.decideApproval(approval!.id, { kind: "deny" }, accessManager)).toThrow(
      expect.objectContaining({ code: "approval_not_found" }),
    );

    const token = await finishSignIn(signIn);
    expect(await listTools(daemonMcpUrl(), token)).toEqual(["tool_daemon_read"]);
    expect(mcpServer.getAccess().credentials).toEqual([
      expect.objectContaining({
        label: "Claude",
        authKind: "oauth",
        redirectHost: "claude.example",
        permissions: ["daemon.read"],
      }),
    ]);
    stopAccess();

    // Turning sign-in off refuses the app's token and its routes, and the token comes back with it.
    await mcpServer.configure({ auth: { oauth: false } }, OWNER);
    await expect(listTools(daemonMcpUrl(), token)).rejects.toThrow();
    expect(
      (await request(daemonAddress.port, "/.well-known/oauth-authorization-server", {})).status,
    ).toBe(404);
    await mcpServer.configure({ auth: { oauth: true } }, OWNER);
    expect(await listTools(daemonMcpUrl(), token)).toEqual(["tool_daemon_read"]);
  });

  test("turning sign-in off forgets sign-ins waiting for the owner", async () => {
    await mcpServer.configure({ enabled: true, auth: { oauth: true } }, OWNER);
    await startSignIn();
    expect(mcpServer.getAccess().approvals).toHaveLength(1);
    await mcpServer.configure({ auth: { oauth: false } }, OWNER);
    expect(mcpServer.getAccess().approvals).toEqual([]);
  });

  test("approval codes need sign-in on and only grant what the owner holds", async () => {
    const accessManager = new Set<DaemonPermission>(["daemon.read", "access.manage"]);
    expect(() => mcpServer.createApprovalCode(["daemon.read"], OWNER)).toThrow(
      expect.objectContaining({ code: "unavailable" }),
    );
    await mcpServer.configure({ enabled: true, auth: { oauth: true } }, OWNER);
    expect(() => mcpServer.createApprovalCode(["workspace.write"], accessManager)).toThrow(
      expect.objectContaining({ code: "permission_denied" }),
    );
    const code = mcpServer.createApprovalCode(["daemon.read"], accessManager);
    expect(code.code).toMatch(/^[0-9A-Z]{5}-[0-9A-Z]{5}$/u);
    expect(Date.parse(code.expiresAt)).toBeGreaterThan(Date.now());
  });

  test("an app registered before a restart signs in after it, and its token keeps working", async () => {
    await mcpServer.configure({ enabled: true, auth: { bearerTokens: false, oauth: true } }, OWNER);
    const first = await startSignIn();
    const approve = () => {
      const [approval] = mcpServer.getAccess().approvals ?? [];
      mcpServer.decideApproval(
        approval!.id,
        { kind: "approve", permissions: ["daemon.read"] },
        OWNER,
      );
    };
    approve();
    const token = await finishSignIn(first);

    await mcpServer.stop();
    await closeTestDaemonServer();
    database.close();
    database = openDatabase();
    mcpServer = createMcpServer();
    await mountOnTestDaemonServer(mcpServer);
    await mcpServer.start();

    expect(await listTools(daemonMcpUrl(), token)).toEqual(["tool_daemon_read"]);
    // The signing key lives in paseo.db, so the client ID registered before the restart is valid.
    const base = `http://127.0.0.1:${daemonAddress.port}`;
    const query = new URLSearchParams({
      response_type: "code",
      client_id: first.clientId,
      redirect_uri: REDIRECT,
      code_challenge: createHash("sha256").update(first.verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    const again = await fetch(`${base}/oauth/authorize?${query}`, { redirect: "manual" });
    expect(again.status).toBe(303);
    approve();
    await finishSignIn({ ...first, pending: again.headers.get("location")! });
  });

  test("a damaged signing key keeps sign-in closed and is never replaced", async () => {
    database.write((sql) =>
      sql.run(
        "INSERT INTO mcp_server_oauth_keys (id, signing_key, created_at) VALUES (1, ?, ?)",
        "damaged",
        "2026-01-01T00:00:00.000Z",
      ),
    );
    await mcpServer.configure({ enabled: true, auth: { oauth: true } }, OWNER);
    const metadata = await request(
      daemonAddress.port,
      "/.well-known/oauth-authorization-server",
      {},
    );
    expect(metadata.status).toBe(503);
    expect(() => mcpServer.createApprovalCode(["daemon.read"], OWNER)).toThrow(
      expect.objectContaining({ code: "unavailable" }),
    );
    // Tokens still work.
    const { token } = await mcpServer.createToken({
      label: "Script",
      permissions: ["daemon.read"],
      expiresAt: null,
      grantor: OWNER,
    });
    expect(await listTools(daemonMcpUrl(), token)).toEqual(["tool_daemon_read"]);
    expect(
      database.read((sql) => sql.all("SELECT signing_key FROM mcp_server_oauth_keys")),
    ).toEqual([{ signing_key: "damaged" }]);
  });

  test("turning sign-in off with tokens off hands out the defaults, so it needs the defaults' permissions", async () => {
    await mcpServer.configure(
      {
        enabled: true,
        auth: { bearerTokens: false, oauth: true, defaultPermissions: ["workspace.write"] },
      },
      OWNER,
    );
    const accessManager = new Set<DaemonPermission>(["daemon.read", "access.manage"]);
    await expect(
      mcpServer.configure({ auth: { oauth: false } }, accessManager),
    ).rejects.toMatchObject({ code: "permission_denied" });
    expect(mcpServer.getStatus().auth.oauth).toBe(true);
  });
});
