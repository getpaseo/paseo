import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import pino from "pino";
import { z } from "zod";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { DaemonPermission, ExternalMcpStatus } from "@getpaseo/protocol/messages";
import type { ExternalMcpConfig } from "../persisted-config.js";
import { TunnelManager, type RegisteredTunnelProvider } from "../tunnels/manager.js";
import { ExternalMcp, ExternalMcpError } from "./index.js";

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

describe("ExternalMcp", () => {
  let home: string;
  let config: ExternalMcpConfig;
  let toolsEnabled: boolean;
  let toolListeners: Set<() => void>;
  let tunnels: TunnelManager;
  let externalMcp: ExternalMcp;

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "paseo-external-mcp-"));
    config = {};
    toolsEnabled = true;
    toolListeners = new Set();
    tunnels = new TunnelManager();
    externalMcp = createExternalMcp();
    await externalMcp.start();
  });

  function createExternalMcp(): ExternalMcp {
    return new ExternalMcp({
      paseoHome: home,
      config: {
        read: () => config,
        update: async (change) => {
          config = change(config);
        },
      },
      tunnels,
      tools: {
        enabled: () => toolsEnabled,
        subscribe: (listener) => {
          toolListeners.add(listener);
          return () => toolListeners.delete(listener);
        },
      },
      createMcpServer: permissionServer,
      logger: pino({ level: "silent" }),
      defaultPort: 0,
    });
  }

  afterEach(async () => {
    await externalMcp.stop();
    await rm(home, { recursive: true, force: true });
  });

  async function listTools(url: string, token: string): Promise<string[]> {
    const client = new McpClient({ name: "test", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    try {
      return (await client.listTools()).tools.map((tool) => tool.name);
    } finally {
      await client.close();
    }
  }

  async function metadata(
    port: number,
    headers: Record<string, string>,
  ): Promise<{ status: number; issuer?: string }> {
    const { request } = await import("node:http");
    return await new Promise((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port,
          path: "/.well-known/oauth-authorization-server",
          headers,
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (body += chunk));
          res.on("end", () => {
            const parsed = JSON.parse(body) as { issuer?: string };
            resolve({ status: res.statusCode ?? 0, issuer: parsed.issuer });
          });
        },
      );
      req.once("error", reject);
      req.end();
    });
  }

  function nextStatus(predicate: (status: ExternalMcpStatus) => boolean) {
    return new Promise<ExternalMcpStatus>((resolve) => {
      const stop = externalMcp.subscribeStatus((status) => {
        if (!predicate(status)) return;
        stop();
        resolve(status);
      });
    });
  }

  test("a tunnel attached before its provider loads opens once the provider registers", async () => {
    const waiting = await externalMcp.configure({ enabled: true, tunnelProviderId: "fake" });
    expect(waiting.tunnel).toMatchObject({ providerId: "fake", state: "error" });
    const localUrl = waiting.listener.url!;
    expect(waiting.mcpUrls).toEqual([localUrl]);

    const opened: string[] = [];
    const ready = nextStatus((status) => status.tunnel?.state === "ready");
    tunnels.registerProvider(fakeTunnelProvider("https://abc.tunnel.example", opened));
    const status = await ready;
    expect(opened).toEqual([expect.stringMatching(/^external-mcp 127\.0\.0\.1:\d+$/u)]);
    expect(status.tunnel).toMatchObject({
      url: "https://abc.tunnel.example",
      stability: "ephemeral",
    });
    expect(status.mcpUrls).toEqual(["https://abc.tunnel.example/mcp", localUrl]);

    const detached = await externalMcp.configure({ tunnelProviderId: null });
    expect(detached.tunnel).toBeNull();
    expect(tunnels.getExposure("external-mcp")).toBeNull();
    expect(detached.listener.state).toBe("listening");
  });

  test("a tunnel that rewrites Host still answers as the tunnel, and the listener does not", async () => {
    const opened: string[] = [];
    tunnels.registerProvider(fakeTunnelProvider("https://abc.tunnel.example", opened));
    const ready = nextStatus((status) => status.tunnel?.state === "ready");
    const { listener } = await externalMcp.configure({ enabled: true, tunnelProviderId: "fake" });
    await ready;
    const ingressPort = Number(opened[0]!.split(":").at(-1));
    expect(ingressPort).not.toBe(listener.port);

    // The tunnel forwards with Host set to the address it forwards to.
    const viaTunnel = await metadata(ingressPort, { host: `127.0.0.1:${ingressPort}` });
    expect(viaTunnel).toMatchObject({ status: 200, issuer: "https://abc.tunnel.example" });

    // The listener answers only as its own addresses. A caller cannot name the tunnel or another
    // host through Host or X-Forwarded-Host.
    const local = await metadata(listener.port, {
      host: `127.0.0.1:${listener.port}`,
      "x-forwarded-host": "abc.tunnel.example",
    });
    expect(local).toMatchObject({ status: 200, issuer: `http://127.0.0.1:${listener.port}` });
    const spoofed = await metadata(listener.port, {
      host: "evil.example",
      "x-forwarded-host": "evil.example",
    });
    expect(spoofed.status).toBe(421);
  });

  test("an app gets no tools while the daemon's tool switch is off", async () => {
    const { listener: running } = await externalMcp.configure({ enabled: true });
    const all = new Set<DaemonPermission>(["daemon.read", "workspace.read"]);
    const { token } = await externalMcp.createToken({
      label: "App",
      permissions: ["daemon.read", "workspace.read"],
      expiresAt: null,
      grantor: all,
    });
    expect(await listTools(running.url!, token)).toEqual([
      "tool_daemon_read",
      "tool_workspace_read",
    ]);
    toolsEnabled = false;
    const toolsOff = nextStatus((status) => !status.toolsEnabled);
    for (const notify of toolListeners) notify();
    await toolsOff;
    expect(await listTools(running.url!, token)).toEqual([]);
  });

  test("an owner cannot grant permissions their own session does not hold", async () => {
    const grantor = new Set<DaemonPermission>(["daemon.read", "access.manage"]);
    await expect(
      externalMcp.createToken({
        label: "App",
        permissions: ["daemon.read", "workspace.write"],
        expiresAt: null,
        grantor,
      }),
    ).rejects.toMatchObject({ code: "permission_denied" });
    expect(() => externalMcp.createApprovalCode(["workspace.manage"], grantor)).toThrow(
      ExternalMcpError,
    );
    expect(() =>
      externalMcp.decideApproval(
        "missing",
        { kind: "approve", permissions: ["workspace.write"] },
        grantor,
      ),
    ).toThrow("You cannot grant permissions you do not hold: workspace.write.");
    expect(externalMcp.getAccess().credentials).toEqual([]);
  });

  test("a credentials file it cannot read stops the listener and stays as it was", async () => {
    await externalMcp.stop();
    const file = path.join(home, "external-mcp", "credentials.json");
    // A permission from a newer daemon, as after a downgrade.
    const unreadable = JSON.stringify({
      version: 1,
      credentials: [
        {
          id: "0123456789abcdef",
          label: "Claude",
          authKind: "oauth",
          secretHash: "0".repeat(64),
          permissions: ["daemon.read", "future.permission"],
          createdAt: "2026-01-01T00:00:00.000Z",
          lastUsedAt: null,
          expiresAt: null,
          redirectHost: "claude.ai",
        },
      ],
    });
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, unreadable);
    externalMcp = createExternalMcp();
    await externalMcp.start();

    const status = await externalMcp.configure({ enabled: true });
    expect(status.listener.state).toBe("error");
    expect(status.listener.error).toContain("Could not load External MCP credentials");
    await expect(
      externalMcp.createToken({
        label: "Bot",
        permissions: ["daemon.read"],
        expiresAt: null,
        grantor: new Set(["daemon.read"]),
      }),
    ).rejects.toThrow(ExternalMcpError);
    expect(await readFile(file, "utf8")).toBe(unreadable);
  });

  test("a public URL written with a trailing slash still gives the /mcp address", async () => {
    config = { publicUrl: "https://mcp.example.com/" };
    const status = await externalMcp.configure({ enabled: true });
    expect(status.mcpUrls[0]).toBe("https://mcp.example.com/mcp");
  });

  test("a signing key it cannot read stops the listener and stays as it was", async () => {
    await externalMcp.stop();
    const file = path.join(home, "external-mcp", "oauth-signing-key");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "truncated\n");
    externalMcp = createExternalMcp();
    await externalMcp.start();

    const status = await externalMcp.configure({ enabled: true });
    expect(status.listener.state).toBe("error");
    expect(await readFile(file, "utf8")).toBe("truncated\n");
  });

  test("a saved plain http public URL off this computer is not advertised", async () => {
    config = { publicUrl: "http://mcp.example.com" };
    const status = await externalMcp.configure({ enabled: true });
    expect(status.publicUrl).toBeNull();
    expect(status.mcpUrls).toEqual([status.listener.url]);

    config = { ...config, publicUrl: "http://localhost:8080" };
    expect((await externalMcp.configure({})).mcpUrls[0]).toBe("http://localhost:8080/mcp");
  });

  test("a public URL uses https unless it points at this computer", async () => {
    for (const publicUrl of ["http://mcp.example.com", "http://192.168.1.20:8080"]) {
      await expect(externalMcp.configure({ publicUrl })).rejects.toMatchObject({
        code: "invalid_config",
      });
    }
    for (const publicUrl of [
      "https://mcp.example.com",
      "http://localhost:8080",
      "http://127.0.0.1:9000",
      "http://[::1]:7000",
    ]) {
      await externalMcp.configure({ publicUrl });
      expect(config.publicUrl).toBe(publicUrl);
    }
  });

  test("rejects a public URL with a path", async () => {
    await expect(
      externalMcp.configure({ publicUrl: "https://mcp.example.com/paseo" }),
    ).rejects.toMatchObject({ code: "invalid_config" });
    await externalMcp.configure({ publicUrl: "https://MCP.example.com/" });
    expect(config.publicUrl).toBe("https://mcp.example.com");
  });
});
