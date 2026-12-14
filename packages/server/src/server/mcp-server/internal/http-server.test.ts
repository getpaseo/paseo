import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import type { DaemonPermission, McpServerAuthSettings } from "@getpaseo/protocol/messages";
import { openDaemonDatabase, type DaemonDatabase } from "../../database/index.js";
import { CredentialStore, mcpServerSchema } from "./credential-store.js";
import { createMcpServerHttpHandler, createMcpServerTunnelListener } from "./http-server.js";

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

describe("MCP Server HTTP handler and tunnel listener", () => {
  let home: string;
  let enabled: boolean;
  let auth: McpServerAuthSettings;
  let database: DaemonDatabase;
  let credentials: CredentialStore;
  let server: Server;
  let port: number;
  let base: string;

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "paseo-mcp-http-"));
    enabled = true;
    auth = { bearerTokens: true, defaultPermissions: [] };
    const logger = pino({ level: "silent" });
    database = openDaemonDatabase({
      path: path.join(home, "paseo.db"),
      modules: [mcpServerSchema],
      logger,
    });
    credentials = new CredentialStore({ database, now: () => new Date(), logger });
    const handler = createMcpServerHttpHandler({
      isEnabled: () => enabled,
      credentials,
      auth: () => auth,
      createMcpServer: async (permissions) => permissionServer(permissions),
      logger,
    });
    const app = createMcpServerTunnelListener(handler);
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    port = addr.port;
    base = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    database.close();
    await rm(home, { recursive: true, force: true });
  });

  async function listTools(headers: Record<string, string> = {}): Promise<string[]> {
    const client = new McpClient({ name: "test", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers },
      }),
    );
    try {
      return (await client.listTools()).tools.map((tool) => tool.name);
    } finally {
      await client.close();
    }
  }

  async function rawPost(
    pathname: string,
    headers: Record<string, string>,
  ): Promise<{ status: number; body: string }> {
    return await new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port, path: pathname, method: "POST", headers },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (body += chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.once("error", reject);
      req.end();
    });
  }

  test("returns 404 when disabled and 405 on non-POST when enabled", async () => {
    enabled = false;
    expect((await fetch(`${base}/mcp`, { method: "POST" })).status).toBe(404);
    expect((await fetch(`${base}/mcp`, { method: "GET" })).status).toBe(404);
    expect(
      (
        await fetch(`${base}/mcp`, {
          method: "OPTIONS",
          headers: { Origin: "https://evil.example" },
        })
      ).status,
    ).toBe(404);

    enabled = true;
    auth = { bearerTokens: false, defaultPermissions: ["daemon.read"] };
    const getRes = await fetch(`${base}/mcp`, { method: "GET" });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST");
  });

  test("with tokens required, only a valid token grants its own permissions", async () => {
    auth = { bearerTokens: true, defaultPermissions: ["daemon.read"] };
    const issued = credentials.issue({
      label: "Script",
      permissions: ["workspace.write"],
      expiresAt: null,
    });

    const missing = await fetch(`${base}/mcp`, { method: "POST" });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe("Bearer");

    const wrong = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${issued.token.slice(0, -1)}x` },
    });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');

    expect(await listTools({ Authorization: `Bearer ${issued.token}` })).toEqual([
      "tool_workspace_write",
    ]);
    // On the isolated tunnel listener, arbitrary forwarded Host headers are accepted.
    expect((await rawPost("/mcp", { Host: "any.tunnel.example" })).status).toBe(401);
  });

  test("with tokens off, every request gets the default permissions", async () => {
    auth = { bearerTokens: false, defaultPermissions: ["daemon.read", "workspace.read"] };
    expect(await listTools()).toEqual(["tool_daemon_read", "tool_workspace_read"]);

    // A token neither adds to nor narrows the defaults while tokens are off.
    const wider = credentials.issue({
      label: "Wider",
      permissions: ["daemon.read", "workspace.read", "workspace.write"],
      expiresAt: null,
    });
    const narrower = credentials.issue({
      label: "Narrower",
      permissions: ["daemon.read"],
      expiresAt: null,
    });
    for (const token of [wider.token, narrower.token, "pmcp_not_a_token"]) {
      expect(await listTools({ Authorization: `Bearer ${token}` })).toEqual([
        "tool_daemon_read",
        "tool_workspace_read",
      ]);
    }

    auth = { bearerTokens: false, defaultPermissions: [] };
    expect(await listTools()).toEqual([]);
  });

  test("refuses browser pages even with tokens off, and tunnel listener serves nothing but /mcp", async () => {
    auth = { bearerTokens: false, defaultPermissions: ["daemon.read"] };
    const browser = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(browser.status).toBe(403);

    const preflight = await fetch(`${base}/mcp`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    });
    expect(preflight.status).toBe(403);
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();

    for (const pathname of [
      "/",
      "/ws",
      "/api/health",
      "/mcp/agents",
      "/_internal/mcp/agents",
      "/.well-known/oauth-authorization-server",
      "/oauth/register",
    ]) {
      expect((await fetch(`${base}${pathname}`)).status, pathname).toBe(404);
    }
  });
});
