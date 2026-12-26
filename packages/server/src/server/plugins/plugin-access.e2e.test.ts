import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  createMemoryDeviceKeyStore,
  createPaseoApi,
  createPaseoClient,
  generateDeviceKeypair,
} from "@getpaseo/client";
import { DAEMON_PERMISSIONS } from "@getpaseo/protocol/daemon-permissions";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { expect, test } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { gate } from "../test-utils/gate.js";
import { createTestAgentClient, createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { BuiltinPluginLoader } from "./builtin/index.js";
import {
  createImportableAgentClient,
  makeTestDaemonClient,
  writeTestPlugin,
} from "./test-fixtures/access-e2e-harness.js";
import { probeAgentControl } from "./test-fixtures/agent-control-probe.js";
import { createAttentionLog } from "./test-fixtures/attention-log.js";
import { probeProjectImportUsage } from "./test-fixtures/project-import-usage-probe.js";
import { probeScheduleAccess } from "./test-fixtures/schedule-access-probe.js";

interface AuditRecord {
  hook: string;
  event: Record<string, unknown>;
  account: { id: string; service: boolean; label: string; permissions: string[] };
  origin: { sessionId?: string; transport?: string };
}

/**
 * A client with its own device key. It never reconnects, so a socket the daemon closes stays
 * closed for the assertions that follow.
 */
function makeDeviceClient(input: {
  url: string;
  version: string;
  invite?: string;
  password?: string;
}): DaemonClient {
  const { url, version, ...credentials } = input;
  return makeTestDaemonClient(url, version, "clid_access_e2e", {
    ...credentials,
    deviceKeyStore: createMemoryDeviceKeyStore(generateDeviceKeypair()),
    capabilities: { [CLIENT_CAPS.deviceAuth]: true, [CLIENT_CAPS.evolvableHelloRejection]: true },
  });
}

test("enforces caller-scoped ctx.paseo, per-RPC permissions, service server.paseo, and access.*.after audit hooks", async () => {
  const pluginDirectory = await createTempDir("paseo-access-plugin-");
  const workspaceDirectory = await createTempDir("paseo-access-workspace-");
  const version = resolveDaemonVersion(import.meta.url);
  await writeFile(
    path.join(pluginDirectory, "paseo-plugin.json"),
    JSON.stringify({
      id: "access-guard",
      requirements: { paseo: `>=${version}` },
    }),
  );
  await writeFile(
    path.join(pluginDirectory, "index.server.ts"),
    `import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const sendAsCaller = defineRpc({
  name: "send-as-caller",
  permissions: ["workspace.write"],
  input: z.object({ agentId: z.string(), prompt: z.string() }),
  output: z.object({
    accountId: z.string(),
    service: z.boolean(),
    sessionId: z.string().optional(),
    transport: z.string().optional(),
    daemonManageError: z.string().nullable(),
    accessManageError: z.string().nullable(),
  }),
});

const sendAsService = defineRpc({
  name: "send-as-service",
  permissions: ["daemon.manage"],
  input: z.object({ agentId: z.string(), prompt: z.string() }),
  output: z.object({ invited: z.boolean() }),
});

const privilegedDefault = defineRpc({
  name: "privileged-default",
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
});

const manageExternal = defineRpc({
  name: "manage-external",
  permissions: ["daemon.manage"],
  input: z.discriminatedUnion("op", [
    z.object({ op: z.literal("upsert"), subject: z.string() }),
    z.object({ op: z.literal("revoke"), accountId: z.string() }),
    z.object({ op: z.literal("evict"), accountId: z.string() }),
    z.object({ op: z.literal("evict-session"), sessionId: z.string() }),
  ]),
  output: z.object({
    accountId: z.string().optional(),
    revoked: z.boolean().optional(),
    evicted: z.number().optional(),
  }),
});

const callerEvents = defineSubscription({
  name: "caller-events",
  permissions: ["workspace.read"],
  input: z.object({ agentId: z.string() }),
  event: z.object({
    accountId: z.string(),
    seq: z.number(),
    writeError: z.string().nullable().optional(),
  }),
});

const writeEvents = defineSubscription({
  name: "write-events",
  permissions: ["workspace.write"],
  input: z.object({}),
  event: z.object({ accountId: z.string() }),
});

const pushReadEvent = defineRpc({
  name: "push-read-event",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
});

const auditEntrySchema = z.object({
  hook: z.string(),
  event: z.record(z.string(), z.unknown()),
  account: z.object({
    id: z.string(),
    service: z.boolean(),
    label: z.string(),
    permissions: z.array(z.string()),
  }),
  origin: z.object({ sessionId: z.string().optional(), transport: z.string().optional() }),
});

const readState = defineRpc({
  name: "read-state",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: z.object({ subscriptionAborted: z.boolean(), audit: z.array(auditEntrySchema) }),
});

export default function contribute(server: PluginServerContext) {
  let subscriptionAborted = false;
  const pushers = new Set<() => Promise<void>>();
  const audit: Array<z.infer<typeof auditEntrySchema>> = [];

  for (const hook of [
    "access.admit.after",
    "access.session.close.after",
    "access.account.change.after",
    "access.invitation.change.after",
    "access.policy.change.after",
    "access.denied.after",
  ] as const) {
    server.addHook(hook, async (event, ctx) => {
      audit.push({
        hook,
        event: event as unknown as Record<string, unknown>,
        account: {
          id: ctx.account.id,
          service: ctx.account.service,
          label: ctx.account.label,
          permissions: [...ctx.account.permissions],
        },
        origin: {
          ...(ctx.origin.sessionId !== undefined ? { sessionId: ctx.origin.sessionId } : {}),
          ...(ctx.origin.transport !== undefined ? { transport: ctx.origin.transport } : {}),
        },
      });
    });
  }

  server.handle(sendAsCaller, async ({ agentId, prompt }, ctx) => {
    await ctx.paseo.agents.ref(agentId).send(prompt);
    let daemonManageError: string | null = null;
    try {
      await ctx.paseo.config.patch({ pluginsEnabled: false });
    } catch (error) {
      daemonManageError = error instanceof Error ? error.message : String(error);
    }
    let accessManageError: string | null = null;
    try {
      await ctx.paseo.access.accounts.upsertExternal({
        provider: "scim",
        subject: "escalate",
        label: "Escalate",
        permissions: ["workspace.read"],
      });
    } catch (error) {
      accessManageError = error instanceof Error ? error.message : String(error);
    }
    return {
      accountId: ctx.account.id,
      service: ctx.account.service,
      sessionId: ctx.origin.sessionId,
      transport: ctx.origin.transport,
      daemonManageError,
      accessManageError,
    };
  });

  server.handle(sendAsService, async ({ agentId, prompt }) => {
    // Creating an invitation ensures plugin:<id> exists in the accounts table and exercises
    // human attribution skipping for service accounts that issued invitations.
    await server.paseo.access.invitations.create({
      targetKind: "new_account",
      targetLabel: "Temp Invite",
      targetPermissions: ["workspace.read"],
    });
    await server.paseo.agents.ref(agentId).send(prompt);
    return { invited: true };
  });

  server.handle(privilegedDefault, () => ({ ok: true }));

  server.handle(manageExternal, async (input) => {
    if (input.op === "upsert") {
      const res = await server.paseo.access.accounts.upsertExternal({
        provider: "scim",
        subject: input.subject,
        label: "External User",
        permissions: ["workspace.read", "workspace.write"],
      });
      return { accountId: res.id };
    }
    if (input.op === "revoke") {
      const res = await server.paseo.access.accounts.revoke(input.accountId);
      return { revoked: res.revoked };
    }
    if (input.op === "evict-session") {
      const res = await server.paseo.access.sessions.evict({ sessionId: input.sessionId });
      return { evicted: res.evicted };
    }
    const res = await server.paseo.access.sessions.evict({ accountId: input.accountId });
    return { evicted: res.evicted };
  });

  server.handle(callerEvents, async ({ agentId }, ctx) => {
    let seq = 1;
    await ctx.push({ accountId: ctx.account.id, seq });
    const pushNext = async () => {
      seq += 1;
      let writeError: string | null = null;
      try {
        await ctx.paseo.agents.ref(agentId).send("Should fail after narrowing");
      } catch (error) {
        writeError = error instanceof Error ? error.message : String(error);
      }
      await ctx.push({ accountId: ctx.account.id, seq, writeError });
    };
    pushers.add(pushNext);
    await new Promise<void>((resolve) => {
      ctx.signal.addEventListener(
        "abort",
        () => {
          pushers.delete(pushNext);
          subscriptionAborted = true;
          resolve();
        },
        { once: true },
      );
    });
  });

  server.handle(writeEvents, async (_input, ctx) => {
    await ctx.push({ accountId: ctx.account.id });
    await new Promise<void>((resolve) => {
      ctx.signal.addEventListener("abort", () => resolve(), { once: true });
    });
  });

  server.handle(pushReadEvent, async () => {
    for (const push of pushers) await push();
    return { ok: true };
  });

  server.handle(readState, () => ({ subscriptionAborted, audit }));

  return () => undefined;
}
`,
  );

  const daemon = await createTestPaseoDaemon({
    agentClients: { ...createTestAgentClients(), pi: createTestAgentClient("pi") },
  });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const owner = makeDeviceClient({ url, version });
  let collaborator: DaemonClient | null = null;
  let badInviteClient: DaemonClient | null = null;
  let badPasswordClient: DaemonClient | null = null;

  try {
    await owner.connect();
    await owner.patchDaemonConfig({ pluginsEnabled: true });
    await owner.installDirectoryPlugin(pluginDirectory);

    // 1. Trigger policy change + invitation creation + failed invite redemption audit hooks
    await owner.setAccessPolicy({ mode: "protected" });
    const invite = await owner.createAccessInvitation({
      targetKind: "new_account",
      targetLabel: "Alice",
      targetPermissions: ["workspace.read", "workspace.write"],
    });

    badInviteClient = makeDeviceClient({ url, version, invite: "paseo_inv_invalid" });
    await expect(badInviteClient.connect()).rejects.toThrow();

    await owner.setDaemonPassword({ password: "correct password" });
    badPasswordClient = makeDeviceClient({ url, version, password: "wrong password" });
    await expect(badPasswordClient.connect()).rejects.toThrow();
    await owner.setDaemonPassword({ password: null, currentPassword: "correct password" });

    collaborator = makeDeviceClient({ url, version, invite: invite.token });
    await collaborator.connect();

    // Workspace + agent created by owner so Alice has a target agent to message.
    const opened = await owner.openProject(workspaceDirectory);
    if (!opened.workspace) throw new Error(opened.error ?? "Workspace did not open");
    const created = await owner.createAgent({
      workspaceId: opened.workspace.id,
      config: { provider: "pi", model: "test", cwd: workspaceDirectory },
      prompt: "Initial prompt",
    });
    const agentId = created.id;

    // 2. Collaborator can read plugin catalog (daemon.read? No, Alice has workspace.read/write; check denial on default RPC).
    await expect(
      collaborator.invokePluginRpc("access-guard", "privileged-default", {}),
    ).rejects.toMatchObject({ code: "access_denied" });
    // Unknown RPC must also return access_denied to callers without daemon.manage.
    await expect(
      collaborator.invokePluginRpc("access-guard", "does-not-exist", {}),
    ).rejects.toMatchObject({ code: "access_denied" });

    // 3. No confused deputy + automatic caller attribution stamp through ctx.paseo.
    const aliceStatus = await collaborator.getAccessStatus();
    const result = (await collaborator.invokePluginRpc("access-guard", "send-as-caller", {
      agentId,
      prompt: "Hello from Alice via plugin",
    })) as {
      accountId: string;
      service: boolean;
      sessionId?: string;
      transport?: string;
      daemonManageError: string | null;
      accessManageError: string | null;
    };
    expect(result.accountId).toBe(aliceStatus.currentAccount.id);
    expect(result.service).toBe(false);
    expect(result.sessionId).toBeTruthy();
    expect(result.transport).toBe("direct");
    expect(result.daemonManageError).toMatch(/not authorized|access_denied/i);
    expect(result.accessManageError).toMatch(/not authorized|access_denied/i);

    // 4. Service-account promptAuthor test: plugin:<id> creates an invite then sends a prompt.
    await expect(
      owner.invokePluginRpc("access-guard", "send-as-service", {
        agentId,
        prompt: "Hello from plugin service",
      }),
    ).resolves.toEqual({ invited: true });

    await expect
      .poll(
        async () => {
          const timeline = await owner.fetchAgentTimeline(agentId, { projection: "projected" });
          return timeline.entries
            .filter((entry) => entry.item.type === "user_message")
            .map((entry) => ({
              text: entry.item.type === "user_message" ? entry.item.text : "",
              author: entry.item.type === "user_message" ? entry.item.author : undefined,
            }));
        },
        { timeout: 10_000 },
      )
      .toEqual(
        expect.arrayContaining([
          {
            text: "Hello from Alice via plugin",
            author: {
              accountId: aliceStatus.currentAccount.id,
              label: "Alice",
              avatarRevision: null,
            },
          },
          {
            text: "Hello from plugin service",
            author: undefined,
          },
        ]),
      );

    // 5. Subscriptions receive caller account; narrowing closes only the disallowed stream
    // with a terminal error while the retained stream stays active until eviction.
    const readEvents: unknown[] = [];
    const sub = collaborator.observePluginRpc("access-guard", "caller-events", { agentId });
    sub.subscribe({
      snapshot: () => undefined,
      update: (event) => readEvents.push(event),
    });
    await sub.ready;
    await expect
      .poll(() => readEvents, { timeout: 10_000 })
      .toContainEqual(
        expect.objectContaining({
          type: "plugin.rpc.event",
          payload: expect.objectContaining({
            event: { accountId: aliceStatus.currentAccount.id, seq: 1 },
          }),
        }),
      );

    const writeSub = collaborator.observePluginRpc("access-guard", "write-events", {});
    let writeClosed: unknown;
    writeSub.subscribe({
      snapshot: () => undefined,
      update: (event) => {
        if ((event as { type?: string }).type === "plugin.rpc.closed") writeClosed = event;
      },
    });
    await writeSub.ready;

    await owner.updateAccessAccount({
      accountId: aliceStatus.currentAccount.id,
      permissions: ["workspace.read"],
    });
    await expect
      .poll(() => writeClosed, { timeout: 10_000 })
      .toMatchObject({
        type: "plugin.rpc.closed",
        payload: { error: expect.stringMatching(/no longer authorized/i) },
      });
    expect(collaborator.isConnected).toBe(true);

    await owner.invokePluginRpc("access-guard", "push-read-event", {});
    await expect
      .poll(() => readEvents, { timeout: 10_000 })
      .toContainEqual(
        expect.objectContaining({
          type: "plugin.rpc.event",
          payload: expect.objectContaining({
            event: {
              accountId: aliceStatus.currentAccount.id,
              seq: 2,
              writeError: expect.stringMatching(/not authorized|access_denied/i),
            },
          }),
        }),
      );

    // 6. Explicit service account (server.paseo): upsert external, evict Alice, revoke external.
    const upserted = (await owner.invokePluginRpc("access-guard", "manage-external", {
      op: "upsert",
      subject: "scim-42",
    })) as { accountId: string };
    expect(upserted.accountId).toMatch(/^acc_/);

    const evicted = (await owner.invokePluginRpc("access-guard", "manage-external", {
      op: "evict",
      accountId: aliceStatus.currentAccount.id,
    })) as { evicted: number };
    expect(evicted.evicted).toBe(1);
    await expect.poll(() => collaborator!.isConnected, { timeout: 10_000 }).toBe(false);
    const readPluginState = () =>
      owner.invokePluginRpc("access-guard", "read-state", {}) as Promise<{
        subscriptionAborted: boolean;
        audit: AuditRecord[];
      }>;
    await expect
      .poll(async () => (await readPluginState()).subscriptionAborted, { timeout: 10_000 })
      .toBe(true);

    const revoked = (await owner.invokePluginRpc("access-guard", "manage-external", {
      op: "revoke",
      accountId: upserted.accountId,
    })) as { revoked: boolean };
    expect(revoked.revoked).toBe(true);

    // 7. All 6 access.*.after audit hooks fired with accurate metadata (poll the full expectation).
    await expect
      .poll(async () => (await readPluginState()).audit, { timeout: 10_000 })
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            hook: "access.policy.change.after",
            event: expect.objectContaining({ previousMode: "open", mode: "protected" }),
          }),
          expect.objectContaining({
            hook: "access.invitation.change.after",
            event: expect.objectContaining({
              action: "created",
              invitationId: invite.invitation.id,
            }),
          }),
          expect.objectContaining({
            hook: "access.invitation.change.after",
            event: expect.objectContaining({
              action: "redeemed",
              invitationId: invite.invitation.id,
            }),
          }),
          expect.objectContaining({
            hook: "access.admit.after",
            event: expect.objectContaining({ outcome: "rejected", authMethod: "invite" }),
          }),
          expect.objectContaining({
            hook: "access.admit.after",
            event: expect.objectContaining({
              outcome: "rejected",
              authMethod: "password",
              reason: "incorrect_password",
            }),
          }),
          expect.objectContaining({
            hook: "access.admit.after",
            event: expect.objectContaining({
              outcome: "admitted",
              authMethod: "device_key",
              sessionId: result.sessionId,
            }),
            account: expect.objectContaining({ id: aliceStatus.currentAccount.id, service: false }),
          }),
          expect.objectContaining({
            hook: "access.denied.after",
            event: expect.objectContaining({
              operation: "plugin.rpc:access-guard.privileged-default",
              requirement: { kind: "any_permission", permissions: ["daemon.manage"] },
            }),
            account: expect.objectContaining({ id: aliceStatus.currentAccount.id }),
          }),
          expect.objectContaining({
            hook: "access.denied.after",
            event: expect.objectContaining({
              operation: "send_agent_message_request",
              requirement: {
                kind: "any_permission",
                permissions: ["workspace.write", "hub.execute"],
              },
            }),
            account: expect.objectContaining({ id: aliceStatus.currentAccount.id }),
            origin: expect.objectContaining({ transport: "direct" }),
          }),
          expect.objectContaining({
            hook: "access.account.change.after",
            event: expect.objectContaining({ action: "created", accountId: upserted.accountId }),
            account: expect.objectContaining({ id: "plugin:access-guard", service: true }),
            origin: expect.objectContaining({ transport: "plugin" }),
          }),
          expect.objectContaining({
            hook: "access.account.change.after",
            event: expect.objectContaining({ action: "revoked", accountId: upserted.accountId }),
            account: expect.objectContaining({ id: "plugin:access-guard", service: true }),
            origin: expect.objectContaining({ transport: "plugin" }),
          }),
          expect.objectContaining({
            hook: "access.session.close.after",
            event: expect.objectContaining({ reason: "evicted", sessionId: result.sessionId }),
            account: expect.objectContaining({ id: aliceStatus.currentAccount.id }),
          }),
        ]),
      );

    // 8. Reattaching a plugin honors stored permission narrowing and revocation.
    await owner.updateAccessAccount({
      accountId: "plugin:access-guard",
      permissions: ["workspace.read"],
    });
    await owner.reloadPlugin("access-guard");
    await expect(
      owner.invokePluginRpc("access-guard", "manage-external", {
        op: "upsert",
        subject: "after-narrow",
      }),
    ).rejects.toThrow(/not authorized|access_denied/i);

    await owner.revokeAccessAccount("plugin:access-guard");
    await expect(owner.reloadPlugin("access-guard")).rejects.toThrow(/revoked/i);
  } finally {
    await badPasswordClient?.close().catch(() => undefined);
    await badInviteClient?.close().catch(() => undefined);
    await collaborator?.close().catch(() => undefined);
    await owner.close().catch(() => undefined);
    await daemon.close();
  }
}, 90_000);

