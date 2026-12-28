import { existsSync } from "node:fs";
import path from "node:path";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createMemoryDeviceKeyStore, generateDeviceKeypair } from "@getpaseo/client";
import { createFileDeviceKeyStore } from "@getpaseo/client/node";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { afterAll, afterEach, expect, test } from "vitest";
import { hashDaemonPassword } from "../auth.js";
import { authenticateAndResolve, finalizeAdmissionWithRefresh } from "./access-policy.js";
import { createDeviceKey, type Credentials, type Route } from "../test-utils/admission-client.js";
import { createAdmissionHosts, createCountingPassword } from "../test-utils/admission-host.js";
import { createTempDir } from "../../test-utils/temp-dir.js";
import {
  makeOwnerIpcClient,
  makeTestDaemonClient,
  waitForCondition,
  writeTestPlugin,
} from "./test-fixtures/access-e2e-harness.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { gate } from "../test-utils/gate.js";

const VERSION = resolveDaemonVersion(import.meta.url);
const writePlugin = (id: string, source: string) => writeTestPlugin(id, VERSION, source);
const waitFor = waitForCondition;
const makeClient = (url: string, extra?: Partial<ConstructorParameters<typeof DaemonClient>[0]>) =>
  makeTestDaemonClient(url, VERSION, "clid_access_auth_e2e", extra);
const makeOwnerClient = (ownerEndpoint: string) =>
  makeOwnerIpcClient(ownerEndpoint, VERSION, "clid_access_auth_e2e");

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

/**
 * An authenticator that answers as it was last told to, and notes what it was shown. The plugin
 * also notes the sign-in method its admission hook is told.
 */
const SWITCHABLE_AUTHENTICATOR = `import { defineRpc } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const answer = defineRpc({ name: "answer", permissions: ["daemon.manage"], input: z.object({ verdict: z.string() }), output: z.object({ asked: z.array(z.string()), methods: z.array(z.string()) }) });

export default function contribute(server: PluginServerContext) {
  let verdict = "abstain";
  let asked: string[] = [];
  let methods: string[] = [];
  server.addHook("access.admit.before", async ({ request }) => { methods.push(request.authMethod); });
  server.registerAccessAuthenticator({
    id: "gate",
    async authenticate(conn) {
      const carriers = ["authorization", "sec-websocket-protocol"].filter((name) => /bearer/i.test(conn.headers?.[name] ?? ""));
      asked.push(["asked", ...carriers].join(" + "));
      if (verdict === "reject") return { type: "rejected", reason: "sso_denied" };
      if (verdict === "challenge") return { type: "challenge", reason: "sso_required" };
      if (verdict === "another account") {
        return { type: "authenticated", identity: { type: "external", provider: "sso", subject: "bob", label: "Bob", permissions: ["workspace.read"] } };
      }
      return { type: "abstain" };
    },
  });
  // Sets the next answer and returns what the plugin saw since the last call.
  server.handle(answer, async (input) => {
    const seen = { asked, methods };
    asked = [];
    methods = [];
    verdict = input.verdict;
    return seen;
  });
  return () => {};
}`;

const HOST_PASSWORD = "correct-password";
const JUNK = "junk-password";

const GATED_HOSTS = {
  password: { password: true, accessControl: false },
  "password and access control on": { password: true, accessControl: true },
  "access control on, no password": { password: false, accessControl: true },
  open: { password: false, accessControl: false },
} as const;

type GatedHost = keyof typeof GATED_HOSTS;

const gatedHosts = createAdmissionHosts();
afterEach(() => gatedHosts.stopAll());
afterAll(() => gatedHosts.dispose());

