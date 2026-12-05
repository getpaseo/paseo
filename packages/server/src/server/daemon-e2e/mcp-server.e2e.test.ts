import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  Client as McpClient,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthClientProvider,
} from "@modelcontextprotocol/client";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { MCP_SERVER_PERMISSION_PRESETS, type DaemonPermission } from "@getpaseo/protocol/messages";
import { WebSocket, WebSocketServer } from "ws";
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

async function connectMcpWithHeaders(
  mcpUrl: string,
  headers?: Record<string, string>,
): Promise<McpClient> {
  const client = new McpClient({ name: "direct-app", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: headers ? { headers } : undefined,
    }),
  );
  return client;
}

async function listToolsWithHeaders(
  mcpUrl: string,
  headers?: Record<string, string>,
): Promise<string[]> {
  const client = await connectMcpWithHeaders(mcpUrl, headers);
  try {
    return (await client.listTools()).tools.map((tool) => tool.name);
  } finally {
    await client.close();
  }
}

async function rawGet(
  base: string,
  pathname: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  const url = new URL(pathname, base);
  return await new Promise((resolve, reject) => {
    const req = httpRequest(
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

function forwardWireFrame(
  data: unknown,
  binary: boolean,
  upstream: WebSocket,
  pending: Array<() => void>,
  routedHellos: Array<{ sessionPermissions?: DaemonPermission[] }>,
  getForcedPermissions: () => DaemonPermission[] | null,
): void {
  let bytes = Buffer.from(data as Buffer);
  if (!binary) {
    const envelope = JSON.parse(bytes.toString()) as {
      type?: string;
      message?: { type?: string; data?: string };
    };
    if (envelope.type === "session" && envelope.message?.type === "hosts.route.frame.request") {
      const inner = JSON.parse(envelope.message.data ?? "{}") as {
        type?: string;
        sessionPermissions?: DaemonPermission[];
      };
      if (inner.type === "hello") {
        routedHellos.push({ sessionPermissions: inner.sessionPermissions });
      }
    }
    const forced = getForcedPermissions();
    if (forced && envelope.type === "hello") {
      (envelope as { sessionPermissions?: DaemonPermission[] }).sessionPermissions = forced;
      bytes = Buffer.from(JSON.stringify(envelope));
    }
  }
  const send = () => {
    if (upstream.readyState === 1) upstream.send(bytes, { binary });
  };
  if (upstream.readyState === 0) pending.push(send);
  else send();
}

function closeWireServer(wireWss: WebSocketServer, wireHttp: ReturnType<typeof createHttpServer>) {
  return async () => {
    for (const socket of wireWss.clients) socket.terminate();
    await new Promise<void>((resolve) => {
      wireWss.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      wireHttp.close(() => resolve());
    });
  };
}

function attachWireConnection(
  downstream: WebSocket,
  targetPort: number,
  routedHellos: Array<{ sessionPermissions?: DaemonPermission[] }>,
  getForcedPermissions: () => DaemonPermission[] | null,
): void {
  const upstream = new WebSocket(`ws://127.0.0.1:${targetPort}/ws`);
  const pending: Array<() => void> = [];
  upstream.on("open", () => {
    for (const send of pending.splice(0)) send();
  });
  downstream.on("message", (data, binary) =>
    forwardWireFrame(data, binary, upstream, pending, routedHellos, getForcedPermissions),
  );
  upstream.on("message", (data, binary) => {
    if (downstream.readyState === 1) downstream.send(Buffer.from(data as Buffer), { binary });
  });
  const closeBoth = () => {
    downstream.close();
    upstream.close();
  };
  upstream.on("error", closeBoth);
  upstream.on("close", closeBoth);
  downstream.on("close", closeBoth);
}

async function createInspectingHostWire(
  targetPort: number,
  cleanup: Array<() => Promise<unknown>>,
) {
  let forceLinkPermissions: DaemonPermission[] | null = null;
  const routedHellos: Array<{ sessionPermissions?: DaemonPermission[] }> = [];
  const wireHttp = createHttpServer();
  const wireWss = new WebSocketServer({ server: wireHttp });
  wireWss.on("connection", (downstream) =>
    attachWireConnection(downstream, targetPort, routedHellos, () => forceLinkPermissions),
  );
  wireHttp.listen(0, "127.0.0.1");
  await once(wireHttp, "listening");
  cleanup.push(closeWireServer(wireWss, wireHttp));
  const wireAddr = wireHttp.address();
  if (!wireAddr || typeof wireAddr === "string") throw new Error("Missing wire address");
  return {
    port: wireAddr.port,
    routedHellos,
    setForceLinkPermissions: (permissions: DaemonPermission[] | null) => {
      forceLinkPermissions = permissions;
    },
  };
}

describe("MCP Server", () => {
  let daemon: TestPaseoDaemon;
  let owner: DaemonClient;
  let base: string;
  let mcpUrl: string;
  const extraCleanup: Array<() => Promise<unknown>> = [];

  beforeEach(async () => {
    daemon = await createTestPaseoDaemon();
    owner = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    await owner.connect();
    const port = await freePort();
    const status = await owner.configureMcpServer({ enabled: true, port });
    expect(status.listener).toMatchObject({ state: "listening", port });
    expect(status.auth).toEqual({
      oauth: true,
      bearerTokens: true,
      defaultPermissions: [],
    });
    base = `http://127.0.0.1:${port}`;
    mcpUrl = `${base}/mcp`;
    expect(status.mcpUrls).toEqual([mcpUrl]);
  }, 60_000);

  afterEach(async () => {
    for (const close of extraCleanup.splice(0).toReversed()) {
      await close();
    }
    await owner?.close();
    await daemon?.close();
  }, 60_000);

  test("(a) serves top-level tools even when daemon.tools.enabled is false", async () => {
    await owner.patchDaemonConfig({ tools: { enabled: false } });
    const { token } = await owner.createMcpServerToken({
      label: "Tools-off client",
      permissions: [...MCP_SERVER_PERMISSION_PRESETS.read],
    });

    const client = await connectMcpWithHeaders(mcpUrl, { Authorization: `Bearer ${token}` });
    try {
      const tools = (await client.listTools()).tools.map((tool) => tool.name);
      expect(tools).toContain("list_agents");
      expect(tools).toContain("list_hosts");
      expect(tools).toContain("list_workspaces");
      expect(tools).not.toContain("create_agent");
      const listed = await client.callTool({ name: "list_agents", arguments: {} });
      expect(listed.isError).not.toBe(true);
    } finally {
      await client.close();
    }
  }, 60_000);

  test("(b) oauth=false, bearerTokens=false serves unauthenticated /mcp with defaultPermissions, skips 421, and rejects Origin", async () => {
    const status = await owner.configureMcpServer({
      auth: {
        oauth: false,
        bearerTokens: false,
        defaultPermissions: ["daemon.read", "workspace.read"],
      },
    });
    expect(status.auth).toEqual({
      oauth: false,
      bearerTokens: false,
      defaultPermissions: ["daemon.read", "workspace.read"],
    });

    // Direct unauthenticated client connects and receives only defaultPermissions tools.
    const client = await connectMcpWithHeaders(mcpUrl);
    try {
      const tools = (await client.listTools()).tools.map((tool) => tool.name);
      expect(tools).toContain("list_agents");
      expect(tools).toContain("list_hosts");
      expect(tools).not.toContain("create_agent");
      const listed = await client.callTool({ name: "list_agents", arguments: {} });
      expect(listed.isError).not.toBe(true);
    } finally {
      await client.close();
    }

    // Updating defaultPermissions updates subsequent tool calls live.
    await owner.configureMcpServer({
      auth: { defaultPermissions: ["daemon.read"] },
    });
    const narrowedTools = await listToolsWithHeaders(mcpUrl);
    expect(narrowedTools).toContain("list_hosts");
    expect(narrowedTools).not.toContain("list_agents");

    // OAuth endpoints are unmounted, unknown Host does not 421, and browser Origin still gets 403.
    expect((await fetch(`${base}/.well-known/oauth-authorization-server`)).status).toBe(404);
    expect((await fetch(`${base}/oauth/register`, { method: "POST" })).status).toBe(404);
    expect((await rawGet(base, "/mcp", { Host: "custom-proxy.internal:6770" })).status).toBe(405);

    const fromBrowser = await fetch(mcpUrl, {
      method: "POST",
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(fromBrowser.status).toBe(403);
  }, 60_000);

  test("(c) bearerTokens=true, oauth=false enforces static tokens, rejects OAuth credentials, skips 421, and omits resource_metadata", async () => {
    // Mint an OAuth credential before turning OAuth off.
    const app = new AppOAuthProvider();
    await expect(connectApp(mcpUrl, app)).rejects.toBeInstanceOf(UnauthorizedError);
    const waitingUrl = new URL(
      (await browserGet(app.authorizationUrl!)).headers.get("location")!,
      base,
    );
    const { approvals } = await owner.listMcpServerAccess();
    await owner.decideMcpServerApproval({
      approvalId: approvals[0]!.id,
      decision: "approve",
      permissions: ["daemon.read"],
    });
    const callback = new URL((await browserGet(waitingUrl)).headers.get("location")!);
    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: app });
    await transport.finishAuth(callback.searchParams);
    const oauthAccessToken = app.tokens()!.access_token;

    // Disable OAuth while keeping static Bearer tokens on.
    await owner.configureMcpServer({ auth: { oauth: false, bearerTokens: true } });

    // OAuth routes are unmounted and unknown Host is not rejected with 421.
    expect((await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).status).toBe(404);
    expect((await fetch(`${base}/oauth/register`, { method: "POST" })).status).toBe(404);
    expect((await rawGet(base, "/mcp", { Host: "custom-proxy.internal" })).status).toBe(401);

    // 401 omits resource_metadata when OAuth is off.
    const unauth = await fetch(mcpUrl, { method: "POST" });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toBe("Bearer");

    // Existing OAuth credential is rejected while oauth=false.
    const rejectedOAuth = await fetch(mcpUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${oauthAccessToken}` },
    });
    expect(rejectedOAuth.status).toBe(401);
    expect(rejectedOAuth.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');

    // Static Bearer token works until revoked, and credentials file stays hashed with mode 0600.
    const { credential, token } = await owner.createMcpServerToken({
      label: "CI",
      permissions: [...MCP_SERVER_PERMISSION_PRESETS.full],
    });
    expect(credential).toMatchObject({ label: "CI", authKind: "token", redirectHost: null });
    const tools = await listToolsWithHeaders(mcpUrl, { Authorization: `Bearer ${token}` });
    expect(tools).toContain("create_workspace");
    expect(tools).not.toContain("speak");

    const file = path.join(daemon.paseoHome, "mcp-server", "credentials.json");
    // Windows exposes inherited ACLs rather than POSIX mode bits.
    if (process.platform !== "win32") {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
    expect(await readFile(file, "utf8")).not.toContain(token.slice(-43));

    await owner.revokeMcpServerCredential(credential.id);
    await expect(
      listToolsWithHeaders(mcpUrl, { Authorization: `Bearer ${token}` }),
    ).rejects.toThrow();
  }, 60_000);

  test("(d) oauth=true, bearerTokens=false rejects static Bearer tokens and completes OAuth 2.1 + PKCE + live approval + one-time code fallback", async () => {
    const { token: staticToken } = await owner.createMcpServerToken({
      label: "Static",
      permissions: ["daemon.read"],
    });
    await owner.configureMcpServer({ auth: { oauth: true, bearerTokens: false } });

    const rejectedStatic = await fetch(mcpUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${staticToken}` },
    });
    expect(rejectedStatic.status).toBe(401);
    expect(rejectedStatic.headers.get("www-authenticate")).toBe(
      `Bearer error="invalid_token", resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
    );

    // 1. Live in-app approval + PKCE + revocation.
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

    const { approvals } = await owner.listMcpServerAccess();
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ clientName: "Test App", redirectHost: "127.0.0.1:9" });
    expect(page).toContain(approvals[0]!.verificationCode);

    await owner.decideMcpServerApproval({
      approvalId: approvals[0]!.id,
      decision: "approve",
      permissions: [...MCP_SERVER_PERMISSION_PRESETS.read],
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

    const access = await owner.listMcpServerAccess();
    expect(access.approvals).toEqual([]);
    expect(access.credentials).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: "Test App",
          authKind: "oauth",
          permissions: [...MCP_SERVER_PERMISSION_PRESETS.read],
          redirectHost: "127.0.0.1:9",
        }),
      ]),
    );
    const oauthCred = access.credentials.find((c) => c.authKind === "oauth")!;
    expect(oauthCred.lastUsedAt).not.toBeNull();
    expect(await owner.revokeMcpServerCredential(oauthCred.id)).toBe(true);
    const revoked = new AppOAuthProvider();
    revoked.saveTokens(app.tokens()!);
    await expect(connectApp(mcpUrl, revoked)).rejects.toBeInstanceOf(UnauthorizedError);

    // 2. Flood /oauth/authorize past the per-IP pending limit -> one-time approval code still works
    // by bypassing the pending queue to /oauth/authorize/code.
    const reg = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Code App", redirect_uris: [APP_REDIRECT] }),
    });
    expect(reg.status).toBe(201);
    const { client_id: clientId } = (await reg.json()) as { client_id: string };
    const floodPkce = pkcePair();
    const buildAuthorize = (state: string, challenge = floodPkce.challenge) => {
      const u = new URL(`${base}/oauth/authorize`);
      u.search = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: APP_REDIRECT,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
        resource: mcpUrl,
      }).toString();
      return u;
    };
    for (let i = 0; i < 6; i += 1) {
      await browserGet(buildAuthorize(`flood_${i}`));
    }
    // Per-IP limit caps pending approvals created from 127.0.0.1 at 5 per 60s (1 was opened above).
    expect((await owner.listMcpServerAccess()).approvals).toHaveLength(4);

    const ownerPkce = pkcePair();
    const ownerAuthRes = await browserGet(buildAuthorize("owner_code", ownerPkce.challenge));
    expect(ownerAuthRes.status).toBe(303);
    const directCodeUrl = new URL(ownerAuthRes.headers.get("location")!, base);
    expect(directCodeUrl.pathname).toBe("/oauth/authorize/code");

    const { code } = await owner.createMcpServerApprovalCode([
      ...MCP_SERVER_PERMISSION_PRESETS.orchestrate,
    ]);
    const codeSubmit = await fetch(directCodeUrl, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: code.toLowerCase() }),
    });
    expect(codeSubmit.status).toBe(303);
    const codeCallback = new URL(codeSubmit.headers.get("location")!);
    expect(codeCallback.searchParams.get("state")).toBe("owner_code");

    const tokenRes = await fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: codeCallback.searchParams.get("code")!,
        redirect_uri: APP_REDIRECT,
        client_id: clientId,
        code_verifier: ownerPkce.verifier,
        resource: mcpUrl,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const { access_token: codeAccessToken } = (await tokenRes.json()) as { access_token: string };
    const codeTools = await listToolsWithHeaders(mcpUrl, {
      Authorization: `Bearer ${codeAccessToken}`,
    });
    expect(codeTools).toContain("create_agent");
    expect(codeTools).not.toContain("create_workspace");
  }, 60_000);

  test("(e) connected-host calls enforce narrower credential permissions and link intersection", async () => {
    const b = await createTestPaseoDaemon();
    extraCleanup.push(() => b.close());
    const bAdmin = createHostClient(`127.0.0.1:${b.port}`, {
      clientId: "b-admin",
      reconnect: { enabled: false },
    });
    await bAdmin.connect();
    extraCleanup.push(() => bAdmin.close());
    const bApi = createPaseoApi(bAdmin);
    extraCleanup.push(() => bApi.dispose());
    const bWorkspace = await bApi.workspaces.create({
      source: { kind: "directory", path: b.staticDir },
      title: "Host B Workspace",
    });

    const wire = await createInspectingHostWire(b.port, extraCleanup);

    const aAdmin = createHostClient(`127.0.0.1:${daemon.port}`, {
      clientId: "a-admin",
      reconnect: { enabled: false },
    });
    await aAdmin.connect();
    extraCleanup.push(() => aAdmin.close());
    const aApi = createPaseoApi(aAdmin);
    extraCleanup.push(() => aApi.dispose());
    const savedHost = await aApi.hosts.add({
      connection: `127.0.0.1:${wire.port}`,
      label: "Fleet B",
    });

    let bServerId!: string;
    await expect
      .poll(
        async () => {
          const dir = await aApi.hosts.list();
          bServerId = dir.hosts[0]?.serverId ?? "";
          return dir.hosts[0]?.status;
        },
        { timeout: 15_000 },
      )
      .toBe("online");

    // 1. Credential narrower than full link: A->B link holds owner permissions, but MCP credential
    // holds only ["daemon.read", "workspace.read"]. Routed hello forwards only credential grants.
    const { token: readToken } = await owner.createMcpServerToken({
      label: "Read only fleet",
      permissions: ["daemon.read", "workspace.read"],
    });
    const readClient = await connectMcpWithHeaders(mcpUrl, {
      Authorization: `Bearer ${readToken}`,
    });
    try {
      const listed = await readClient.callTool({
        name: "list_workspaces",
        arguments: { serverId: bServerId },
      });
      expect(listed.isError).not.toBe(true);
      expect(JSON.stringify(listed.structuredContent)).toContain(bWorkspace.id);
      expect(wire.routedHellos).toEqual([
        { sessionPermissions: ["daemon.read", "workspace.read"] },
      ]);
      await expect(
        readClient.callTool({
          name: "create_agent",
          arguments: {
            serverId: bServerId,
            workspaceId: bWorkspace.id,
            provider: "claude/claude-test",
          },
        }),
      ).rejects.toThrow("Tool create_agent not found");
    } finally {
      await readClient.close();
    }

    // 2. Link narrower than credential: reconnect physical link with only ["daemon.read", "workspace.read"]
    // while MCP credential holds ["daemon.read", "workspace.read", "workspace.write"].
    // B intersects forwarded grants with the link's authority and denies create_agent on B.
    wire.setForceLinkPermissions(["daemon.read", "workspace.read"]);
    await aApi.hosts.update(savedHost.registrationId, { enabled: false });
    await aApi.hosts.update(savedHost.registrationId, { enabled: true });
    await expect
      .poll(async () => (await aApi.hosts.list()).hosts[0]?.status, { timeout: 15_000 })
      .toBe("online");

    const { token: writeToken } = await owner.createMcpServerToken({
      label: "Write local only",
      permissions: ["daemon.read", "workspace.read", "workspace.write"],
    });
    const writeClient = await connectMcpWithHeaders(mcpUrl, {
      Authorization: `Bearer ${writeToken}`,
    });
    try {
      const readB = await writeClient.callTool({
        name: "list_workspaces",
        arguments: { serverId: bServerId },
      });
      expect(readB.isError).not.toBe(true);

      const deniedOnB = await writeClient.callTool({
        name: "create_agent",
        arguments: {
          serverId: bServerId,
          workspaceId: bWorkspace.id,
          provider: "claude/claude-test",
        },
      });
      expect(deniedOnB.isError).toBe(true);
    } finally {
      await writeClient.close();
    }
  }, 60_000);

  test("(f) refuses browser Origin, unknown hosts in OAuth mode, and unregistered redirects, and stays isolated from daemon port", async () => {
    const { token } = await owner.createMcpServerToken({
      label: "browser",
      permissions: ["daemon.read"],
    });
    const fromBrowser = await fetch(mcpUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, Origin: "https://evil.example" },
    });
    expect(fromBrowser.status).toBe(403);

    const spoofed = await rawGet(base, "/.well-known/oauth-authorization-server", {
      Host: "evil.example",
    });
    expect(spoofed.status).toBe(421);

    const forwardedSpoof = await rawGet(base, "/.well-known/oauth-authorization-server", {
      Host: new URL(base).host,
      "X-Forwarded-Host": "evil.example",
    });
    expect(JSON.parse(forwardedSpoof.body)).toMatchObject({ issuer: base });

    await owner.configureMcpServer({ publicUrl: "https://mcp.example.com" });
    const viaProxy = await rawGet(base, "/.well-known/oauth-protected-resource/mcp", {
      Host: new URL(base).host,
      "X-Forwarded-Host": "mcp.example.com",
    });
    expect(JSON.parse(viaProxy.body)).toMatchObject({
      resource: "https://mcp.example.com/mcp",
      authorization_servers: ["https://mcp.example.com"],
    });
    expect((await owner.getMcpServerStatus()).mcpUrls).toEqual([
      "https://mcp.example.com/mcp",
      mcpUrl,
    ]);

    const insecure = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://evil.example/callback"] }),
    });
    expect(insecure.status).toBe(400);

    // The listener serves nothing of the daemon's own API, and the daemon port never serves /mcp or /oauth/*.
    expect((await fetch(`${base}/api/health`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${daemon.port}/oauth/register`)).status).not.toBe(201);
    expect(
      (await fetch(`http://127.0.0.1:${daemon.port}/mcp`, { method: "POST" })).status,
    ).not.toBe(200);

    // Turning MCP Server off closes the listener and keeps the config.
    const stopped = await owner.configureMcpServer({ enabled: false });
    expect(stopped.listener.state).toBe("stopped");
    expect(stopped.mcpUrls).toEqual([]);
    await expect(fetch(mcpUrl, { method: "POST" })).rejects.toThrow();
    const restarted = await owner.configureMcpServer({ enabled: true });
    expect(restarted.listener).toMatchObject({ state: "listening", port: stopped.listener.port });
  }, 60_000);
});