test("agent handle control and timeline reads stay within the permissions and scope of every plugin context", async () => {
  const workspaceDirectory = await createTempDir("paseo-control-workspace-");
  const otherDirectory = await createTempDir("paseo-control-other-");
  const version = resolveDaemonVersion(import.meta.url);
  const pluginDirectory = await writeTestPlugin(
    "control-guard",
    version,
    `import { defineRpc } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { probeAgentControl } from "./server/probe";

const outcomes = z.record(z.string(), z.string());
const probeCaller = defineRpc({
  name: "probe-caller",
  permissions: ["workspace.read"],
  input: z.object({ agentId: z.string() }),
  output: z.object({ sessionId: z.string(), outcomes }),
});
const probeService = defineRpc({
  name: "probe-service",
  permissions: ["daemon.manage"],
  input: z.object({ agentId: z.string() }),
  output: outcomes,
});

export default function contribute(server: PluginServerContext) {
  server.handle(probeCaller, async ({ agentId }, ctx) => ({
    sessionId: ctx.origin.sessionId ?? "",
    outcomes: await probeAgentControl(ctx.paseo, agentId),
  }));
  server.handle(probeService, ({ agentId }) => probeAgentControl(server.paseo, agentId));
  return () => undefined;
}
`,
  );
  await mkdir(path.join(pluginDirectory, "server"));
  await copyFile(
    new URL("./test-fixtures/agent-control-probe.ts", import.meta.url),
    path.join(pluginDirectory, "server", "probe.ts"),
  );

  const daemon = await createTestPaseoDaemon({
    agentClients: { ...createTestAgentClients(), pi: createTestAgentClient("pi") },
  });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const owner = makeDeviceClient({ url, version });
  let collaborator: DaemonClient | null = null;

  const allowed = {
    search: "ok",
    listPrompts: "ok",
    buildForkContext: "ok",
    update: "ok",
    applyConfig: "ok",
    clearAttention: "ok",
    listSubagents: "ok",
    // Authorized calls get as far as looking the subagent up.
    subagentTimeline: "Provider subagent not found",
    archiveSubagents: "ok",
    cancel: "ok",
    delete: "ok",
  };
  const denied = expect.stringMatching(/not authorized|access_denied/i);
  const readOnly = {
    ...allowed,
    update: denied,
    applyConfig: denied,
    clearAttention: denied,
    archiveSubagents: denied,
    cancel: denied,
    delete: denied,
  };
  const outOfScope = expect.stringMatching(/outside session scope/i);
  const unreachable = Object.fromEntries(Object.keys(allowed).map((name) => [name, outOfScope]));

  try {
    await owner.connect();
    await owner.patchDaemonConfig({ pluginsEnabled: true });
    await owner.installDirectoryPlugin(pluginDirectory);
    const opened = await owner.openProject(workspaceDirectory);
    if (!opened.workspace) throw new Error(opened.error ?? "Workspace did not open");
    const workspaceId = opened.workspace.id;
    const createAgent = () =>
      owner.createAgent({
        workspaceId,
        config: { provider: "pi", model: "test", cwd: workspaceDirectory },
        prompt: "Initial prompt",
      });
    const agentId = (await createAgent()).id;
    const disposableAgentId = (await createAgent()).id;
    await owner.waitForFinish(agentId);
    await owner.waitForFinish(disposableAgentId);

    // The handle reports what the daemon stored, including its own title and model rules.
    const handle = createPaseoApi(owner).agents.ref(agentId);
    await handle.refresh();
    await handle.update({ title: "  Renamed  ", labels: { team: "core" } });
    expect(handle.title).toBe("Renamed");
    expect(handle.labels).toMatchObject({ team: "core" });
    await handle.applyConfig({ model: "other" });
    expect(handle.model).toBe("other");

    // server.paseo starts as an unrestricted service account.
    await expect(
      owner.invokePluginRpc("control-guard", "probe-service", { agentId: disposableAgentId }),
    ).resolves.toEqual(allowed);

    const invite = await owner.createAccessInvitation({
      targetKind: "new_account",
      targetLabel: "Reader",
      targetPermissions: ["workspace.read"],
    });
    collaborator = makeDeviceClient({ url, version, invite: invite.token });
    await collaborator.connect();
    const client = createPaseoApi(collaborator);
    const probeAsCaller = () =>
      collaborator!.invokePluginRpc("control-guard", "probe-caller", { agentId }) as Promise<{
        sessionId: string;
        outcomes: Record<string, string>;
      }>;

    // A read-only account, from the client SDK and from ctx.paseo.
    await expect(probeAgentControl(client, agentId)).resolves.toEqual(readOnly);
    const caller = await probeAsCaller();
    expect(caller.outcomes).toEqual(readOnly);

    // Write permission does not reach an agent outside the session's scope.
    await owner.updateAccessAccount({
      accountId: (await collaborator.getAccessStatus()).currentAccount.id,
      permissions: ["workspace.read", "workspace.write"],
    });
    await owner.setAccessSessionScope(caller.sessionId, {
      projectIds: [],
      workspaceIds: [],
      pathPrefixes: [otherDirectory],
    });
    await expect(probeAgentControl(client, agentId)).resolves.toEqual(unreachable);
    expect((await probeAsCaller()).outcomes).toEqual(unreachable);

    // A narrowed service account limits server.paseo too.
    await owner.updateAccessAccount({
      accountId: "plugin:control-guard",
      permissions: ["workspace.read"],
    });
    await expect(
      owner.invokePluginRpc("control-guard", "probe-service", { agentId }),
    ).resolves.toEqual(readOnly);

    const untouched = await owner.fetchAgent(agentId);
    expect(untouched?.agent.labels).not.toHaveProperty("probed");
  } finally {
    await collaborator?.close().catch(() => undefined);
    await owner.close().catch(() => undefined);
    await daemon.close();
  }
}, 90_000);

