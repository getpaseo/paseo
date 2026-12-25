import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  createMemoryDeviceKeyStore,
  createPaseoApi,
  generateDeviceKeypair,
} from "@getpaseo/client";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { expect, test } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { createTestAgentClient, createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { makeTestDaemonClient, writeTestPlugin } from "./test-fixtures/access-e2e-harness.js";
import { probeAgentControl } from "./test-fixtures/agent-control-probe.js";
import { probeHostSetup } from "./test-fixtures/host-setup-probe.js";
import { createImportableAgentClient } from "./test-fixtures/importable-agent-client.js";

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

test("projects, agent import and usage need their permissions in every plugin context", async () => {
  const sessionDirectory = await createTempDir("paseo-setup-sessions-");
  const projectDirectory = await createTempDir("paseo-setup-project-");
  const version = resolveDaemonVersion(import.meta.url);
  const pluginDirectory = await writeTestPlugin(
    "setup-guard",
    version,
    `import { defineRpc } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { probeHostSetup } from "./server/probe";

type AttentionEvent = Parameters<
  Parameters<PluginServerContext["paseo"]["agents"]["subscribeAttention"]>[0]
>[0];
const input = z.object({
  sessionDir: z.string(),
  projectDir: z.string(),
  existingProjectId: z.string(),
  handle: z.string(),
});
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
const watchAttention = defineRpc({
  name: "watch-attention",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: z.object({}),
});
const nextAttention = defineRpc({
  name: "next-attention",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: z.object({ agentId: z.string(), reason: z.string() }),
});

export default function contribute(server: PluginServerContext) {
  let heard: (event: AttentionEvent) => void = () => undefined;
  const attention = new Promise<AttentionEvent>((resolve) => {
    heard = resolve;
  });
  server.handle(probeCaller, (probe, ctx) => probeHostSetup(ctx.paseo, probe));
  server.handle(probeService, (probe) => probeHostSetup(server.paseo, probe));
  server.handle(watchAttention, async () => {
    server.paseo.agents.subscribeAttention((event) => heard(event));
    // A round trip, so the daemon has the subscription when this call returns.
    await server.paseo.projects.list();
    return {};
  });
  server.handle(nextAttention, async () => {
    const { agentId, reason } = await attention;
    return { agentId, reason };
  });
  return () => undefined;
}
`,
  );
  await mkdir(path.join(pluginDirectory, "server"));
  await copyFile(
    new URL("./test-fixtures/host-setup-probe.ts", import.meta.url),
    path.join(pluginDirectory, "server", "probe.ts"),
  );

  const daemon = await createTestPaseoDaemon({
    agentClients: { claude: createImportableAgentClient("claude") },
  });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const owner = makeDeviceClient({ url, version });
  let collaborator: DaemonClient | null = null;

  const denied = expect.stringMatching(/not authorized|access_denied/i);
  const allowed = {
    usage: "ok",
    listSessions: "ok",
    importSession: "ok",
    addProject: "ok",
    renameProject: "ok",
    removeProject: "ok",
  };
  const withoutManage = {
    ...allowed,
    addProject: denied,
    renameProject: denied,
    removeProject: denied,
  };
  const readOnly = { ...withoutManage, usage: denied, importSession: denied };

  try {
    await owner.connect();
    await owner.patchDaemonConfig({ pluginsEnabled: true });
    await owner.installDirectoryPlugin(pluginDirectory);
    const existing = await owner.addProject(sessionDirectory);
    if (!existing.project) throw new Error(existing.error ?? "Project was not added");
    const probe = (handle: string) => ({
      sessionDir: sessionDirectory,
      projectDir: projectDirectory,
      existingProjectId: existing.project!.projectId,
      handle,
    });

    // server.paseo starts as an unrestricted service account, and hears attention events.
    await owner.invokePluginRpc("setup-guard", "watch-attention", {});
    const heard = owner.invokePluginRpc("setup-guard", "next-attention", {});
    await expect(
      owner.invokePluginRpc("setup-guard", "probe-service", probe("service")),
    ).resolves.toEqual(allowed);
    const workspace = await owner.createWorkspace({
      source: {
        kind: "directory",
        path: sessionDirectory,
        projectId: existing.project.projectId,
      },
    });
    const agent = await owner.createAgent({
      workspaceId: workspace.workspace!.id,
      config: { provider: "claude", cwd: sessionDirectory },
      initialPrompt: "Say hello",
    });
    await expect(heard).resolves.toEqual({ agentId: agent.id, reason: "finished" });

    const invite = await owner.createAccessInvitation({
      targetKind: "new_account",
      targetLabel: "Reader",
      targetPermissions: ["workspace.read"],
    });
    collaborator = makeDeviceClient({ url, version, invite: invite.token });
    await collaborator.connect();
    const client = createPaseoApi(collaborator);
    const { id: accountId } = (await collaborator.getAccessStatus()).currentAccount;
    const probeAsCaller = (handle: string) =>
      collaborator!.invokePluginRpc("setup-guard", "probe-caller", probe(handle));

    await expect(probeHostSetup(client, probe("read-client"))).resolves.toEqual(readOnly);
    await expect(probeAsCaller("read-caller")).resolves.toEqual(readOnly);

    await owner.updateAccessAccount({
      accountId,
      permissions: ["workspace.read", "workspace.write", "daemon.read"],
    });
    await expect(probeHostSetup(client, probe("write-client"))).resolves.toEqual(withoutManage);
    await expect(probeAsCaller("write-caller")).resolves.toEqual(withoutManage);

    await owner.updateAccessAccount({
      accountId,
      permissions: ["workspace.read", "workspace.write", "workspace.manage", "daemon.read"],
    });
    await expect(probeHostSetup(client, probe("manage-client"))).resolves.toEqual(allowed);
    await expect(probeAsCaller("manage-caller")).resolves.toEqual(allowed);

    // The denied calls left the existing project alone.
    const { projects } = await owner.listProjects();
    expect(projects).toEqual([
      expect.objectContaining({
        projectId: existing.project.projectId,
        projectCustomName: null,
      }),
    ]);
  } finally {
    await collaborator?.close().catch(() => undefined);
    await owner.close().catch(() => undefined);
    await daemon.close();
  }
}, 90_000);