/** A host with the switchable authenticator and one device that holds a saved sign-in. */
async function startGatedHost(
  kind: GatedHost,
  { auth, counted } = createCountingPassword(HOST_PASSWORD),
) {
  const settings = GATED_HOSTS[kind];
  const pluginDir = await writePlugin("gate", SWITCHABLE_AUTHENTICATOR);
  const host = await gatedHosts.startEmpty({
    auth: settings.password ? auth : undefined,
    plugins: { daemonVersion: VERSION, directories: { gate: pluginDir } },
  });
  const owner = await host.operator();
  if (settings.accessControl) {
    await owner.setAccessPolicy({ mode: "protected" });
  }

  async function invite(label: string): Promise<string> {
    const invitation = await owner.createAccessInvitation({
      targetKind: "new_account",
      targetLabel: label,
      targetPermissions: ["daemon.read"],
    });
    return invitation.token;
  }

  const key = createDeviceKey();
  const enrolment = await host.connect("direct", { key, invite: await invite("Teammate") });
  enrolment.close();

  async function answer(verdict: string) {
    return (await owner.invokePluginRpc("gate", "answer", { verdict })) as {
      asked: string[];
      methods: string[];
    };
  }

  return {
    serverId: host.serverId,
    port: host.port,
    connect: host.connect,
    admissionOutcome: host.admissionOutcome,
    invite,
    answer,
    /** Changes the host password from the local socket, or removes it with `null`. */
    async setPassword(password: string | null) {
      await owner.setDaemonPassword({ password });
    },
    async accountLabels() {
      const { accounts } = await owner.listAccessAccounts();
      return accounts.map((account) => account.label).sort();
    },
    /** How the host answers the signed-in device, what the authenticator saw, and how many
     * passwords were compared. */
    async signIn(verdict: string, route: Route, brings: Credentials) {
      await answer(verdict);
      counted.comparisons = 0;
      const outcome = await host.admissionOutcome(route, { key, ...brings });
      const { asked } = await answer("abstain");
      return { outcome, asked, checks: counted.comparisons };
    },
    /** The sign-in method the admission hook is told for a connection that brings this. */
    async methodsTold(route: Route, brings: Credentials) {
      await answer("abstain");
      await host.admissionOutcome(route, brings);
      return (await answer("abstain")).methods;
    },
  };
}

const SAVED_SIGN_IN = "Teammate permissions(daemon.read) + device credential";
const AS_BOB = "Bob permissions(workspace.read)";
const DENIED_BY_PLUGIN = "refused sso_denied [], closed 4401 Connection refused";
const TOO_MANY_ATTEMPTS = "closed 1013 Too many password attempts";
const CHALLENGED_BY_PLUGIN = "refused sso_required [], closed 4401 Connection refused";

const JUNK_PASSWORDS: Array<{ sent: string; route: Route; brings: Credentials }> = [
  { sent: "on the upgrade only", route: "direct", brings: { upgradePassword: JUNK } },
  { sent: "on the upgrade and in hello", route: "direct", brings: { password: JUNK } },
  { sent: "in hello only", route: "relay", brings: { password: JUNK } },
];

test.each([
  { kind: "password" as const, checks: 1 },
  { kind: "access control on, no password" as const, checks: 0 },
])(
  "a junk password does not take a saved sign-in past the authenticator: $kind host",
  async ({ kind, checks }) => {
    const host = await startGatedHost(kind);
    const results = [];
    for (const { sent, route, brings } of JUNK_PASSWORDS) {
      results.push({
        sent,
        rejecting: await host.signIn("reject", route, brings),
        challenging: await host.signIn("challenge", route, brings),
        "signing in as another account": await host.signIn("another account", route, brings),
        abstaining: await host.signIn("abstain", route, brings),
      });
    }

    const asked = ["asked"];
    expect(results).toEqual(
      JUNK_PASSWORDS.map(({ sent }) => ({
        sent,
        rejecting: { outcome: DENIED_BY_PLUGIN, asked, checks },
        challenging: { outcome: CHALLENGED_BY_PLUGIN, asked, checks },
        "signing in as another account": { outcome: AS_BOB, asked, checks },
        abstaining: { outcome: SAVED_SIGN_IN, asked, checks },
      })),
    );
    // Sending nothing is what a junk password may never beat.
    expect(await host.signIn("reject", "relay", {})).toEqual({
      outcome: DENIED_BY_PLUGIN,
      asked,
      checks: 0,
    });
  },
  60_000,
);

test("the authenticator is not asked about a device that sent the host password", async () => {
  const host = await startGatedHost("password");
  const right = HOST_PASSWORD;
  const notAsked = { outcome: SAVED_SIGN_IN, asked: [] };

  // First valid login runs one slow comparison and warms the verified-password fast path.
  expect(await host.signIn("reject", "relay", { password: right })).toEqual({
    ...notAsked,
    checks: 1,
  });
  expect(await host.signIn("reject", "direct", { password: right })).toEqual({
    ...notAsked,
    checks: 0,
  });
  expect(await host.signIn("reject", "direct", { upgradePassword: right })).toEqual({
    ...notAsked,
    checks: 0,
  });
  expect(await host.signIn("reject", "direct", { upgradePassword: right, pluginAuth: {} })).toEqual(
    { ...notAsked, checks: 0 },
  );
  // A right password counts wherever it was sent, whatever the other one is (JUNK runs 1 slow compare, right hits fast path).
  expect(await host.signIn("reject", "direct", { upgradePassword: right, password: JUNK })).toEqual(
    { ...notAsked, checks: 1 },
  );
}, 60_000);

