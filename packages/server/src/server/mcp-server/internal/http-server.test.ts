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
import type { DaemonPermission } from "@getpaseo/protocol/messages";
import { openDaemonDatabase, type DaemonDatabase } from "../../database/index.js";
import { Approvals } from "./approvals.js";
import { CredentialStore } from "./credential-store.js";
import {
  createMcpServerRoutes,
  createMcpServerTunnelListener,
  type McpServerAuth,
  type OAuthAvailability,
} from "./http-server.js";
import { OAuthServer } from "./oauth.js";
import { mcpServerSchema } from "./schema.js";

const ORIGIN = "https://abc.tunnel.example";
const REDIRECT = "https://app.example/callback";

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

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

describe("MCP Server routes", () => {
  let home: string;
  let enabled: boolean;
  let auth: McpServerAuth;
  let origin: string | null;
  let oauth: OAuthAvailability;
  let nowMs: number;
  let database: DaemonDatabase;
  let credentials: CredentialStore;
  let approvals: Approvals;
  let server: Server;
  let port: number;
  let base: string;

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "paseo-mcp-http-"));
    enabled = true;
    auth = { bearerTokens: true, oauth: false, defaultPermissions: [] };
    origin = ORIGIN;
    nowMs = Date.parse("2026-01-01T00:00:00.000Z");
    const now = () => new Date(nowMs);
    oauth = { kind: "ready", server: new OAuthServer(Buffer.alloc(32, 7), now) };
    const logger = pino({ level: "silent" });
    database = openDaemonDatabase({
      path: path.join(home, "paseo.db"),
      modules: [mcpServerSchema],
      logger,
    });
    credentials = new CredentialStore({ database, now, logger });
    approvals = new Approvals(now);
    const routes = createMcpServerRoutes(
      {
        isEnabled: () => enabled,
        credentials,
        auth: () => auth,
        oauth: () => oauth,
        approvals,
        createMcpServer: async (permissions) => permissionServer(permissions),
        logger,
      },
      { mcpPaths: ["/mcp"], origin: () => origin },
    );
    server = createServer(createMcpServerTunnelListener(routes));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    port = addr.port;
    base = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    approvals.clear();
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

  function bearer(token: string): Record<string, string> {
    return { Authorization: `Bearer ${token}` };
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

  function issueToken(permissions: DaemonPermission[]) {
    return credentials.issue({
      label: "Script",
      authKind: "token",
      permissions,
      expiresAt: null,
      redirectHost: null,
    });
  }

  function issueSignIn(permissions: DaemonPermission[]) {
    return credentials.issue({
      label: "Claude",
      authKind: "oauth",
      permissions,
      expiresAt: null,
      redirectHost: "app.example",
    });
  }

  async function register(): Promise<string> {
    const response = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT] }),
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { client_id: string }).client_id;
  }

  function authorizeQuery(clientId: string, challenge: string): string {
    return new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "xyz",
      resource: `${ORIGIN}/mcp`,
    }).toString();
  }

  /** Follows a 303 on the same server, returning the Location header. */
  async function location(url: string, init: RequestInit = {}): Promise<string> {
    const response = await fetch(url, { ...init, redirect: "manual" });
    expect(response.status, await response.clone().text()).toBe(303);
    return response.headers.get("location")!;
  }

  async function exchange(clientId: string, code: string, verifier: string) {
    return await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        client_id: clientId,
        code_verifier: verifier,
      }).toString(),
    });
  }

  /** An app signs in, the owner decides in Paseo, and the browser returns to the app. */
  async function signIn(decide: (approvalId: string) => void): Promise<{
    clientId: string;
    verifier: string;
    returnedTo: URL;
  }> {
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const pending = await location(
      `${base}/oauth/authorize?${authorizeQuery(clientId, challenge)}`,
    );
    expect(pending).toMatch(/^\/oauth\/authorize\/pending\/[A-Za-z0-9_-]{43}$/u);

    const waiting = await fetch(`${base}${pending}`);
    expect(waiting.status).toBe(200);
    const [approval] = approvals.list();
    expect(approval).toMatchObject({ clientName: "Claude", redirectHost: "app.example" });
    expect(await waiting.text()).toContain(approval!.verificationCode);

    decide(approval!.id);
    const returnedTo = new URL(await location(`${base}${pending}`));
    expect(approvals.list()).toEqual([]);
    return { clientId, verifier, returnedTo };
  }

  test("returns 404 when disabled and 405 on non-POST when enabled", async () => {
    enabled = false;
    expect((await fetch(`${base}/mcp`, { method: "POST" })).status).toBe(404);
    expect((await fetch(`${base}/mcp`, { method: "GET" })).status).toBe(404);
    auth = { bearerTokens: true, oauth: true, defaultPermissions: [] };
    expect((await fetch(`${base}/.well-known/oauth-authorization-server`)).status).toBe(404);

    enabled = true;
    auth = { bearerTokens: false, oauth: false, defaultPermissions: ["daemon.read"] };
    const getRes = await fetch(`${base}/mcp`, { method: "GET" });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST");
  });

  test("with only tokens on, a sign-in token is refused and sign-in does not exist", async () => {
    auth = { bearerTokens: true, oauth: false, defaultPermissions: ["daemon.read"] };
    const token = issueToken(["workspace.write"]);
    const signedIn = issueSignIn(["daemon.read"]);

    const missing = await fetch(`${base}/mcp`, { method: "POST" });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe("Bearer");

    const wrong = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: bearer(`${token.token.slice(0, -1)}x`),
    });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');

    const refused = await fetch(`${base}/mcp`, { method: "POST", headers: bearer(signedIn.token) });
    expect(refused.status).toBe(401);

    expect(await listTools(bearer(token.token))).toEqual(["tool_workspace_write"]);
    // On the isolated tunnel listener, arbitrary forwarded Host headers are accepted.
    expect((await rawPost("/mcp", { Host: "any.tunnel.example" })).status).toBe(401);

    for (const pathname of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-authorization-server",
      "/oauth/authorize",
    ]) {
      expect((await fetch(`${base}${pathname}`)).status, pathname).toBe(404);
    }
    expect((await fetch(`${base}/oauth/register`, { method: "POST" })).status).toBe(404);
    expect((await fetch(`${base}/oauth/token`, { method: "POST" })).status).toBe(404);
  });

  test("with only sign-in on, a token the owner created is refused and nothing falls back to the defaults", async () => {
    auth = { bearerTokens: false, oauth: true, defaultPermissions: ["daemon.read"] };
    const token = issueToken(["daemon.read"]);
    const signedIn = issueSignIn(["workspace.read"]);

    const missing = await fetch(`${base}/mcp`, { method: "POST" });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`,
    );
    expect(await missing.json()).toMatchObject({ error_description: "Sign in to Paseo first." });

    const refused = await fetch(`${base}/mcp`, { method: "POST", headers: bearer(token.token) });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toBe(
      `Bearer error="invalid_token", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`,
    );

    expect(await listTools(bearer(signedIn.token))).toEqual(["tool_workspace_read"]);
  });

  test("with both on, tokens and sign-ins each grant their own permissions", async () => {
    auth = { bearerTokens: true, oauth: true, defaultPermissions: ["automation.manage"] };
    const token = issueToken(["daemon.read"]);
    const signedIn = issueSignIn(["workspace.read"]);
    expect(await listTools(bearer(token.token))).toEqual(["tool_daemon_read"]);
    expect(await listTools(bearer(signedIn.token))).toEqual(["tool_workspace_read"]);
    expect((await fetch(`${base}/mcp`, { method: "POST" })).status).toBe(401);
  });

  test("with tokens and sign-in off, every request gets the default permissions", async () => {
    auth = {
      bearerTokens: false,
      oauth: false,
      defaultPermissions: ["daemon.read", "workspace.read"],
    };
    expect(await listTools()).toEqual(["tool_daemon_read", "tool_workspace_read"]);

    // A token neither adds to nor narrows the defaults.
    const wider = issueToken(["daemon.read", "workspace.read", "workspace.write"]);
    const narrower = issueSignIn(["daemon.read"]);
    for (const token of [wider.token, narrower.token, "pmcp_not_a_token"]) {
      expect(await listTools(bearer(token))).toEqual(["tool_daemon_read", "tool_workspace_read"]);
    }

    auth = { bearerTokens: false, oauth: false, defaultPermissions: [] };
    expect(await listTools()).toEqual([]);
    expect((await fetch(`${base}/.well-known/oauth-authorization-server`)).status).toBe(404);
  });

  test("an app discovers sign-in, registers, waits for the owner, and calls tools it was granted", async () => {
    auth = { bearerTokens: false, oauth: true, defaultPermissions: [] };
    const resource = await fetch(`${base}/.well-known/oauth-protected-resource`);
    expect(await resource.json()).toEqual({
      resource: `${ORIGIN}/mcp`,
      authorization_servers: [ORIGIN],
      bearer_methods_supported: ["header"],
      resource_name: "Paseo",
    });
    const resourceForPath = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
    expect(await resourceForPath.json()).toMatchObject({ resource: `${ORIGIN}/mcp` });
    const metadata = await fetch(`${base}/.well-known/oauth-authorization-server`);
    expect(await metadata.json()).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
    });

    const { clientId, verifier, returnedTo } = await signIn((id) =>
      approvals.decide(id, { kind: "approve", permissions: ["daemon.read", "workspace.read"] }),
    );
    expect(`${returnedTo.origin}${returnedTo.pathname}`).toBe(REDIRECT);
    expect(returnedTo.searchParams.get("state")).toBe("xyz");
    expect(returnedTo.searchParams.get("iss")).toBe(ORIGIN);
    const code = returnedTo.searchParams.get("code")!;

    const wrongVerifier = await exchange(clientId, code, pkce().verifier);
    expect(wrongVerifier.status).toBe(400);
    // A presented code is spent even when the exchange fails.
    expect((await exchange(clientId, code, verifier)).status).toBe(400);

    const second = await signIn((id) =>
      approvals.decide(id, { kind: "approve", permissions: ["daemon.read", "workspace.read"] }),
    );
    const granted = await exchange(
      second.clientId,
      second.returnedTo.searchParams.get("code")!,
      second.verifier,
    );
    expect(granted.status).toBe(200);
    expect(granted.headers.get("cache-control")).toBe("no-store");
    const { access_token: accessToken, token_type: tokenType } = (await granted.json()) as {
      access_token: string;
      token_type: string;
    };
    expect(tokenType).toBe("Bearer");
    expect(accessToken).toMatch(/^pmcp_[a-f0-9]{16}_[A-Za-z0-9_-]{43}$/u);
    expect(credentials.list()).toEqual([
      expect.objectContaining({
        label: "Claude",
        authKind: "oauth",
        redirectHost: "app.example",
        permissions: ["daemon.read", "workspace.read"],
      }),
    ]);
    expect(await listTools(bearer(accessToken))).toEqual([
      "tool_daemon_read",
      "tool_workspace_read",
    ]);

    credentials.revoke(credentials.list()[0]!.id);
    expect(
      (await fetch(`${base}/mcp`, { method: "POST", headers: bearer(accessToken) })).status,
    ).toBe(401);
  });

  test("a code expires after a minute", async () => {
    auth = { bearerTokens: false, oauth: true, defaultPermissions: [] };
    const { clientId, verifier, returnedTo } = await signIn((id) =>
      approvals.decide(id, { kind: "approve", permissions: ["daemon.read"] }),
    );
    nowMs += 60_000;
    const expired = await exchange(clientId, returnedTo.searchParams.get("code")!, verifier);
    expect(expired.status).toBe(400);
    expect(await expired.json()).toMatchObject({ error: "invalid_grant" });
  });

  test("a denied sign-in returns access_denied to the app", async () => {
    auth = { bearerTokens: false, oauth: true, defaultPermissions: [] };
    const { returnedTo } = await signIn((id) => approvals.decide(id, { kind: "deny" }));
    expect(returnedTo.searchParams.get("error")).toBe("access_denied");
    expect(returnedTo.searchParams.get("code")).toBeNull();
    expect(credentials.list()).toEqual([]);
  });

  test("a sign-in the owner does not decide in time expires", async () => {
    auth = { bearerTokens: false, oauth: true, defaultPermissions: [] };
    const clientId = await register();
    const pending = await location(
      `${base}/oauth/authorize?${authorizeQuery(clientId, pkce().challenge)}`,
    );
    expect(approvals.list()).toHaveLength(1);
    nowMs += 3 * 60_000;
    expect((await fetch(`${base}${pending}`)).status).toBe(410);
    expect(approvals.list()).toEqual([]);
  });

  test("a one-time approval code approves a sign-in once", async () => {
    auth = { bearerTokens: false, oauth: true, defaultPermissions: [] };
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const query = authorizeQuery(clientId, challenge);
    const form = await fetch(`${base}/oauth/authorize/code?${query}`);
    expect(form.status).toBe(200);
    expect(await form.text()).toContain("Enter an approval code");

    const { code } = approvals.createCode(["workspace.read"]);
    const submit = (value: string) =>
      fetch(`${base}/oauth/authorize/code?${query}`, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN },
        body: new URLSearchParams({ code: value }).toString(),
      });

    expect((await submit("AAAAA-AAAAA")).status).toBe(400);
    const approved = await submit(code.toLowerCase());
    expect(approved.status).toBe(303);
    const returnedTo = new URL(approved.headers.get("location")!);
    const granted = await exchange(clientId, returnedTo.searchParams.get("code")!, verifier);
    expect(granted.status).toBe(200);
    expect(credentials.list()[0]).toMatchObject({
      authKind: "oauth",
      permissions: ["workspace.read"],
    });

    expect((await submit(code)).status).toBe(400);
  });

  test("sign-in answers only for the owner's addresses and stays closed without a usable key", async () => {
    auth = { bearerTokens: false, oauth: true, defaultPermissions: [] };
    origin = null;
    const misdirected = await fetch(`${base}/.well-known/oauth-authorization-server`);
    expect(misdirected.status).toBe(421);
    // MCP still answers; its challenge just cannot name metadata for an unknown address.
    const missing = await fetch(`${base}/mcp`, { method: "POST" });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe("Bearer");

    origin = ORIGIN;
    oauth = { kind: "unavailable", reason: "The stored OAuth signing key is damaged." };
    const unavailable = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [REDIRECT] }),
    });
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({
      error: "temporarily_unavailable",
      error_description: "The stored OAuth signing key is damaged.",
    });
    // Tokens already issued do not depend on the key.
    const signedIn = issueSignIn(["daemon.read"]);
    expect(await listTools(bearer(signedIn.token))).toEqual(["tool_daemon_read"]);
  });

  test("refuses browser pages even with auth off, and the tunnel listener serves nothing else", async () => {
    auth = { bearerTokens: false, oauth: false, defaultPermissions: ["daemon.read"] };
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
