import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { connect } from "node:net";
import path from "node:path";
import { WebSocket } from "ws";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createMemoryDeviceKeyStore, generateDeviceKeypair } from "@getpaseo/client";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { expect, test } from "vitest";
import { authenticateAndResolve, finalizeAdmissionWithRefresh } from "./access-policy.js";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { hashDaemonPassword } from "../auth.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const VERSION = resolveDaemonVersion(import.meta.url);
let nextClientSeq = 1;

async function writePlugin(id: string, source: string): Promise<string> {
  const dir = await createTempDir(`paseo-${id}-`);
  await writeFile(
    path.join(dir, "paseo-plugin.json"),
    JSON.stringify({ id, requirements: { paseo: `>=${VERSION}` } }),
  );
  await writeFile(path.join(dir, "index.server.ts"), source);
  return dir;
}

async function waitFor<T>(fn: () => Promise<T> | T, predicate: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const value = await fn();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error("Timed out waiting for condition");
}

function makeClient(
  url: string,
  extra?: Partial<ConstructorParameters<typeof DaemonClient>[0]>,
): DaemonClient {
  return new DaemonClient({
    url,
    clientId: `clid_access_auth_e2e_${nextClientSeq++}`,
    appVersion: VERSION,
    reconnect: { enabled: false },
    ...extra,
  });
}

function makeOwnerClient(ownerEndpoint: string): DaemonClient {
  return makeClient("ws://localhost/ws", {
    webSocketFactory: () =>
      new WebSocket("ws://localhost/ws", {
        createConnection: () => connect(ownerEndpoint),
      }) as unknown as globalThis.WebSocket,
  });
}