test("paseo.schedules needs automation.manage in every plugin context", async () => {
  const workspaceDirectory = await createTempDir("paseo-schedules-workspace-");
  const version = resolveDaemonVersion(import.meta.url);
  const pluginDirectory = await writeTestPlugin(
    "schedule-guard",
    version,
    `import { defineRpc } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { probeScheduleAccess } from "./server/probe";

const input = z.object({ scheduleId: z.string(), agentId: z.string() });
const outcomes = z.record(z.string(), z.string());
const probeCaller = defineRpc({
  name: "probe-caller",
  permissions: ["workspace.read"],
  input,
  output: outcomes,
});
const probeService = defineRpc({
  name: "probe-service",
  permissions: ["daemon.manage"],
  input,
  output: outcomes,
});

export default function contribute(server: PluginServerContext) {
  server.handle(probeCaller, (target, ctx) => probeScheduleAccess(ctx.paseo, target));
  server.handle(probeService, (target) => probeScheduleAccess(server.paseo, target));
  return () => undefined;
}
`,
  );
  await mkdir(path.join(pluginDirectory, "server"));
  await copyFile(
    new URL("./test-fixtures/schedule-access-probe.ts", import.meta.url),
    path.join(pluginDirectory, "server", "probe.ts"),
  );

  const daemon = await createTestPaseoDaemon({
    agentClients: { ...createTestAgentClients(), pi: createTestAgentClient("pi") },
  });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const owner = makeDeviceClient({ url, version });
  let collaborator: DaemonClient | null = null;

  const allowed = {
    list: "ok",
    create: "ok",
    inspect: "ok",
    logs: "ok",
    update: "ok",
    pause: "ok",
    resume: "ok",
    runOnce: "ok",
    delete: "ok",
  };
  const denied = Object.fromEntries(
    Object.keys(allowed).map((name) => [
      name,
      expect.stringMatching(/not authorized|access_denied/i),
    ]),
  );

  try {
    await owner.connect();
    await owner.patchDaemonConfig({ pluginsEnabled: true });
    await owner.installDirectoryPlugin(pluginDirectory);
    const opened = await owner.openProject(workspaceDirectory);
    if (!opened.workspace) throw new Error(opened.error ?? "Workspace did not open");
    const agentId = (
      await owner.createAgent({
        workspaceId: opened.workspace.id,
        config: { provider: "pi", model: "test", cwd: workspaceDirectory },
        prompt: "Initial prompt",
      })
    ).id;
    await owner.waitForFinish(agentId);

    // The daemon stores what the SDK's agent config shape describes.
    const schedules = createPaseoApi(owner).schedules;
    const kept = await schedules.create({
      prompt: "Nightly triage",
      name: "Triage",
      cadence: { type: "cron", expression: "0 0 1 1 *", timezone: "Europe/Madrid" },
      target: { type: "new-agent", config: { provider: "pi/test", cwd: workspaceDirectory } },
    });
    await schedules.update(kept.id, {
      cadence: { type: "cron", expression: "0 1 1 1 *" },
      newAgentConfig: { provider: "pi/other" },
    });
    await expect(schedules.inspect(kept.id)).resolves.toMatchObject({
      cadence: { type: "cron", expression: "0 1 1 1 *", timezone: "Europe/Madrid" },
      target: {
        type: "new-agent",
        config: { provider: "pi", model: "other", cwd: workspaceDirectory },
      },
    });
    await expect(schedules.inspect("missing")).rejects.toThrow(/not found/i);
    const target = { scheduleId: kept.id, agentId };

    const invite = await owner.createAccessInvitation({
      targetKind: "new_account",
      targetLabel: "Automator",
      targetPermissions: ["workspace.read"],
    });
    collaborator = makeDeviceClient({ url, version, invite: invite.token });
    await collaborator.connect();
    const accountId = (await collaborator.getAccessStatus()).currentAccount.id;
    const client = createPaseoApi(collaborator);
    const probeAsCaller = () =>
      collaborator!.invokePluginRpc("schedule-guard", "probe-caller", target);
    const probeAsService = () => owner.invokePluginRpc("schedule-guard", "probe-service", target);

    // Without automation.manage, from the client SDK and from ctx.paseo.
    await expect(probeScheduleAccess(client, target)).resolves.toEqual(denied);
    await expect(probeAsCaller()).resolves.toEqual(denied);
    await expect(schedules.inspect(kept.id)).resolves.toMatchObject({ name: "Triage" });

    // Adding that one permission is enough.
    await owner.updateAccessAccount({
      accountId,
      permissions: ["workspace.read", "automation.manage"],
    });
    await expect(probeScheduleAccess(client, target)).resolves.toEqual(allowed);
    await expect(probeAsCaller()).resolves.toEqual(allowed);

    // server.paseo starts as an unrestricted service account; removing that one permission
    // from it is enough to refuse every call.
    await expect(probeAsService()).resolves.toEqual(allowed);
    await owner.updateAccessAccount({
      accountId: "plugin:schedule-guard",
      permissions: DAEMON_PERMISSIONS.filter((permission) => permission !== "automation.manage"),
    });
    await expect(probeAsService()).resolves.toEqual(denied);
    await expect(schedules.list()).resolves.toEqual([expect.objectContaining({ id: kept.id })]);
  } finally {
    await collaborator?.close().catch(() => undefined);
    await owner.close().catch(() => undefined);
    await daemon.close();
  }
}, 90_000);

