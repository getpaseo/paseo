import { createHash, randomBytes } from "node:crypto";
import net from "node:net";
import { stat } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  Client as McpClient,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthClientProvider,
} from "@modelcontextprotocol/client";
import { EXTERNAL_MCP_PERMISSION_PRESETS } from "@getpaseo/protocol/messages";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const APP_REDIRECT = "http://127.0.0.1:9/callback";

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (typeof address !== "object" || !address) throw new Error("No port");
  return address.port;
}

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

/** Follows the sign-in the way a browser would, one hop at a time. */
async function browserGet(url: string | URL): Promise<Response> {
  return fetch(url, { redirect: "manual" });
}

async function connectApp(mcpUrl: string, provider: AppOAuthProvider): Promise<McpClient> {
  const client = new McpClient({ name: "test-app", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider }),
  );
  return client;
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

describe("External MCP", () => {
  let daemon: TestPaseoDaemon;
  let owner: DaemonClient;
  let base: string;
  let mcpUrl: string;

  beforeEach(async () => {
    daemon = await createTestPaseoDaemon();
    owner = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    await owner.connect();
    const port = await freePort();
    const status = await owner.configureExternalMcp({ enabled: true, port });
    expect(status.listener).toMatchObject({ state: "listening", port });
    base = `http://127.0.0.1:${port}`;
    mcpUrl = `${base}/mcp`;
    expect(status.mcpUrls).toEqual([mcpUrl]);
  }, 60_000);

  afterEach(async () => {
    await owner?.close();
    await daemon?.close();
  }, 60_000);

  test("an app signs in through in-app approval and gets only the tools it was granted", async () => {
    const app = new AppOAuthProvider();
    await expect(connectApp(mcpUrl, app)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(app.authorizationUrl?.origin).toBe(base);

    const authorize = await browserGet(app.authorizationUrl!);
    expect(authorize.status).toBe(303);
    const waitingUrl = new URL(authorize.headers.get("location")!, base);
    const waiting = await browserGet(waitingUrl);
    expect(waiting.status).toBe(200);
    expect(waiting.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(waiting.headers.get("x-frame-options")).toBe("DENY");
    expect(waiting.headers.get("cache-control")).toBe("no-store");
    const page = await waiting.text();

    const { approvals } = await owner.listExternalMcpAccess();
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ clientName: "Test App", redirectHost: "127.0.0.1:9" });
    expect(page).toContain(approvals[0]!.verificationCode);

    await owner.decideExternalMcpApproval({
      approvalId: approvals[0]!.id,
      decision: "approve",
      permissions: [...EXTERNAL_MCP_PERMISSION_PRESETS.read],
    });
    const handoff = await browserGet(waitingUrl);
    expect(handoff.status).toBe(303);
    const callback = new URL(handoff.headers.get("location")!);
    expect(`${callback.origin}${callback.pathname}`).toBe(APP_REDIRECT);
    expect(callback.searchParams.get("iss")).toBe(base);

    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: app });
    await transport.finishAuth(callback.searchParams);
    const client = await connectApp(mcpUrl, app);
    try {
      const tools = (await client.listTools()).tools.map((tool) => tool.name);
      expect(tools).toContain("list_agents");
      expect(tools).toContain("list_hosts");
      expect(tools).not.toContain("create_agent");
      expect(tools).not.toContain("speak");
      const listed = await client.callTool({ name: "list_agents", arguments: {} });
      expect(listed.isError).not.toBe(true);
      await expect(client.callTool({ name: "create_agent", arguments: {} })).rejects.toThrow(
        "Tool create_agent not found",
      );
    } finally {
      await client.close();
    }

    const access = await owner.listExternalMcpAccess();
    expect(access.approvals).toEqual([]);
    expect(access.credentials).toEqual([
      expect.objectContaining({
        label: "Test App",
        authKind: "oauth",
        permissions: [...EXTERNAL_MCP_PERMISSION_PRESETS.read],
        redirectHost: "127.0.0.1:9",
      }),
    ]);
    expect(access.credentials[0]!.lastUsedAt).not.toBeNull();

    // Revoking signs the app out on its next request.
    expect(await owner.revokeExternalMcpCredential(access.credentials[0]!.id)).toBe(true);
    const revoked = new AppOAuthProvider();
    revoked.saveTokens(app.tokens()!);
    await expect(connectApp(mcpUrl, revoked)).rejects.toBeInstanceOf(UnauthorizedError);
  }, 60_000);

  test("a denied sign-in returns access_denied to the app", async () => {
    const app = new AppOAuthProvider();
    await expect(connectApp(mcpUrl, app)).rejects.toBeInstanceOf(UnauthorizedError);
    const waitingUrl = new URL(
      (await browserGet(app.authorizationUrl!)).headers.get("location")!,
      base,
    );
    const { approvals } = await owner.listExternalMcpAccess();
    await owner.decideExternalMcpApproval({ approvalId: approvals[0]!.id, decision: "deny" });
    const callback = new URL((await browserGet(waitingUrl)).headers.get("location")!);
    expect(callback.searchParams.get("error")).toBe("access_denied");
    expect(callback.searchParams.has("code")).toBe(false);
    expect((await owner.listExternalMcpAccess()).credentials).toEqual([]);
  }, 60_000);

  test("an approval code approves a sign-in and its authorization code works once", async () => {
    const registered = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Code App", redirect_uris: [APP_REDIRECT] }),
    });
    expect(registered.status).toBe(201);
    const { client_id: clientId } = (await registered.json()) as { client_id: string };
    const pkce = pkcePair();
    const authorizeUrl = new URL(`${base}/oauth/authorize`);
    authorizeUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: APP_REDIRECT,
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      state: "xyz",
      resource: mcpUrl,
    }).toString();
    const waitingUrl = new URL((await browserGet(authorizeUrl)).headers.get("location")!, base);
    const codeUrl = codeLink(await (await browserGet(waitingUrl)).text());
    expect((await owner.listExternalMcpAccess()).approvals).toHaveLength(1);

    const wrong = await fetch(codeUrl, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: "AAAAA-AAAAA" }),
    });
    expect(wrong.status).toBe(400);

    const { code } = await owner.createExternalMcpApprovalCode([
      ...EXTERNAL_MCP_PERMISSION_PRESETS.orchestrate,
    ]);
    const approved = await fetch(codeUrl, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: code.toLowerCase() }),
    });
    expect(approved.status).toBe(303);
    const callback = new URL(approved.headers.get("location")!);
    expect(callback.searchParams.get("state")).toBe("xyz");
    // The code settled the sign-in that was waiting for the owner.
    expect((await owner.listExternalMcpAccess()).approvals).toEqual([]);
    const authorizationCode = callback.searchParams.get("code")!;

    const exchange = (verifier: string) =>
      fetch(`${base}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: authorizationCode,
          redirect_uri: APP_REDIRECT,
          client_id: clientId,
          code_verifier: verifier,
          resource: mcpUrl,
        }),
      });
    const token = await exchange(pkce.verifier);
    expect(token.status).toBe(200);
    expect(token.headers.get("cache-control")).toBe("no-store");
    const body = (await token.json()) as { access_token: string; token_type: string };
    expect(body.token_type).toBe("Bearer");
    expect(await (await exchange(pkce.verifier)).json()).toMatchObject({ error: "invalid_grant" });

    const tools = await listToolsWithToken(body.access_token);
    expect(tools).toContain("create_agent");
    expect(tools).not.toContain("create_workspace");
  }, 60_000);

  test("an approval code still signs an app in while every waiting slot is taken", async () => {
    const registered = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Flood", redirect_uris: [APP_REDIRECT] }),
    });
    const { client_id: clientId } = (await registered.json()) as { client_id: string };
    const authorizeUrl = (challenge: string, state: string) => {
      const url = new URL(`${base}/oauth/authorize`);
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: APP_REDIRECT,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
      }).toString();
      return url;
    };
    // Anyone who can reach the listener can start sign-ins and take every waiting slot.
    for (let index = 0; index < 20; index += 1) {
      const flood = await browserGet(authorizeUrl(pkcePair().challenge, `flood-${index}`));
      expect(flood.status).toBe(303);
    }
    expect((await owner.listExternalMcpAccess()).approvals).toHaveLength(20);

    const pkce = pkcePair();
    const full = await browserGet(authorizeUrl(pkce.challenge, "owner"));
    expect(full.status).toBe(200);
    const page = await full.text();
    expect(page).toContain("Too many sign-ins are waiting");

    const { code } = await owner.createExternalMcpApprovalCode([
      ...EXTERNAL_MCP_PERMISSION_PRESETS.read,
    ]);
    const approved = await fetch(codeLink(page), {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code }),
    });
    expect(approved.status).toBe(303);
    const callback = new URL(approved.headers.get("location")!);
    expect(callback.searchParams.get("state")).toBe("owner");
    expect(callback.searchParams.get("code")).toBeTruthy();
  }, 60_000);

  test("a code presented with the wrong PKCE verifier is spent", async () => {
    const registered = (await (
      await fetch(`${base}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: [APP_REDIRECT] }),
      })
    ).json()) as { client_id: string; client_name: string };
    expect(registered.client_name).toBe("MCP client");
    const pkce = pkcePair();
    const authorizeUrl = new URL(`${base}/oauth/authorize`);
    authorizeUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: registered.client_id,
      redirect_uri: "http://127.0.0.1:5555/callback",
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
    }).toString();
    const waitingUrl = new URL((await browserGet(authorizeUrl)).headers.get("location")!, base);
    const { approvals } = await owner.listExternalMcpAccess();
    await owner.decideExternalMcpApproval({
      approvalId: approvals[0]!.id,
      decision: "approve",
      permissions: ["daemon.read"],
    });
    // Loopback redirects match on any port (RFC 8252).
    const callback = new URL((await browserGet(waitingUrl)).headers.get("location")!);
    expect(callback.port).toBe("5555");
    const exchange = (verifier: string) =>
      fetch(`${base}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: callback.searchParams.get("code")!,
          redirect_uri: "http://127.0.0.1:5555/callback",
          client_id: registered.client_id,
          code_verifier: verifier,
        }),
      });
    expect((await exchange(pkcePair().verifier)).status).toBe(400);
    expect(await (await exchange(pkce.verifier)).json()).toMatchObject({ error: "invalid_grant" });
  }, 60_000);

  /** The approval code form a sign-in page links or posts to. */
  function codeLink(html: string): string {
    const match = /(?:href|action)="(\/oauth\/authorize\/code\?[^"]+)"/u.exec(html);
    if (!match) throw new Error("The page has no approval code link");
    return new URL(match[1]!.replaceAll("&amp;", "&"), base).href;
  }

  async function listToolsWithToken(token: string): Promise<string[]> {
    const client = new McpClient({ name: "token-app", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(mcpUrl), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    try {
      return (await client.listTools()).tools.map((tool) => tool.name);
    } finally {
      await client.close();
    }
  }

  test("a static token works until revoked and credentials are stored as hashes", async () => {
    const { credential, token } = await owner.createExternalMcpToken({
      label: "CI",
      permissions: [...EXTERNAL_MCP_PERMISSION_PRESETS.full],
    });
    expect(credential).toMatchObject({ label: "CI", authKind: "token", redirectHost: null });
    const tools = await listToolsWithToken(token);
    expect(tools).toContain("create_workspace");
    expect(tools).not.toContain("speak");

    const file = path.join(daemon.paseoHome, "external-mcp", "credentials.json");
    // Windows has no POSIX file modes.
    if (process.platform !== "win32") {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(file, "utf8")).not.toContain(token.slice(-43));

    await owner.revokeExternalMcpCredential(credential.id);
    await expect(listToolsWithToken(token)).rejects.toThrow();
  }, 60_000);

  test("a tool call routed to a connected host carries the app's permissions, not the owner's", async () => {
    const remote = await createTestPaseoDaemon();
    const remoteOwner = new DaemonClient({ url: `ws://127.0.0.1:${remote.port}/ws` });
    try {
      await remoteOwner.connect();
      await owner.addHost({ connection: `127.0.0.1:${remote.port}` });
      let serverId: string | undefined;
      await expect
        .poll(
          async () => {
            const host = (await owner.listHosts()).hosts[0];
            serverId = host?.serverId ?? undefined;
            return host?.status;
          },
          { timeout: 15_000 },
        )
        .toBe("online");

      // create_agent needs only workspace.write here, but on a connected host it first reads the
      // workspace. Owner authority would read it and report it missing; the app's own permissions
      // stop at the read.
      const { token } = await owner.createExternalMcpToken({
        label: "Writer",
        permissions: ["workspace.write"],
      });
      const client = new McpClient({ name: "token-app", version: "0.0.0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(mcpUrl), {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      );
      try {
        const result = await client.callTool({
          name: "create_agent",
          arguments: {
            serverId,
            workspaceId: "missing-workspace",
            title: "Probe",
            provider: "claude/sonnet",
            initialPrompt: "hello",
          },
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          serverId,
          code: "access_denied",
          error: expect.stringContaining("fetch_workspaces_request"),
        });
      } finally {
        await client.close();
      }
    } finally {
      await remoteOwner.close();
      await remote.close();
    }
  }, 60_000);

  test("the listener refuses browsers, unknown hosts and unregistered redirects", async () => {
    const unauthenticated = await fetch(mcpUrl, { method: "POST" });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
    );
    const badToken = await fetch(mcpUrl, {
      method: "POST",
      headers: { Authorization: "Bearer pmcp_0000000000000000_x" },
    });
    expect(badToken.headers.get("www-authenticate")).toContain('error="invalid_token"');

    const { token } = await owner.createExternalMcpToken({
      label: "browser",
      permissions: ["daemon.read"],
    });
    const fromBrowser = await fetch(mcpUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, Origin: "https://evil.example" },
    });
    expect(fromBrowser.status).toBe(403);

    // Host and X-Forwarded-Host only select among the owner's own addresses.
    const spoofed = await rawGet("/.well-known/oauth-authorization-server", {
      Host: "evil.example",
    });
    expect(spoofed.status).toBe(421);
    const forwarded = await rawGet("/.well-known/oauth-authorization-server", {
      Host: new URL(base).host,
      "X-Forwarded-Host": "evil.example",
    });
    expect(JSON.parse(forwarded.body)).toMatchObject({ issuer: base });

    await owner.configureExternalMcp({ publicUrl: "https://mcp.example.com" });
    const viaProxy = await rawGet("/.well-known/oauth-protected-resource/mcp", {
      Host: new URL(base).host,
      "X-Forwarded-Host": "mcp.example.com",
    });
    expect(JSON.parse(viaProxy.body)).toMatchObject({
      resource: "https://mcp.example.com/mcp",
      authorization_servers: ["https://mcp.example.com"],
    });
    const local = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
    expect(local).toMatchObject({ resource: mcpUrl });
    expect((await owner.getExternalMcpStatus()).mcpUrls).toEqual([
      "https://mcp.example.com/mcp",
      mcpUrl,
    ]);

    const insecure = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://evil.example/callback"] }),
    });
    expect(insecure.status).toBe(400);
    const registered = (await (
      await fetch(`${base}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["https://app.example/callback"] }),
      })
    ).json()) as { client_id: string };
    const hijack = new URL(`${base}/oauth/authorize`);
    hijack.search = new URLSearchParams({
      response_type: "code",
      client_id: registered.client_id,
      redirect_uri: "https://evil.example/callback",
      code_challenge: pkcePair().challenge,
      code_challenge_method: "S256",
    }).toString();
    const refused = await browserGet(hijack);
    expect(refused.status).toBe(400);
    expect(refused.headers.get("location")).toBeNull();
    const forged = new URL(hijack);
    forged.searchParams.set("redirect_uri", "https://app.example/callback");
    forged.searchParams.set("client_id", `${registered.client_id}x`);
    expect((await browserGet(forged)).status).toBe(400);

    // The listener serves nothing of the daemon's own API.
    expect((await fetch(`${base}/api/health`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${daemon.port}/oauth/register`)).status).not.toBe(201);
  }, 60_000);

  test("turning External MCP off closes the listener and keeps the config", async () => {
    const status = await owner.configureExternalMcp({ enabled: false });
    expect(status.listener.state).toBe("stopped");
    expect(status.mcpUrls).toEqual([]);
    await expect(fetch(mcpUrl, { method: "POST" })).rejects.toThrow();
    const restarted = await owner.configureExternalMcp({ enabled: true });
    expect(restarted.listener).toMatchObject({ state: "listening", port: status.listener.port });
  }, 60_000);

  async function rawGet(
    pathname: string,
    headers: Record<string, string>,
  ): Promise<{ status: number; body: string }> {
    const { request } = await import("node:http");
    const url = new URL(pathname, base);
    return await new Promise((resolve, reject) => {
      const req = request(
        { host: url.hostname, port: url.port, path: url.pathname, method: "GET", headers },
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
});