test("an admission hook is told where the host password was sent", async () => {
  const host = await startGatedHost("password");
  const onOpen = { upgradePassword: HOST_PASSWORD };
  const inHello = { password: HOST_PASSWORD, upgradePassword: null };
  const inBoth = { password: HOST_PASSWORD };
  const newDevice = () => ({ key: createDeviceKey() });

  expect({
    "on open": await host.methodsTold("direct", onOpen),
    "in hello": await host.methodsTold("direct", inHello),
    "in hello over the relay": await host.methodsTold("relay", inHello),
    "in both": await host.methodsTold("direct", inBoth),
    "on open, new device": await host.methodsTold("direct", { ...onOpen, ...newDevice() }),
    "in hello, new device": await host.methodsTold("direct", { ...inHello, ...newDevice() }),
    "in both, new device": await host.methodsTold("direct", { ...inBoth, ...newDevice() }),
  }).toEqual({
    "on open": ["header_bearer"],
    "in hello": ["password"],
    "in hello over the relay": ["password"],
    // Released clients without a device key send it in both places.
    "in both": ["header_bearer"],
    "on open, new device": ["header_bearer"],
    "in hello, new device": ["password"],
    // Only the password in hello saves a sign-in for the device.
    "in both, new device": ["password"],
  });
}, 60_000);

test("a plugin credential beside a junk password is answered by the authenticator", async () => {
  const host = await startGatedHost("password");
  const brings = { upgradePassword: JUNK, pluginAuth: { token: "anything" } };
  const asked = ["asked"];

  expect(await host.signIn("reject", "direct", brings)).toMatchObject({
    outcome: DENIED_BY_PLUGIN,
    asked,
  });
  // No authenticator accepted the credential, which refuses a device that sent no password too.
  expect(await host.signIn("abstain", "direct", brings)).toMatchObject({
    outcome:
      "refused auth_required [password, device_auth, invite], closed 4401 Authentication required",
    asked,
  });
  expect(await host.signIn("another account", "direct", brings)).toMatchObject({
    outcome: AS_BOB,
    asked,
  });
}, 60_000);

test("with the password queue full, a device that sent a password is refused before the authenticator is asked", async () => {
  const busy = gate();
  const host = await startGatedHost(
    "password",
    createCountingPassword(HOST_PASSWORD, {
      limiter: { maxConcurrent: 1, maxQueued: 0 },
      beforeCompare: async (candidate) => {
        if (candidate === JUNK) await busy.pass();
      },
    }),
  );
  // Holds the only comparison slot, so no password below can be checked.
  const holder = host.connect("relay", { password: JUNK });
  try {
    await busy.enteredDuring(holder.then((connection) => connection.outcome));
    const accountsBefore = await host.accountLabels();
    const results = [];
    for (const route of ["direct", "relay"] as const) {
      for (const verdict of ["abstain", "reject", "challenge", "another account"]) {
        const { outcome, asked } = await host.signIn(verdict, route, { password: HOST_PASSWORD });
        results.push({ route, verdict, outcome, asked });
      }
    }

    expect(results).toEqual(
      results.map(({ route, verdict }) => ({
        route,
        verdict,
        outcome: TOO_MANY_ATTEMPTS,
        asked: [],
      })),
    );
    expect(await host.accountLabels()).toEqual(accountsBefore);
    // A device that sent no password has nothing to check, so the authenticator answers it.
    expect(await host.signIn("abstain", "relay", {})).toMatchObject({
      outcome: SAVED_SIGN_IN,
      asked: ["asked"],
    });
  } finally {
    busy.release();
    (await holder).close();
  }
}, 60_000);