test("agent attention needs workspace.read in every plugin context", async () => {
  const workspaceDirectory = await createTempDir("paseo-attention-workspace-");
  const version = resolveDaemonVersion(import.meta.url);
  const pluginDirectory = await writeTestPlugin(
    "attention-guard",
    version,
    `import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { createAttentionLog } from "./server/attention-log";

const followAsCaller = defineSubscription({
  name: "follow-as-caller",
  permissions: ["daemon.read"],
  input: z.object({}),
  event: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("following") }),
    z.strictObject({
      type: z.literal("attention"),
      agentId: z.string(),
      reason: z.enum(["finished", "error", "permission"]),
      timestamp: z.string(),
    }),
    z.strictObject({ type: z.literal("error"), error: z.string() }),
  ]),
});
const heardByService = defineRpc({
  name: "heard-by-service",
  permissions: ["daemon.manage"],
  input: z.object({ through: z.string() }),
  output: z.object({ agentIds: z.array(z.string()) }),
});

export default async function contribute(server: PluginServerContext) {
  const log = createAttentionLog();
  await server.paseo.agents.subscribeAttention(log.record).ready;
  server.handle(heardByService, async ({ through }) => ({ agentIds: await log.through(through) }));
  server.handle(followAsCaller, async (_input, ctx) => {
    const subscription = ctx.paseo.agents.subscribeAttention((event) => void ctx.push(event));
    await subscription.ready;
    await ctx.push({ type: "following" });
    await new Promise<void>((resolve) => {
      ctx.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    await subscription.release();
  });
  return () => undefined;
}
`,
  );
  await mkdir(path.join(pluginDirectory, "server"));
  await copyFile(
    new URL("./test-fixtures/attention-log.ts", import.meta.url),
    path.join(pluginDirectory, "server", "attention-log.ts"),
  );

  const daemon = await createTestPaseoDaemon({
    agentClients: { ...createTestAgentClients(), pi: createTestAgentClient("pi") },
  });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const owner = makeDeviceClient({ url, version });
  let collaborator: DaemonClient | null = null;

  try {
    await owner.connect();
    await owner.patchDaemonConfig({ pluginsEnabled: true });
    await owner.installDirectoryPlugin(pluginDirectory);
    const opened = await owner.openProject(workspaceDirectory);
    if (!opened.workspace) throw new Error(opened.error ?? "Workspace did not open");
    const workspaceId = opened.workspace.id;
    const heardByOwner = createAttentionLog();
    await createPaseoApi(owner).agents.subscribeAttention(heardByOwner.record).ready;
    /** Finishes an agent and returns once the daemon has sent its alert to every recipient. */
    const finishAgent = async () => {
      const { id } = await owner.createAgent({
        workspaceId,
        config: { provider: "pi", model: "test", cwd: workspaceDirectory },
        initialPrompt: "Initial prompt",
      });
      await heardByOwner.through(id);
      return id;
    };
    const heardByService = (through: string) =>
      owner.invokePluginRpc("attention-guard", "heard-by-service", { through });

    const invite = await owner.createAccessInvitation({
      targetKind: "new_account",
      targetLabel: "Watcher",
      targetPermissions: ["automation.manage"],
    });
    collaborator = makeDeviceClient({ url, version, invite: invite.token });
    await collaborator.connect();
    const accountId = (await collaborator.getAccessStatus()).currentAccount.id;
    const client = createPaseoApi(collaborator);

    // With no read permission the host refuses the subscription itself.
    const heardWhenRefused = createAttentionLog();
    await expect(
      client.agents.subscribeAttention(heardWhenRefused.record).ready,
    ).rejects.toMatchObject({ code: "access_denied" });
    expect(heardWhenRefused.events).toEqual([{ type: "error", error: expect.any(String) }]);

    // daemon.read may subscribe, from the client SDK and from ctx.paseo, but hears no agent.
    await owner.updateAccessAccount({ accountId, permissions: ["daemon.read"] });
    const heardBySdk = createAttentionLog();
    await client.agents.subscribeAttention(heardBySdk.record).ready;
    const heardByCaller = createAttentionLog();
    const follow = collaborator.observePluginRpc("attention-guard", "follow-as-caller", {});
    await new Promise<void>((following, failed) => {
      // Ending early fails this wait, and every later wait on what the caller hears.
      const ended = (error: string) => {
        heardByCaller.record({ type: "error", error });
        failed(new Error(error));
      };
      follow.subscribe({
        snapshot: () => undefined,
        error: (error) => ended(String(error)),
        update: (message) => {
          if (message.type === "plugin.rpc.closed") {
            ended(message.payload.error ?? "The plugin closed the subscription");
          }
          if (message.type !== "plugin.rpc.event") return;
          const event = message.payload.event as
            | Parameters<typeof heardByCaller.record>[0]
            | { type: "following" };
          if (event.type === "following") following();
          else heardByCaller.record(event);
        },
      });
    });

    // server.paseo starts as an unrestricted service account.
    const first = await finishAgent();
    await expect(heardByService(first)).resolves.toEqual({ agentIds: [first] });
    await owner.updateAccessAccount({
      accountId: "plugin:attention-guard",
      permissions: ["daemon.read"],
    });
    await finishAgent(); // heard by the owner only

    // Adding workspace.read is enough.
    for (const id of [accountId, "plugin:attention-guard"]) {
      await owner.updateAccessAccount({
        accountId: id,
        permissions: ["daemon.read", "workspace.read"],
      });
    }
    const last = await finishAgent();
    await expect(heardBySdk.through(last)).resolves.toEqual([last]);
    await expect(heardByCaller.through(last)).resolves.toEqual([last]);
    await expect(heardByService(last)).resolves.toEqual({ agentIds: [first, last] });
    const alert = {
      type: "attention",
      agentId: last,
      reason: "finished",
      timestamp: expect.any(String),
    };
    expect(heardBySdk.events).toStrictEqual([alert]);
    expect(heardByCaller.events).toStrictEqual([alert]);
  } finally {
    await collaborator?.close().catch(() => undefined);
    await owner.close().catch(() => undefined);
    await daemon.close();
  }
}, 90_000);

