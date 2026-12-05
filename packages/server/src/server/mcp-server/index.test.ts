import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import pino from "pino";
import { z } from "zod";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { DaemonPermission, McpServerStatus } from "@getpaseo/protocol/messages";
import type { DaemonMcpServerConfig } from "../persisted-config.js";
import { TunnelManager, type RegisteredTunnelProvider } from "../tunnels/manager.js";
import { McpServerError, PaseoMcpServer } from "./index.js";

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
  let config: DaemonMcpServerConfig;
  let tunnels: TunnelManager;
  let mcpServer: PaseoMcpServer;

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "paseo-mcp-server-"));
    config = {};
    tunnels = new TunnelManager();
    mcpServer = new PaseoMcpServer({
      paseoHome: home,
      config: {
        read: () => config,
        write: async (next) => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          config = next;
        },
      },
      tunnels,
      createMcpServer: permissionServer,
      logger: pino({ level: "silent" }),
      defaultPort: 0,
    });
    await mcpServer.start();
  });

  afterEach(async () => {
    await mcpServer.stop();
    await rm(home, { recursive: true, force: true });
  });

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

  test("preserves the saved tunnel provider while stopped and opens it when enabled", async () => {
    const opened: string[] = [];
    tunnels.registerProvider(fakeTunnelProvider("https://saved.tunnel.example", opened));

    const stopped = await mcpServer.configure({ enabled: false, tunnelProviderId: "fake" });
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
    await mcpServer.configure({ enabled: true });
    const started = await ready;
    expect(started.tunnel).toMatchObject({
      providerId: "fake",
      state: "ready",
      url: "https://saved.tunnel.example",
    });
    expect(started.mcpUrls).toContain("https://saved.tunnel.example/mcp");
  });

  test("a tunnel attached before its provider loads opens once the provider registers", async () => {
    const waiting = await mcpServer.configure({ enabled: true, tunnelProviderId: "fake" });
    expect(waiting.tunnel).toMatchObject({ providerId: "fake", state: "error" });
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

    const detached = await mcpServer.configure({ tunnelProviderId: null });
    expect(detached.tunnel).toBeNull();
    expect(tunnels.getExposure("mcp-server")).toBeNull();
    expect(detached.listener.state).toBe("listening");
  });

  test("orthogonal auth settings update live without restarting the listener", async () => {
    const started = await mcpServer.configure({ enabled: true });
    expect(started.auth).toEqual({
      oauth: true,
      bearerTokens: true,
      defaultPermissions: [],
    });
    const url = started.listener.url!;
    const grantor = new Set<DaemonPermission>([
      "daemon.read",
      "workspace.read",
      "tunnel.manage",
      "access.manage",
    ]);
    const { token } = await mcpServer.createToken({
      label: "App",
      permissions: ["daemon.read", "workspace.read"],
      expiresAt: null,
      grantor,
    });
    expect(await listTools(url, token)).toEqual(["tool_daemon_read", "tool_workspace_read"]);

    // Turn off bearerTokens -> static token is rejected.
    await mcpServer.configure({ auth: { bearerTokens: false } }, grantor);
    await expect(listTools(url, token)).rejects.toThrow();

    // Turn off oauth too -> unauthenticated mode admits with defaultPermissions.
    const unauth = await mcpServer.configure(
      { auth: { oauth: false, defaultPermissions: ["daemon.read"] } },
      grantor,
    );
    expect(unauth.listener.port).toBe(started.listener.port);
    expect(unauth.auth).toEqual({
      oauth: false,
      bearerTokens: false,
      defaultPermissions: ["daemon.read"],
    });
    expect(await listTools(url)).toEqual(["tool_daemon_read"]);
  });

  test("an owner cannot grant permissions or change auth settings their session does not hold", async () => {
    const grantor = new Set<DaemonPermission>(["daemon.read", "access.manage"]);
    await expect(
      mcpServer.createToken({
        label: "App",
        permissions: ["daemon.read", "workspace.write"],
        expiresAt: null,
        grantor,
      }),
    ).rejects.toMatchObject({ code: "permission_denied" });
    expect(() => mcpServer.createApprovalCode(["workspace.manage"], grantor)).toThrow(
      McpServerError,
    );
    expect(() =>
      mcpServer.decideApproval(
        "missing",
        { kind: "approve", permissions: ["workspace.write"] },
        grantor,
      ),
    ).toThrow("You cannot grant permissions you do not hold: workspace.write.");
    await expect(
      mcpServer.configure(
        { auth: { oauth: false, bearerTokens: false, defaultPermissions: ["workspace.write"] } },
        grantor,
      ),
    ).rejects.toMatchObject({ code: "permission_denied" });
    await expect(mcpServer.configure({ enabled: true }, grantor)).rejects.toMatchObject({
      code: "permission_denied",
    });
    await expect(
      mcpServer.configure({ auth: { oauth: false } }, new Set<DaemonPermission>(["tunnel.manage"])),
    ).rejects.toMatchObject({ code: "permission_denied" });

    // Saved defaultPermissions that exceed grantor cannot be activated by disabling auth without
    // overriding defaultPermissions.
    await mcpServer.configure({
      auth: { oauth: true, bearerTokens: true, defaultPermissions: ["workspace.write"] },
    });
    await expect(
      mcpServer.configure({ auth: { oauth: false, bearerTokens: false } }, grantor),
    ).rejects.toMatchObject({ code: "permission_denied" });

    // A tunnel.manage operator can stop or narrow exposure on an unauthenticated listener when
    // defaults exceed their permissions, but cannot start or widen exposure.
    await mcpServer.configure({
      enabled: false,
      auth: { oauth: false, bearerTokens: false, defaultPermissions: ["workspace.write"] },
    });
    const tunnelOperator = new Set<DaemonPermission>(["tunnel.manage"]);
    await expect(mcpServer.configure({ enabled: true }, tunnelOperator)).rejects.toMatchObject({
      code: "permission_denied",
    });

    await mcpServer.configure({
      enabled: true,
      listenHost: "0.0.0.0",
      publicUrl: "https://old.example.com",
    });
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

  test("serializes overlapping configure calls so network and auth patches do not overwrite each other", async () => {
    const [first, second] = await Promise.all([
      mcpServer.configure({ enabled: true }),
      mcpServer.configure({ auth: { oauth: false } }),
    ]);
    expect(first.enabled).toBe(true);
    expect(second.enabled).toBe(true);
    expect(second.auth.oauth).toBe(false);
    expect(config).toMatchObject({ enabled: true, auth: { oauth: false } });
  });

  test("rejects a public URL with a path", async () => {
    await expect(
      mcpServer.configure({ publicUrl: "https://mcp.example.com/paseo" }),
    ).rejects.toMatchObject({ code: "invalid_config" });
    await mcpServer.configure({ publicUrl: "https://MCP.example.com/" });
    expect(config.publicUrl).toBe("https://mcp.example.com");
  });
});