test("registerAccessAuthenticator, access.admit.before narrowing, expiry eviction, break-glass IPC, and HTTP auth", async () => {
  const authDir = await writePlugin(
    "sso-auth",
    `import { defineRpc } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const events: unknown[] = [];
const getEvents = defineRpc({ name: "events", permissions: ["daemon.manage"], input: z.object({}), output: z.object({ events: z.array(z.any()) }) });
const inspectCaller = defineRpc({ name: "inspect", permissions: ["workspace.read"], input: z.object({}), output: z.object({ accountId: z.string(), permissions: z.array(z.string()), origin: z.any() }) });

export default function contribute(server: PluginServerContext) {
  server.registerAccessAuthenticator({
    id: "oidc",
    async authenticate(conn) {
      const token = conn.auth?.payload?.token ?? conn.headers?.["x-sso-token"];
      if (token === "challenge") return { type: "challenge", reason: "sso_required", message: "Sign in with SSO", action: { type: "open_url", url: "https://idp.example.com/start", label: "Sign in" } };
      if (token === "unsafe") return { type: "rejected", reason: "sso_denied", message: "Blocked", action: { type: "open_url", url: "javascript:alert(1)", label: "Bad" } };
      if (token === "alice" || token === "alice-expiring") {
        return {
          type: "authenticated",
          identity: { type: "external", provider: "tailscale", subject: "alice@example.ts.net", label: "Alice", permissions: ["daemon.read", "workspace.read", "workspace.write"] },
          ...(token === "alice-expiring"
            ? { expiresAt: new Date(Date.now() + 2_000).toISOString() }
            : {}),
          sessionMetadata: {
            ssoProvider: "tailscale",
            authTier: "a",
            ...(token === "alice-expiring" ? { expiring: true } : {}),
          },
        };
      }
      return { type: "abstain" };
    },
  });
  server.addHook("access.admit.before", async ({ request }, ctx) => {
    if (request.transport === "http" && request.sessionMetadata?.authTier === "a") {
      events.push({ hook: "http.admit.origin", origin: ctx.origin });
    }
    if (request.sessionMetadata?.authTier === "a" && ctx.account.id !== "owner") {
      // Attempting to escalate with daemon.manage MUST be ignored (monotonic intersection).
      return { type: "allow", permissions: ["daemon.read", "workspace.read", "daemon.manage"], sessionMetadata: { hookOne: true } };
    }
    if (request.authMethod === "password" || request.authMethod === "header_bearer") {
      return { type: "deny", reason: "policy_blocked", message: "Password denied by policy", action: { type: "open_url", url: "https://idp.example.com/pw-blocked" } };
    }
  });
  server.addHook("access.admit.before", async ({ request }) => {
    if (request.sessionMetadata?.hookOne === true) {
      return { type: "allow", sessionMetadata: { intraPluginChain: true } };
    }
  });
  server.addHook("access.admit.after", async (event, ctx) => { events.push({ hook: "admit.after", event, accountId: ctx.account.id, origin: ctx.origin }); });
  server.addHook("access.session.close.after", async (event, ctx) => { events.push({ hook: "close.after", event, accountId: ctx.account.id, origin: ctx.origin }); });
  server.handle(getEvents, async () => ({ events }));
  server.handle(inspectCaller, async (_input, ctx) => ({ accountId: ctx.account.id, permissions: [...ctx.account.permissions], origin: ctx.origin }));
  return () => {};
}`,
  );
  const narrowDir = await writePlugin(
    "z-narrow",
    `import type { PluginServerContext } from "@getpaseo/plugin/server";
export default function contribute(server: PluginServerContext) {
  server.addHook("access.admit.before", async ({ request }) => {
    if (request.sessionMetadata?.hookOne === true) {
      return { type: "allow", permissions: ["workspace.read", "workspace.write", "access.manage"], sessionMetadata: { hookTwo: "yes" } };
    }
  });
  return () => {};
}`,
  );

  const daemon = await createTestPaseoDaemon({
    daemonVersion: VERSION,
    pluginsEnabled: true,
    auth: { password: hashDaemonPassword("secret-password") },
    plugins: {
      "sso-auth": { source: "directory", path: authDir, enabled: true },
      "z-narrow": { source: "directory", path: narrowDir, enabled: true },
    },
  });
  const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;
  const owner = makeOwnerClient(daemon.ownerEndpoint!);
  try {
    // 1. Local ownerEndpoint IPC stays break-glass even when plugin denies password logins.
    await owner.connect();
    expect(owner.getLastServerInfoMessage()?.localCredentialAuth).toBe(true);

    // 2. Password login denied by access.admit.before with safe open_url action.
    const pwClient = makeClient(wsUrl, { password: "secret-password" });
    await expect(pwClient.connect()).rejects.toThrow();
    expect(pwClient.helloRejection).toMatchObject({
      reason: "policy_blocked",
      message: "Password denied by policy",
      action: { type: "open_url", url: "https://idp.example.com/pw-blocked" },
    });

    // 3. Challenge carries safe open_url; unsafe javascript: URL is stripped.
    const challengeClient = makeClient(wsUrl, { pluginAuth: { payload: { token: "challenge" } } });
    await expect(challengeClient.connect()).rejects.toThrow();
    expect(challengeClient.helloRejection).toMatchObject({
      reason: "sso_required",
      action: { type: "open_url", url: "https://idp.example.com/start", label: "Sign in" },
    });
    const unsafeClient = makeClient(wsUrl, { pluginAuth: { payload: { token: "unsafe" } } });
    await expect(unsafeClient.connect()).rejects.toThrow();
    expect(unsafeClient.helloRejection?.reason).toBe("sso_denied");
    expect(unsafeClient.helloRejection?.action).toBeUndefined();

    // 4. Implicit abstain falls through to built-in auth (password_required); explicit pluginAuth abstain rejects with auth_required.
    const implicitAbstainClient = makeClient(wsUrl);
    await expect(implicitAbstainClient.connect()).rejects.toThrow();
    expect(implicitAbstainClient.helloRejection?.reason).toBe("password_required");

    const abstainClient = makeClient(wsUrl, { pluginAuth: { payload: { token: "abstain" } } });
    await expect(abstainClient.connect()).rejects.toThrow();
    expect(abstainClient.helloRejection?.reason).toBe("auth_required");

    // 5. External identity auth + chained monotonic narrowing + sessionMetadata on ctx.origin.
    const alice = makeClient(wsUrl, { pluginAuth: { payload: { token: "alice" } } });
    await alice.connect();
    const inspected = (await alice.invokePluginRpc("sso-auth", "inspect", {})) as {
      permissions: string[];
      origin: { sessionMetadata?: Record<string, unknown> };
    };
    expect(inspected.permissions).toEqual(["workspace.read"]);
    expect(inspected.origin.sessionMetadata).toMatchObject({
      ssoProvider: "tailscale",
      hookOne: true,
      intraPluginChain: true,
      hookTwo: "yes",
    });
    await alice.close();

    // 5b. Device-enabled client still invokes the plugin authenticator.
    const aliceDevice = makeClient(wsUrl, {
      deviceKeyStore: createMemoryDeviceKeyStore(generateDeviceKeypair()),
      pluginAuth: { payload: { token: "alice" } },
    });
    await aliceDevice.connect();
    const deviceInspected = (await aliceDevice.invokePluginRpc("sso-auth", "inspect", {})) as {
      permissions: string[];
      origin: { sessionMetadata?: Record<string, unknown> };
    };
    expect(deviceInspected.permissions).toEqual(["workspace.read"]);
    expect(deviceInspected.origin.sessionMetadata?.ssoProvider).toBe("tailscale");
    await aliceDevice.close();

    // 6. Live expiresAt eviction emits access.session.close.after matching the admitted sessionId from admit.after.
    const expiring = makeClient(wsUrl, { pluginAuth: { payload: { token: "alice-expiring" } } });
    await expiring.connect();
    await waitFor(
      async () =>
        (
          (await owner.invokePluginRpc("sso-auth", "events", {})) as {
            events: Array<{
              hook: string;
              event: { reason?: string; outcome?: string; sessionId?: string };
              origin?: { sessionId?: string; sessionMetadata?: { expiring?: boolean } };
            }>;
          }
        ).events,
      (rows) => {
        const admitted = rows.find(
          (r) =>
            r.hook === "admit.after" &&
            r.event.outcome === "admitted" &&
            r.origin?.sessionMetadata?.expiring === true,
        );
        const expiringSessionId = admitted?.event.sessionId;
        return (
          typeof expiringSessionId === "string" &&
          rows.some(
            (r) =>
              r.hook === "close.after" &&
              r.event.reason === "evicted" &&
              r.event.sessionId === expiringSessionId,
          ) &&
          rows.some(
            (r) =>
              r.hook === "admit.after" &&
              r.event.outcome === "rejected" &&
              r.event.reason === "policy_blocked",
          )
        );
      },
    );
    await expiring.close();

    // 7. HTTP transport invokes the same authenticator.
    expect(
      (
        await fetch(`http://127.0.0.1:${daemon.port}/api/status`, {
          headers: { "x-sso-token": "alice" },
        })
      ).status,
    ).toBe(200);
    const afterHttpEvents = (
      (await owner.invokePluginRpc("sso-auth", "events", {})) as {
        events: Array<{ hook: string; origin?: { sessionMetadata?: Record<string, unknown> } }>;
      }
    ).events;
    expect(
      afterHttpEvents.some(
        (e) =>
          e.hook === "http.admit.origin" && e.origin?.sessionMetadata?.ssoProvider === "tailscale",
      ),
    ).toBe(true);
    const challengeRes = await fetch(`http://127.0.0.1:${daemon.port}/api/status`, {
      headers: { "x-sso-token": "challenge" },
    });
    expect(challengeRes.status).toBe(401);
    expect(await challengeRes.json()).toMatchObject({
      action: { type: "open_url", url: "https://idp.example.com/start" },
    });
    // Verify daemon strips unsafe javascript: URL before any SDK normalization.
    const unsafeRes = await fetch(`http://127.0.0.1:${daemon.port}/api/status`, {
      headers: { "x-sso-token": "unsafe" },
    });
    expect(unsafeRes.status).toBe(403);
    const unsafeBody = (await unsafeRes.json()) as { error?: string; action?: unknown };
    expect(unsafeBody.action).toBeUndefined();
  } finally {
    await owner.close();
    await daemon.close();
  }
}, 60_000);

