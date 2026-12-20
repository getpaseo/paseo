import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createMemoryDeviceKeyStore, createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { ACCESS_PERMISSION_PRESETS } from "@getpaseo/protocol/access";
import { resolveDaemonVersion } from "../daemon-version.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";

describe("Plugin account context, per-RPC permissions, paseo.access SDK, and audit hooks E2E", () => {
  const daemons: TestPaseoDaemon[] = [];
  const clients: DaemonClient[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (clients.length > 0) {
      await clients.pop()?.close();
    }
    while (daemons.length > 0) {
      await daemons.pop()?.close();
    }
    while (tempDirs.length > 0) {
      await removeTempDir(tempDirs.pop()!);
    }
  });

  test("delivers collaborator account/origin to hooks & RPCs, enforces contract permissions, runs paseo.access eviction, and emits audit hooks", async () => {
    const root = await createTempDir("paseo-plugin-access-e2e-");
    const workspaceDir = await createTempDir("paseo-plugin-access-ws-");
    const pluginDir = path.join(root, "access-plugin");
    const wrapScript = path.join(root, "wrap.mjs");
    tempDirs.push(root, workspaceDir);
    await mkdir(pluginDir, { recursive: true });

    await writeFile(
      wrapScript,
      `import { spawn } from "node:child_process";
const [command, ...args] = process.argv.slice(2);
const child = spawn(command, args, {
  stdio: "inherit",
  env: { ...process.env, PASEO_WRAP_TAG: "wrapped" },
});
child.on("exit", (code) => process.exit(code ?? 0));
`,
    );

    await writeFile(
      path.join(pluginDir, "paseo-plugin.json"),
      JSON.stringify({
        id: "access-e2e",
        requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
      }),
    );

    await writeFile(
      path.join(pluginDir, "index.server.ts"),
      `import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const emptyInput = z.object({});
const anyRecord = z.record(z.string(), z.unknown());

const whoami = defineRpc({
  name: "whoami",
  permissions: ["workspace.read"],
  input: emptyInput,
  output: z.object({ accountId: z.string(), service: z.boolean(), label: z.string(), team: z.string().nullable(), origin: anyRecord }),
});

const adminOnly = defineRpc({ name: "admin.only", input: emptyInput, output: z.object({ ok: z.boolean() }) });

const collabFeed = defineSubscription({
  name: "collab.feed",
  permissions: ["workspace.read"],
  input: emptyInput,
  event: z.object({ accountId: z.string(), sessionId: z.string().optional() }),
});

const adminFeed = defineSubscription({ name: "admin.feed", input: emptyInput, event: z.object({ ok: z.boolean() }) });

const manageAccess = defineRpc({
  name: "manage.access",
  input: z.object({
    action: z.enum(["upsert", "evict", "revoke"]),
    provider: z.string().optional(),
    subject: z.string().optional(),
    label: z.string().optional(),
    permissions: z.array(z.string()).optional(),
    team: z.string().optional(),
    accountId: z.string().optional(),
  }),
  output: anyRecord,
});

const getRecords = defineRpc({
  name: "get.records",
  input: emptyInput,
  output: z.object({ hooks: z.array(z.unknown()), audits: z.array(z.unknown()) }),
});

export default function contribute(server) {
  const hooks = [];
  const audits = [];

  server.handle(whoami, (_input, { account, origin }) => ({
    accountId: account.id,
    service: account.service,
    label: account.label,
    team: typeof account.metadata.team === "string" ? account.metadata.team : null,
    origin: {
      ...(origin.sessionId ? { sessionId: origin.sessionId } : {}),
      ...(origin.transport ? { transport: origin.transport } : {}),
    },
  }));

  server.handle(adminOnly, () => ({ ok: true }));

  server.handle(collabFeed, (_input, { push, account, origin }) => {
    void push({ accountId: account.id, ...(origin.sessionId ? { sessionId: origin.sessionId } : {}) });
    return () => {};
  });

  server.handle(adminFeed, (_input, { push }) => {
    void push({ ok: true });
    return () => {};
  });

  server.handle(manageAccess, async (input, { paseo }) => {
    if (input.action === "upsert") {
      const account = await paseo.access.accounts.upsertExternal({
        provider: input.provider,
        subject: input.subject,
        label: input.label,
        permissions: input.permissions,
        metadata: { team: input.team },
      });
      return { accountId: account.id, label: account.label };
    }
    if (input.action === "evict") {
      const result = await paseo.access.sessions.evict({ accountId: input.accountId });
      return { evicted: result.evicted };
    }
    await paseo.access.accounts.revoke(input.accountId);
    return { revoked: true };
  });

  server.handle(getRecords, () => ({ hooks, audits }));

  server.addHook("agent.open.before", async ({ request }, { account, origin }) => {
    const team = typeof account.metadata.team === "string" ? account.metadata.team : "none";
    hooks.push({ hook: "agent.open.before", account, origin, agentId: request.agentId });
    return {
      ...request,
      env: { ...request.env, PASEO_ACTOR_ID: account.id, PASEO_ACTOR_TEAM: team },
    };
  });

  server.addHook("terminal.create.before", async ({ request }, { account, origin }) => {
    const team = typeof account.metadata.team === "string" ? account.metadata.team : "none";
    hooks.push({ hook: "terminal.create.before", account, origin, name: request.name });
    return {
      ...request,
      env: { ...request.env, PASEO_TERM_LABEL: account.label, PASEO_TERM_TEAM: team },
      wrap: [${JSON.stringify(process.execPath)}, ${JSON.stringify(wrapScript)}],
    };
  });

  for (const name of [
    "access.admit.after",
    "access.session.close.after",
    "access.account.change.after",
    "access.invitation.change.after",
    "access.policy.change.after",
    "access.denied.after",
  ]) {
    server.addHook(name, async (payload, { account, origin }) => {
      audits.push({ hook: name, payload, accountId: account.id, origin });
    });
  }

  return () => {};
}
`,
    );

    const capturedAgentLaunches: Array<{ env: Record<string, string> | undefined }> = [];
    const daemon = await createTestPaseoDaemon({
      agentClients: createTestAgentClients({
        beforeCreateSession: async (_config, launchContext) => {
          capturedAgentLaunches.push({ env: launchContext?.env });
        },
      }),
    });
    daemons.push(daemon);

    const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;
    const serverId = daemon.daemon.getServerId();

    const ownerClient = new DaemonClient({
      url: wsUrl,
      clientId: "cid_owner_e2e",
      deviceKeyStore: createMemoryDeviceKeyStore(),
      deviceLabel: "Owner Mac",
      reconnect: { enabled: false },
    });
    clients.push(ownerClient);
    await ownerClient.connect();
    await ownerClient.patchDaemonConfig({ pluginsEnabled: true });
    const installed = await ownerClient.installDirectoryPlugin(pluginDir);
    expect(installed.status).toBe("running");

    // 1. Protect daemon & provision Alice via plugin paseo.access.accounts.upsertExternal
    await ownerClient.setAccessPolicy({ mode: "protected" });
    const provisioned = (await ownerClient.invokePluginRpc("access-e2e", "manage.access", {
      action: "upsert",
      provider: "okta",
      subject: "alice-sub",
      label: "Alice",
      permissions: [...ACCESS_PERMISSION_PRESETS.collaborator],
      team: "alpha",
    })) as { accountId: string; label: string };
    expect(provisioned.label).toBe("Alice");
    const aliceAccountId = provisioned.accountId;

    const updated = (await ownerClient.invokePluginRpc("access-e2e", "manage.access", {
      action: "upsert",
      provider: "okta",
      subject: "alice-sub",
      label: "Alice Cooper",
      permissions: [...ACCESS_PERMISSION_PRESETS.collaborator],
      team: "platform",
    })) as { accountId: string; label: string };
    expect(updated).toEqual({ accountId: aliceAccountId, label: "Alice Cooper" });

    // Trigger a rejected admission audit via bogus invite
    const rejectedClient = new DaemonClient({
      url: wsUrl,
      clientId: "cid_bogus",
      deviceKeyStore: createMemoryDeviceKeyStore(),
      invite: "inv_invalid_token",
      reconnect: { enabled: false },
    });
    clients.push(rejectedClient);
    await expect(rejectedClient.connect()).rejects.toThrow();

    // Invite Alice onto the external account and connect as Alice
    const invite = await ownerClient.createAccessInvitation({
      targetKind: "existing_account",
      targetAccountId: aliceAccountId,
    });
    const aliceClient = new DaemonClient({
      url: wsUrl,
      clientId: "cid_alice_e2e",
      deviceKeyStore: createMemoryDeviceKeyStore(),
      deviceLabel: "Alice Laptop",
      invite: invite.token,
      serverId,
      reconnect: { enabled: false },
    });
    clients.push(aliceClient);
    await aliceClient.connect();

    // 2. Collaborator can call workspace.read RPC/subscription, sees her account & origin,
    //    and is denied default daemon.manage RPC/subscription.
    const whoami = (await aliceClient.invokePluginRpc("access-e2e", "whoami", {})) as {
      accountId: string;
      service: boolean;
      label: string;
      team: string | null;
      origin: { sessionId?: string; transport?: string };
    };
    expect(whoami).toMatchObject({
      accountId: aliceAccountId,
      service: false,
      label: "Alice Cooper",
      team: "platform",
      origin: {
        sessionId: expect.any(String),
        transport: "direct",
      },
    });

    const subEvents: unknown[] = [];
    const collabSub = aliceClient.observePluginRpc("access-e2e", "collab.feed", {});
    collabSub.subscribe({
      snapshot: () => undefined,
      update: (message) => {
        if (message.type === "plugin.rpc.event") subEvents.push(message.payload.event);
      },
    });
    await collabSub.ready;
    await expect
      .poll(() => subEvents, { timeout: 10_000 })
      .toEqual([{ accountId: aliceAccountId, sessionId: whoami.origin.sessionId }]);
    await collabSub.release();

    await expect(aliceClient.invokePluginRpc("access-e2e", "admin.only", {})).rejects.toThrow();
    const deniedSub = aliceClient.observePluginRpc("access-e2e", "admin.feed", {});
    await expect(deniedSub.ready).rejects.toThrow();

    // 3. Per-user agent.open.before & terminal.create.before see Alice's account + metadata
    const createdWs = await aliceClient.createWorkspace({
      source: { kind: "directory", path: workspaceDir },
    });
    if (!createdWs.workspace) {
      throw new Error("Expected Alice's createWorkspace call to return a workspace");
    }
    const workspaceId = createdWs.workspace.id;

    await aliceClient.createAgent({
      provider: "claude",
      cwd: workspaceDir,
      workspaceId,
    });
    expect(capturedAgentLaunches.at(-1)?.env).toMatchObject({
      PASEO_ACTOR_ID: aliceAccountId,
      PASEO_ACTOR_TEAM: "platform",
    });

    const aliceApi = createPaseoApi(aliceClient);
    const terminal = await aliceApi.terminals.create({
      workspaceId,
      name: "CollabTerm",
      command: process.execPath,
      args: [
        "-e",
        "console.log(process.env.PASEO_TERM_LABEL + ':' + process.env.PASEO_TERM_TEAM + ':' + process.env.PASEO_WRAP_TAG); setInterval(() => {}, 1000);",
      ],
    });
    await expect
      .poll(async () => (await terminal.capture({ stripAnsi: true })).lines.join("\n"), {
        timeout: 10_000,
      })
      .toContain("Alice Cooper:platform:wrapped");

    // 4. Plugin calls paseo.access.sessions.evict and disconnects Alice immediately, then revokes
    const aliceDisconnected = new Promise<void>((resolve) => {
      const unsub = aliceClient.subscribeConnectionStatus((state) => {
        if (state.status === "disconnected") {
          unsub();
          resolve();
        }
      });
    });
    const evicted = (await ownerClient.invokePluginRpc("access-e2e", "manage.access", {
      action: "evict",
      accountId: aliceAccountId,
    })) as { evicted: number };
    expect(evicted).toEqual({ evicted: 1 });
    await aliceDisconnected;

    const revoked = (await ownerClient.invokePluginRpc("access-e2e", "manage.access", {
      action: "revoke",
      accountId: aliceAccountId,
    })) as { revoked: boolean };
    expect(revoked).toEqual({ revoked: true });

    // 5. Verify recorded hooks & audit events with exact targets, actors, and IDs
    const expectedRecords = () =>
      ownerClient.invokePluginRpc("access-e2e", "get.records", {}) as Promise<{
        hooks: Array<{ hook: string; account: { id: string; metadata: Record<string, unknown> } }>;
        audits: Array<{
          hook: string;
          payload: Record<string, unknown>;
          accountId: string;
          origin: { sessionId?: string; transport?: string };
        }>;
      }>;
    const expectedHooks = [
      expect.objectContaining({
        hook: "agent.open.before",
        account: expect.objectContaining({ id: aliceAccountId, metadata: { team: "platform" } }),
      }),
      expect.objectContaining({
        hook: "terminal.create.before",
        account: expect.objectContaining({ id: aliceAccountId, metadata: { team: "platform" } }),
      }),
    ];
    const expectedAudits = [
      expect.objectContaining({
        hook: "access.admit.after",
        accountId: aliceAccountId,
        origin: { sessionId: whoami.origin.sessionId, transport: "direct" },
        payload: expect.objectContaining({ outcome: "admitted", transport: "direct" }),
      }),
      expect.objectContaining({
        hook: "access.admit.after",
        accountId: "system",
        payload: expect.objectContaining({ outcome: "rejected", reason: "invalid_invite" }),
      }),
      expect.objectContaining({
        hook: "access.denied.after",
        accountId: aliceAccountId,
        payload: { operation: "access-e2e.admin.only", reason: "insufficient_permissions" },
      }),
      expect.objectContaining({
        hook: "access.denied.after",
        accountId: aliceAccountId,
        payload: { operation: "access-e2e.admin.feed", reason: "insufficient_permissions" },
      }),
      expect.objectContaining({
        hook: "access.account.change.after",
        accountId: "plugin:access-e2e",
        payload: { action: "created", targetAccountId: aliceAccountId },
      }),
      expect.objectContaining({
        hook: "access.account.change.after",
        accountId: "plugin:access-e2e",
        payload: { action: "updated", targetAccountId: aliceAccountId },
      }),
      expect.objectContaining({
        hook: "access.account.change.after",
        accountId: "plugin:access-e2e",
        payload: { action: "revoked", targetAccountId: aliceAccountId },
      }),
      expect.objectContaining({
        hook: "access.invitation.change.after",
        accountId: aliceAccountId,
        payload: {
          action: "redeemed",
          invitationId: invite.invitation.id,
          targetAccountId: aliceAccountId,
        },
      }),
      expect.objectContaining({
        hook: "access.policy.change.after",
        accountId: "owner",
        payload: expect.objectContaining({
          previousPolicy: expect.objectContaining({ mode: "open" }),
          policy: expect.objectContaining({ mode: "protected" }),
        }),
      }),
      expect.objectContaining({
        hook: "access.session.close.after",
        accountId: aliceAccountId,
        payload: expect.objectContaining({
          sessionId: whoami.origin.sessionId,
          reason: "revoked",
        }),
      }),
    ];
    await expect.poll(expectedRecords, { timeout: 10_000 }).toEqual({
      hooks: expect.arrayContaining(expectedHooks),
      audits: expect.arrayContaining(expectedAudits),
    });
  }, 60_000);
});