test.each([
  { change: "changes", nextPassword: "next-password", checks: 1 },
  { change: "is removed", nextPassword: null, checks: 0 },
])(
  "asks the authenticator when the host password $change before the device has signed",
  async ({ nextPassword, checks }) => {
    const host = await startGatedHost("password and access control on");
    const accountsBefore = await host.accountLabels();
    const results = [];
    // "another account" goes last: it is the one answer that stores an account.
    for (const verdict of ["reject", "challenge", "abstain", "another account"]) {
      for (const route of ["direct", "relay"] as const) {
        for (const device of ["signed in", "new"]) {
          const proof = gate();
          const newKey = device === "new" ? createDeviceKey() : null;
          const signIn = host.signIn(verdict, route, {
            password: HOST_PASSWORD,
            ...(newKey ? { key: newKey } : {}),
            beforeProof: () => proof.pass(),
          });
          await proof.enteredDuring(signIn);
          await host.setPassword(nextPassword);
          proof.release();
          const result = await signIn;
          await host.setPassword(HOST_PASSWORD);
          // Whether the host stored a sign-in for the new device's key.
          const stored = newKey
            ? await host.admissionOutcome(route, { key: newKey })
            : "not asked about";
          results.push({ verdict, route, device, ...result, stored });
        }
      }
      if (verdict === "abstain") {
        expect(await host.accountLabels()).toEqual(accountsBefore);
      }
    }

    // What the host answers without the authenticator: the saved sign-in, then the password rules.
    const abstained = {
      "signed in": SAVED_SIGN_IN,
      new:
        nextPassword === null
          ? "refused auth_required [device_auth, invite], closed 4401 Authentication required"
          : "refused incorrect_password [password], closed 4401 Incorrect password",
    };
    const expected: Record<string, (device: "signed in" | "new") => string> = {
      reject: () => DENIED_BY_PLUGIN,
      challenge: () => CHALLENGED_BY_PLUGIN,
      abstain: (device) => abstained[device],
      "another account": () => AS_BOB,
    };
    expect(results).toEqual(
      results.map(({ verdict, route, device }) => ({
        verdict,
        route,
        device,
        outcome: expected[verdict](device as "signed in" | "new"),
        asked: ["asked"],
        checks,
        stored:
          device === "new"
            ? "refused password_required [password], closed 4401 Password required"
            : "not asked about",
      })),
    );
  },
  60_000,
);

/** The current client on its own key files, already signed in to `host` by invitation. */
async function signInCurrentClient(host: Awaited<ReturnType<typeof startGatedHost>>) {
  const keys = createFileDeviceKeyStore({ paseoHome: await createTempDir("paseo-client-") });

  /** Connects, disconnects, and returns the account the host let the client in as. */
  async function connectAs(
    brings: Partial<ConstructorParameters<typeof DaemonClient>[0]>,
  ): Promise<string | undefined> {
    const url = `ws://127.0.0.1:${host.port}/ws`;
    const client = makeTestDaemonClient(url, VERSION, "cid_saved_key", {
      deviceKeyStore: keys,
      ...brings,
    });
    try {
      await client.connect();
      return client.getLastServerInfoMessage()?.currentAccount?.label;
    } finally {
      await client.close();
    }
  }

  await connectAs({ invite: await host.invite("Laptop"), deviceAuthMode: "enroll" });
  return {
    connectAs,
    savedKey: async () => (await keys.perDaemon.getKeypair(host.serverId))?.publicKeyB64,
  };
}

test.each([
  { sends: "only its key", brings: {} },
  { sends: "a plugin credential", brings: { pluginAuth: { payload: {} } } },
  { sends: "an old host password", brings: { password: JUNK } },
  {
    sends: "a mistyped host password",
    brings: { password: JUNK, deviceAuthMode: "enroll" as const },
  },
])(
  "a client that sends $sends keeps its saved sign-in when the authenticator names another account",
  async ({ brings }) => {
    const host = await startGatedHost("password");
    const client = await signInCurrentClient(host);
    const saved = await client.savedKey();
    expect(saved).toEqual(expect.any(String));

    await host.answer("another account");
    expect(await client.connectAs(brings)).toBe("Bob");
    expect(await client.savedKey()).toBe(saved);

    await host.answer("abstain");
    expect(await client.connectAs({})).toBe("Laptop");
  },
  60_000,
);

test("an invitation the authenticator leaves unused does not cost the client its saved sign-in", async () => {
  const host = await startGatedHost("password");
  const client = await signInCurrentClient(host);
  const saved = await client.savedKey();
  expect(saved).toEqual(expect.any(String));
  const invite = await host.invite("Invitee");

  await host.answer("another account");
  expect(
    await client.connectAs({ invite, pluginAuth: { payload: {} }, deviceAuthMode: "enroll" }),
  ).toBe("Bob");
  expect(await client.savedKey()).toBe(saved);

  await host.answer("abstain");
  expect(await client.connectAs({})).toBe("Laptop");
  expect(await host.admissionOutcome("direct", { key: createDeviceKey(), invite })).toBe(
    "Invitee permissions(daemon.read) + device credential",
  );
}, 60_000);

test("an open host still shows the authenticator the upgrade's Authorization header", async () => {
  const host = await startGatedHost("open");
  expect(await host.signIn("abstain", "direct", { upgradePassword: JUNK })).toEqual({
    outcome: SAVED_SIGN_IN,
    asked: ["asked + authorization + sec-websocket-protocol"],
    checks: 0,
  });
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