test("required vs optional plugin errors and coarse blocking policy hooks", async () => {
  const workspaceDir = await createTempDir("paseo-policy-ws-");
  const gateDir = await writePlugin(
    "gates",
    `import { defineRpc } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const state = { blockPolicy: true, blockInvite: true, blockMessage: true, permMode: "deny" as "deny" | "allow" | "pass" };
const seen: unknown[] = [];
const configure = defineRpc({ name: "configure", permissions: ["daemon.manage"], input: z.object({ blockPolicy: z.boolean().optional(), blockInvite: z.boolean().optional(), blockMessage: z.boolean().optional(), permMode: z.enum(["deny", "allow", "pass"]).optional() }), output: z.object({ ok: z.boolean() }) });
const getSeen = defineRpc({ name: "seen", permissions: ["daemon.manage"], input: z.object({}), output: z.object({ seen: z.array(z.any()) }) });

export default function contribute(server: PluginServerContext) {
  server.addHook("access.policy.before", async ({ request }, ctx) => { seen.push({ hook: "policy", request, accountId: ctx.account.id }); if (state.blockPolicy) return { type: "deny", message: "policy locked" }; });
  server.addHook("access.invitation.before", async ({ request }, ctx) => { seen.push({ hook: "invite", request, accountId: ctx.account.id }); if (state.blockInvite) return { type: "deny", message: "invites locked" }; });
  server.addHook("agent.message.before", async ({ request }, ctx) => { seen.push({ hook: "message", text: request.text, accountId: ctx.account.id }); if (state.blockMessage) return { type: "deny", message: "prompt blocked" }; });
  server.addHook("agent.permission.before", async ({ request }, ctx) => {
    seen.push({ hook: "permission", requestId: request.id, accountId: ctx.account.id });
    if (state.permMode === "deny") return { type: "deny", message: "tool blocked" };
    if (state.permMode === "allow") return { type: "allow" };
  });
  server.handle(configure, async (input) => { Object.assign(state, input); return { ok: true }; });
  server.handle(getSeen, async () => ({ seen }));
  return () => {};
}`,
  );
  const optErrDir = await writePlugin(
    "opt-err",
    `import { defineRpc } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
const attempts = { auth: 0, admit: 0 };
const getAttempts = defineRpc({ name: "attempts", permissions: ["daemon.manage"], input: z.object({}), output: z.object({ auth: z.number(), admit: z.number() }) });
export default function contribute(server: PluginServerContext) {
  server.registerAccessAuthenticator({ id: "boom", async authenticate() { attempts.auth += 1; throw new Error("optional boom"); } });
  server.addHook("access.admit.before", async () => { attempts.admit += 1; throw new Error("optional admit boom"); });
  server.handle(getAttempts, async () => ({ ...attempts }));
  return () => {};
}`,
  );

  const daemon = await createTestPaseoDaemon({
    daemonVersion: VERSION,
    pluginsEnabled: true,
    agentClients: { claude: createTestAgentClient("claude") },
    plugins: {
      gates: { source: "directory", path: gateDir, enabled: true },
      "opt-err": { source: "directory", path: optErrDir, enabled: true },
    },
  });
  const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;
  const owner = makeOwnerClient(daemon.ownerEndpoint!);
  try {
    // Optional plugin errors run and do not block admission.
    await owner.connect();
    const remote = makeClient(wsUrl);
    await remote.connect();
    const attempts = (await owner.invokePluginRpc("opt-err", "attempts", {})) as {
      auth: number;
      admit: number;
    };
    expect(attempts.auth).toBeGreaterThanOrEqual(1);
    expect(attempts.admit).toBeGreaterThanOrEqual(1);
    await remote.close();

    // access.policy.before blocks and then allows.
    await expect(owner.setAccessPolicy({ mode: "protected" })).rejects.toThrow(/policy locked/);
    await owner.invokePluginRpc("gates", "configure", { blockPolicy: false });
    await owner.setAccessPolicy({ mode: "protected" });

    // access.invitation.before blocks create and redeem without burning the invite.
    await expect(
      owner.createAccessInvitation({
        targetKind: "new_account",
        targetLabel: "Bob",
        targetPermissions: ["workspace.read"],
      }),
    ).rejects.toThrow(/invites locked/);
    await owner.invokePluginRpc("gates", "configure", { blockInvite: false });
    const created = await owner.createAccessInvitation({
      targetKind: "new_account",
      targetLabel: "Bob",
      targetPermissions: ["workspace.read", "workspace.write"],
    });
    await owner.invokePluginRpc("gates", "configure", { blockInvite: true });
    const bobKey = generateDeviceKeypair();
    const bobBlocked = makeClient(wsUrl, {
      deviceKeyStore: createMemoryDeviceKeyStore(bobKey),
      invite: created.token,
      capabilities: { [CLIENT_CAPS.deviceAuth]: true, [CLIENT_CAPS.evolvableHelloRejection]: true },
    });
    await expect(bobBlocked.connect()).rejects.toThrow();
    expect(bobBlocked.helloRejection?.message).toMatch(/invites locked/);
    await owner.invokePluginRpc("gates", "configure", { blockInvite: false });
    const bob = makeClient(wsUrl, {
      deviceKeyStore: createMemoryDeviceKeyStore(bobKey),
      invite: created.token,
    });
    await bob.connect();
    await bob.close();

    // agent.message.before blocks text and image-only createAgent({ initialPrompt }) and sendAgentMessage, then allows.
    await expect(
      owner.createAgent({ provider: "claude", cwd: workspaceDir, initialPrompt: "hi" }),
    ).rejects.toThrow(/prompt blocked/);
    await expect(
      owner.createAgent({
        provider: "claude",
        cwd: workspaceDir,
        images: [{ mimeType: "image/png", data: "c2NyZWVuc2hvdA==" }],
      }),
    ).rejects.toThrow(/prompt blocked/);
    const agent = await owner.createAgent({ provider: "claude", cwd: workspaceDir });
    await expect(owner.sendAgentMessage(agent.id, "hi")).rejects.toThrow(/prompt blocked/);
    await owner.invokePluginRpc("gates", "configure", { blockMessage: false });
    await owner.sendAgentMessage(agent.id, "hi");
    await owner.waitForFinish(agent.id, 10_000);

    await owner.sendAgentMessage(
      agent.id,
      'create a file named "perm-deny.txt" with the content "no"',
    );
    await owner.waitForFinish(agent.id, 10_000);
    expect(existsSync(path.join(workspaceDir, "perm-deny.txt"))).toBe(false);

    await owner.invokePluginRpc("gates", "configure", { permMode: "allow" });
    await owner.sendAgentMessage(
      agent.id,
      'create a file named "perm-allow.txt" with the content "yes"',
    );
    await owner.waitForFinish(agent.id, 10_000);
    expect(existsSync(path.join(workspaceDir, "perm-allow.txt"))).toBe(true);

    const permissionEvents = owner.observeEvents(["agent_permission_request"]);
    await permissionEvents.ready;
    const publishedPermissions: Array<{ agentId: string; requestId: string }> = [];
    const unsubscribePermissions = owner.on("agent_permission_request", (event) => {
      if (event.type === "agent_permission_request") {
        publishedPermissions.push({
          agentId: event.payload.agentId,
          requestId: event.payload.request.id,
        });
      }
    });
    try {
      await owner.invokePluginRpc("gates", "configure", { permMode: "pass" });
      await owner.sendAgentMessage(
        agent.id,
        'create a file named "perm-pass.txt" with the content "ask"',
      );
      const published = await waitFor(
        () => publishedPermissions.find((entry) => entry.agentId === agent.id),
        (entry) => entry !== undefined,
      );
      await owner.respondToPermission(agent.id, published!.requestId, { behavior: "allow" });
      await owner.waitForFinish(agent.id, 10_000);
      expect(existsSync(path.join(workspaceDir, "perm-pass.txt"))).toBe(true);
    } finally {
      unsubscribePermissions();
      await permissionEvents.release();
    }

    const seen = (
      (await owner.invokePluginRpc("gates", "seen", {})) as {
        seen: Array<{ hook: string; accountId: string; requestId?: string }>;
      }
    ).seen;

    expect(seen.some((s) => s.hook === "message" && s.accountId === "owner")).toBe(true);
    expect(
      seen.some(
        (s) =>
          s.hook === "policy" &&
          s.accountId === "owner" &&
          (s as { request?: { mode?: string; relayRequiresAuth?: boolean } }).request?.mode ===
            "protected" &&
          (s as { request?: { relayRequiresAuth?: boolean } }).request?.relayRequiresAuth === true,
      ),
    ).toBe(true);
    expect(
      seen.filter((s) => s.hook === "permission" && s.accountId === "owner").length,
    ).toBeGreaterThanOrEqual(3);
  } finally {
    await owner.close();
    await daemon.close();
  }
}, 60_000);