test("project writes, session import and usage each need their own permission in every plugin context", async () => {
  const workspaceDirectory = await createTempDir("paseo-sdk-workspace-");
  const newProjectDirectory = await createTempDir("paseo-sdk-new-project-");
  const version = resolveDaemonVersion(import.meta.url);
  const pluginDirectory = await writeTestPlugin(
    "sdk-guard",
    version,
    `import { defineRpc } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { probeProjectImportUsage } from "./server/probe";

const input = z.object({
  newProjectDirectory: z.string(),
  projectId: z.string(),
  workspaceId: z.string(),
  workspaceDirectory: z.string(),
  providerHandleId: z.string(),
});
const outcomes = z.record(z.string(), z.string());
const probeReader = defineRpc({
  name: "probe-reader",
  permissions: ["workspace.read"],
  input,
  output: outcomes,
});
const probeManager = defineRpc({
  name: "probe-manager",
  permissions: ["workspace.manage"],
  input,
  output: outcomes,
});
const probeService = defineRpc({
  name: "probe-service",
  permissions: ["daemon.manage"],
  input,
  output: outcomes,
});
const removeProject = defineRpc({
  name: "remove-project",
  permissions: ["daemon.manage"],
  input: z.object({ projectId: z.string() }),
  output: z.object({ asCaller: z.unknown(), asService: z.unknown() }),
});

export default function contribute(server: PluginServerContext) {
  server.handle(probeReader, (target, ctx) => probeProjectImportUsage(ctx.paseo, target));
  server.handle(probeManager, (target, ctx) => probeProjectImportUsage(ctx.paseo, target));
  server.handle(probeService, (target) => probeProjectImportUsage(server.paseo, target));
  server.handle(removeProject, async ({ projectId }, ctx) => ({
    asCaller: await ctx.paseo.projects.remove(projectId),
    asService: await server.paseo.projects.remove(projectId),
  }));
  return () => undefined;
}
`,
  );
  await mkdir(path.join(pluginDirectory, "server"));
  await copyFile(
    new URL("./test-fixtures/project-import-usage-probe.ts", import.meta.url),
    path.join(pluginDirectory, "server", "probe.ts"),
  );

  const heldTurn = gate();
  const daemon = await createTestPaseoDaemon({
    daemonVersion: version,
    agentClients: {
      claude: createImportableAgentClient("claude", [workspaceDirectory], {
        beforeTurnComplete: async () => heldTurn.pass(),
      }),
    },
    builtinPlugins: new BuiltinPluginLoader(new URL("./test-fixtures/", import.meta.url).pathname, [
      "usage-source",
    ]),
  });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const owner = makeDeviceClient({ url, version });
  const paseo = createPaseoClient({ url, appVersion: version, reconnect: { enabled: false } });
  let collaborator: DaemonClient | null = null;

  const denied = expect.stringMatching(/not authorized|access_denied/i);
  const nothing = {
    addProject: denied,
    renameProject: denied,
    removeProject: denied,
    listSessions: denied,
    importSession: denied,
    usage: denied,
  };
  const everything = {
    addProject: "ok",
    renameProject: "ok",
    removeProject: "ok",
    listSessions: "ok",
    importSession: "ok",
    usage: "ok",
  };
  const grants = [
    {
      permissions: ["workspace.read", "daemon.read"],
      rpc: "probe-reader",
      expected: { ...nothing, listSessions: "ok", usage: "ok" },
    },
    {
      permissions: ["workspace.read", "workspace.write"],
      rpc: "probe-reader",
      expected: { ...nothing, listSessions: "ok", importSession: "ok" },
    },
    {
      permissions: ["workspace.manage"],
      rpc: "probe-manager",
      expected: { ...nothing, addProject: "ok", renameProject: "ok", removeProject: "ok" },
    },
  ] as const;

  try {
    await owner.connect();
    await owner.patchDaemonConfig({ pluginsEnabled: true });
    await owner.installDirectoryPlugin(pluginDirectory);
    const opened = await owner.openProject(workspaceDirectory);
    if (!opened.workspace) throw new Error(opened.error ?? "Workspace did not open");
    const { id: workspaceId, projectId } = opened.workspace;
    await paseo.connect();
    // Only the fake provider: the others would read this machine's own session history.
    const providers = ["claude"];

    await expect(
      paseo.agents.listRecentProviderSessions({ providers, cwd: workspaceDirectory }),
    ).resolves.toEqual({
      entries: [expect.objectContaining({ providerId: "claude", providerHandleId: "listed-0" })],
    });
    await expect(
      paseo.agents.listRecentProviderSessions({ providers, query: "matches nothing" }),
    ).resolves.toEqual({ entries: [] });
    const imported = await paseo.agents.import({
      providerId: "claude",
      providerHandleId: "listed-0",
      cwd: workspaceDirectory,
      workspaceId,
      labels: { source: "sdk" },
    });
    await expect(owner.fetchAgent(imported.id)).resolves.toMatchObject({
      agent: { workspaceId, labels: { source: "sdk" } },
    });
    await expect(paseo.agents.listRecentProviderSessions({ providers })).resolves.toEqual({
      entries: [],
      filteredAlreadyImportedCount: 1,
    });

    const added = await paseo.projects.add(newProjectDirectory);
    await expect(paseo.projects.rename(added.projectId, "Named")).resolves.toEqual({
      customName: "Named",
    });
    await expect(paseo.projects.remove(added.projectId)).resolves.toEqual({
      status: "removed",
      removedWorkspaceIds: [],
    });

    const streamed: string[] = [];
    const usage = await paseo.usage.list({ onReport: (report) => streamed.push(report.id) });
    expect(streamed).toEqual(usage.reports.map((report) => report.id));
    expect(streamed).toContain("fixture:one");

    // A project with a running agent is kept, and the warnings reach the SDK and both plugin APIs.
    const busy = await owner.createAgent({
      workspaceId,
      config: { provider: "claude", model: "test", cwd: workspaceDirectory },
      initialPrompt: "Keep working",
    });
    await heldTurn.entered;
    const blocked = {
      status: "blocked",
      blocked: [{ workspaceId, warnings: [expect.objectContaining({ code: "agents.running" })] }],
    };
    await expect(paseo.projects.remove(projectId)).resolves.toEqual(blocked);
    await expect(
      owner.invokePluginRpc("sdk-guard", "remove-project", { projectId }),
    ).resolves.toEqual({ asCaller: blocked, asService: blocked });
    heldTurn.release();
    await owner.waitForFinish(busy.id);

    const invite = await owner.createAccessInvitation({
      targetKind: "new_account",
      targetLabel: "Collaborator",
      targetPermissions: [...grants[0].permissions],
    });
    collaborator = makeDeviceClient({ url, version, invite: invite.token });
    await collaborator.connect();
    const accountId = (await collaborator.getAccessStatus()).currentAccount.id;
    const client = createPaseoApi(collaborator);
    let probes = 0;
    const target = () => ({
      newProjectDirectory,
      projectId,
      workspaceId,
      workspaceDirectory,
      providerHandleId: `probed-${++probes}`,
    });

    // server.paseo starts as an unrestricted service account.
    await expect(owner.invokePluginRpc("sdk-guard", "probe-service", target())).resolves.toEqual(
      everything,
    );

    for (const { permissions, rpc, expected } of grants) {
      for (const id of [accountId, "plugin:sdk-guard"]) {
        await owner.updateAccessAccount({ accountId: id, permissions: [...permissions] });
      }
      await expect(probeProjectImportUsage(client, target())).resolves.toEqual(expected);
      await expect(collaborator.invokePluginRpc("sdk-guard", rpc, target())).resolves.toEqual(
        expected,
      );
      await expect(owner.invokePluginRpc("sdk-guard", "probe-service", target())).resolves.toEqual(
        expected,
      );
    }
  } finally {
    heldTurn.release();
    await collaborator?.close().catch(() => undefined);
    await paseo.close().catch(() => undefined);
    await owner.close().catch(() => undefined);
    await daemon.close();
  }
}, 90_000);
