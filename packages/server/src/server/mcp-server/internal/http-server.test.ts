import { createHash, randomBytes } from "node:crypto";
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
import { Approvals } from "./approvals.js";
import { CredentialStore } from "./credential-store.js";
import { createMcpServerRequestListener } from "./http-server.js";
import { OAuthServer } from "./oauth.js";
import { knownOrigins } from "./origins.js";

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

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

describe("MCP Server HTTP listener", () => {
  let home: string;
  let nowMs: number;
  let auth: McpServerAuthSettings;
  let tunnelUrl: string | null;
  let approvals: Approvals;
  let credentials: CredentialStore;
  let oauth: OAuthServer;
  let server: Server;
  let port: number;
  let base: string;

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "paseo-mcp-http-"));
    nowMs = Date.parse("2026-01-01T00:00:00.000Z");
    const now = () => new Date(nowMs);
    auth = { oauth: true, bearerTokens: true, defaultPermissions: [] };
    tunnelUrl = null;
    approvals = new Approvals(now);
    credentials = new CredentialStore(path.join(home, "credentials.json"), now);
    oauth = new OAuthServer(Buffer.alloc(32, 9), now);
    const app = createMcpServerRequestListener({
      oauth,
      approvals,
      credentials,
      auth: () => auth,
      origins: () =>
        knownOrigins({
          listenHost: "127.0.0.1",
          port,
          tunnelUrl,
          publicUrl: null,
        }),
      createMcpServer: async (permissions) => permissionServer(permissions),
      logger: pino({ level: "silent" }),
    });
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    port = addr.port;
    base = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    approvals.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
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

  async function rawGet(
    pathname: string,
    headers: Record<string, string>,
  ): Promise<{ status: number; body: string }> {
    return await new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port, path: pathname, method: "GET", headers },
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

  test("unauthenticated mode (oauth=false, bearerTokens=false) serves defaultPermissions without 421 and blocks Origin", async () => {
    auth = {
      oauth: false,
      bearerTokens: false,
      defaultPermissions: ["daemon.read", "workspace.read"],
    };

    expect(await listTools()).toEqual(["tool_daemon_read", "tool_workspace_read"]);

    // Browser Origin is still rejected with 403.
    const browserRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(browserRes.status).toBe(403);

    // OAuth routes are unmounted (404), and unknown Host does NOT return 421.
    expect((await fetch(`${base}/.well-known/oauth-authorization-server`)).status).toBe(404);
    expect((await fetch(`${base}/oauth/register`, { method: "POST" })).status).toBe(404);
    const unknownHost = await rawGet("/mcp", { Host: "custom.internal:6770" });
    expect(unknownHost.status).toBe(405);
  });

  test("bearerTokens-only mode rejects OAuth credentials, skips 421, and omits resource_metadata", async () => {
    auth = { oauth: false, bearerTokens: true, defaultPermissions: ["daemon.read"] };
    const staticToken = await credentials.issue({
      label: "Static",
      authKind: "token",
      permissions: ["workspace.write"],
      expiresAt: null,
      redirectHost: null,
    });
    const oauthToken = await credentials.issue({
      label: "OAuth",
      authKind: "oauth",
      permissions: ["workspace.write"],
      expiresAt: null,
      redirectHost: "app.example",
    });

    const missingAuth = await fetch(`${base}/mcp`, { method: "POST" });
    expect(missingAuth.status).toBe(401);
    expect(missingAuth.headers.get("www-authenticate")).toBe("Bearer");

    const rejectedOAuth = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${oauthToken.token}` },
    });
    expect(rejectedOAuth.status).toBe(401);
    expect(rejectedOAuth.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');

    expect(await listTools({ Authorization: `Bearer ${staticToken.token}` })).toEqual([
      "tool_workspace_write",
    ]);
    expect((await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).status).toBe(404);
    expect((await rawGet("/mcp", { Host: "any.proxy.example" })).status).toBe(401);
  });

  test("oauth-only mode rejects static Bearer tokens and completes code fallback when 20-slot queue is full", async () => {
    auth = { oauth: true, bearerTokens: false, defaultPermissions: [] };
    const staticToken = await credentials.issue({
      label: "Static",
      authKind: "token",
      permissions: ["daemon.read"],
      expiresAt: null,
      redirectHost: null,
    });
    const rejectedStatic = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${staticToken.token}` },
    });
    expect(rejectedStatic.status).toBe(401);
    expect(rejectedStatic.headers.get("www-authenticate")).toContain("resource_metadata=");

    // Fill all 20 slots in the pending queue from distinct IPs.
    const reg = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Legit App", redirect_uris: ["https://app.example/cb"] }),
    });
    expect(reg.status).toBe(201);
    const { client_id: clientId } = (await reg.json()) as { client_id: string };
    const pair = pkce();
    const authParams = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://app.example/cb",
      code_challenge: pair.challenge,
      code_challenge_method: "S256",
      state: "st1",
      resource: `${base}/mcp`,
    });
    const check = oauth.checkAuthorization(authParams, {
      issuer: base,
      resource: `${base}/mcp`,
    });
    if (check.kind !== "valid") throw new Error(check.kind);
    for (let i = 0; i < 20; i += 1) {
      approvals.open(check.request, `198.51.100.${i + 1}`);
    }
    expect(approvals.list()).toHaveLength(20);

    // Legitimate owner hits /oauth/authorize while queue is full -> bypasses to /oauth/authorize/code.
    const authorize = await fetch(`${base}/oauth/authorize?${authParams.toString()}`, {
      redirect: "manual",
    });
    expect(authorize.status).toBe(303);
    const codeFormUrl = new URL(authorize.headers.get("location")!, base);
    expect(codeFormUrl.pathname).toBe("/oauth/authorize/code");
    expect(approvals.list()).toHaveLength(20);

    const formPage = await fetch(codeFormUrl);
    expect(formPage.status).toBe(200);
    expect(await formPage.text()).toContain("Enter an approval code");

    const { code } = approvals.createCode(["daemon.read", "workspace.write"]);
    const submitted = await fetch(codeFormUrl, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code }),
    });
    expect(submitted.status).toBe(303);
    const callback = new URL(submitted.headers.get("location")!);
    expect(callback.origin + callback.pathname).toBe("https://app.example/cb");
    expect(callback.searchParams.get("state")).toBe("st1");

    const tokenRes = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: callback.searchParams.get("code")!,
        redirect_uri: "https://app.example/cb",
        client_id: clientId,
        code_verifier: pair.verifier,
        resource: `${base}/mcp`,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const { access_token: accessToken } = (await tokenRes.json()) as { access_token: string };
    expect(await listTools({ Authorization: `Bearer ${accessToken}` })).toEqual([
      "tool_daemon_read",
      "tool_workspace_write",
    ]);
  });

  test("resolves cloudflared and tailscale-funnel metadata origins cleanly", async () => {
    tunnelUrl = "https://demo-tunnel.trycloudflare.com";
    const cfMetadata = await rawGet("/.well-known/oauth-protected-resource/mcp", {
      Host: "demo-tunnel.trycloudflare.com",
    });
    expect(cfMetadata.status).toBe(200);
    expect(JSON.parse(cfMetadata.body)).toMatchObject({
      resource: "https://demo-tunnel.trycloudflare.com/mcp",
      authorization_servers: ["https://demo-tunnel.trycloudflare.com"],
    });

    tunnelUrl = "https://my-box.tailnet.ts.net";
    const funnelMetadata = await rawGet("/.well-known/oauth-protected-resource/mcp", {
      Host: `127.0.0.1:${port}`,
      "X-Forwarded-Host": "my-box.tailnet.ts.net:443",
    });
    expect(funnelMetadata.status).toBe(200);
    expect(JSON.parse(funnelMetadata.body)).toMatchObject({
      resource: "https://my-box.tailnet.ts.net/mcp",
      authorization_servers: ["https://my-box.tailnet.ts.net"],
    });
  });
});