test("required plugin errors fail closed without leaking exception details while owner IPC stays break-glass", async () => {
  const reqErrDir = await writePlugin(
    "req-err",
    `import type { PluginServerContext } from "@getpaseo/plugin/server";
export default function contribute(server: PluginServerContext) {
  server.addHook("access.admit.before", async () => { throw new Error("internal-secret-url"); });
  return () => {};
}`,
  );
  const reqDaemon = await createTestPaseoDaemon({
    daemonVersion: VERSION,
    pluginsEnabled: true,
    plugins: { "req-err": { source: "directory", path: reqErrDir, enabled: true, required: true } },
  });
  try {
    const blocked = makeClient(`ws://127.0.0.1:${reqDaemon.port}/ws`);
    await expect(blocked.connect()).rejects.toThrow();
    expect(blocked.helloRejection?.message).toBe("Required access admission hook failed");
    expect(blocked.helloRejection?.message).not.toContain("internal-secret-url");
    const breakGlass = makeOwnerClient(reqDaemon.ownerEndpoint!);
    await breakGlass.connect();
    await breakGlass.close();
  } finally {
    await reqDaemon.close();
  }
}, 60_000);

test("open daemon with unenrolled device client runs registerAccessAuthenticator and preserves custom refusal message", async () => {
  const openAuthDir = await writePlugin(
    "open-sso",
    `import { defineRpc } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
let mode: "challenge" | "auth" = "challenge";
class OpenSsoAuthenticator {
  readonly id = "open-sso";
  async authenticate() {
    if (mode === "challenge") {
      return { type: "challenge", message: "Sign in with Acme SSO", action: { type: "open_url", url: "https://idp.example.com/acme", label: "Sign in with Acme SSO" } };
    }
    return {
      type: "authenticated",
      identity: { type: "external", provider: "oidc", subject: "carol@example.com", label: "Carol", permissions: ["workspace.read"] },
    };
  }
}
const setMode = defineRpc({ name: "set_mode", permissions: ["daemon.manage"], input: z.object({ mode: z.enum(["challenge", "auth"]) }), output: z.object({ ok: z.boolean() }) });
const who = defineRpc({ name: "who", permissions: ["workspace.read"], input: z.object({}), output: z.object({ accountId: z.string() }) });
export default function contribute(server: PluginServerContext) {
  server.registerAccessAuthenticator(new OpenSsoAuthenticator());
  server.handle(setMode, async (input) => { mode = input.mode; return { ok: true }; });
  server.handle(who, async (_input, ctx) => ({ accountId: ctx.account.id }));
  return () => {};
}`,
  );
  const openDaemon = await createTestPaseoDaemon({
    daemonVersion: VERSION,
    pluginsEnabled: true,
    plugins: { "open-sso": { source: "directory", path: openAuthDir, enabled: true } },
  });
  const openOwner = makeOwnerClient(openDaemon.ownerEndpoint!);
  try {
    await openOwner.connect();
    const challenged = makeClient(`ws://127.0.0.1:${openDaemon.port}/ws`, {
      deviceKeyStore: createMemoryDeviceKeyStore(generateDeviceKeypair()),
    });
    await expect(challenged.connect()).rejects.toThrow();
    expect(challenged.helloRejection).toMatchObject({
      reason: "plugin_auth_required",
      message: "Sign in with Acme SSO",
      action: { type: "open_url", url: "https://idp.example.com/acme" },
    });

    await openOwner.invokePluginRpc("open-sso", "set_mode", { mode: "auth" });
    const carol = makeClient(`ws://127.0.0.1:${openDaemon.port}/ws`, {
      deviceKeyStore: createMemoryDeviceKeyStore(generateDeviceKeypair()),
    });
    await carol.connect();
    const who = (await carol.invokePluginRpc("open-sso", "who", {})) as { accountId: string };
    expect(who.accountId).not.toBe("owner");
    await carol.close();
  } finally {
    await openOwner.close();
    await openDaemon.close();
  }
}, 60_000);

test("authenticateAndResolve rejects expired sign-ins before calling resolveIdentity", async () => {
  let resolveCalls = 0;
  const result = await authenticateAndResolve({
    connection: { transport: "direct", peer: "external" },
    authenticate: async () => ({
      type: "authenticated",
      identity: {
        type: "external",
        provider: "oidc",
        subject: "expired@example.com",
        permissions: ["workspace.read"],
      },
      expiresAt: new Date(1_000).toISOString(),
    }),
    resolveIdentity: () => {
      resolveCalls += 1;
      return {
        kind: "admitted",
        admission: { principalId: "acct_1", permissions: ["workspace.read"] },
      };
    },
    now: 2_000,
  });
  expect(result).toMatchObject({ kind: "rejected", status: 401, reason: "plugin_auth_required" });
  expect(resolveCalls).toBe(0);
});

test("finalizeAdmissionWithRefresh preserves authenticator ceiling across hook narrowing and grant refresh", () => {
  const seenCeilings: Array<readonly string[] | undefined> = [];
  const finalized = finalizeAdmissionWithRefresh({
    combined: { kind: "allow", permissions: ["workspace.read"] },
    basePermissionCeiling: ["workspace.read", "daemon.read"],
    accountId: "acct_1",
    authMethod: "plugin",
    refresh: ({ permissionCeiling }) => {
      seenCeilings.push(permissionCeiling);
      return {
        kind: "admitted",
        permissions: (permissionCeiling ?? []).filter((p) => p === "workspace.read"),
      };
    },
  });
  expect(seenCeilings).toEqual([["workspace.read", "daemon.read"]]);
  expect(finalized).toMatchObject({
    kind: "admitted",
    permissionCeiling: ["workspace.read", "daemon.read"],
    permissions: ["workspace.read"],
  });
});
