import { writeFile } from "node:fs/promises";
import path from "node:path";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createMemoryDeviceKeyStore, generateDeviceKeypair } from "@getpaseo/client";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import type { AgentLaunchContext } from "../agent/agent-sdk-types.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { ownerRequest } from "../test-utils/owner-request.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

interface HookRecord {
  hook: string;
  agentId?: string;
  provider?: string;
  turnId?: string | null;
  requestId?: string;
  name?: string | null;
  account: {
    id: string;
    service: boolean;
    label: string;
    permissions: string[];
    metadata: Record<string, unknown>;
  };
  origin: { sessionId?: string; agentId?: string; transport?: string };
}

interface TurnGate {
  reached: Promise<void>;
  release: () => void;
  signalReached: () => void;
  promise: Promise<void>;
}

function createTurnGate(): TurnGate {
  let signalReached!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((res) => {
    signalReached = res;
  });
  const promise = new Promise<void>((res) => {
    release = res;
  });
  return { reached, release, signalReached, promise };
}

async function waitForHookRecords(
  client: DaemonClient,
  pluginId: string,
  predicate: (records: HookRecord[]) => boolean,
  label = "expected plugin hook records",
): Promise<HookRecord[]> {
  let latest: HookRecord[] = [];
  try {
    await expect
      .poll(
        async () => {
          const logs = await client.getPluginLogs(pluginId);
          latest = logs
            .filter((entry) => entry.message.startsWith('{"hook":'))
            .map((entry) => JSON.parse(entry.message) as HookRecord);
          return predicate(latest);
        },
        { timeout: 15_000 },
      )
      .toBe(true);
  } catch (error) {
    const tail = latest.slice(-15);
    throw new Error(
      `Timed out waiting for ${label}. Observed recent records (${latest.length} total):\n${JSON.stringify(tail, null, 2)}`,
      { cause: error },
    );
  }
  return latest;
}

async function connectCollaborator(input: {
  port: number;
  version: string;
  inviteToken: string;
  clientId: string;
}): Promise<DaemonClient> {
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${input.port}/ws`,
    appVersion: input.version,
    clientId: input.clientId,
    invite: input.inviteToken,
    deviceKeyStore: createMemoryDeviceKeyStore(generateDeviceKeypair()),
    capabilities: { [CLIENT_CAPS.deviceAuth]: true, [CLIENT_CAPS.evolvableHelloRejection]: true },
  });
  await client.connect();
  return client;
}

test("propagates caller identity across launchWrap, queues, service callers, mixed batches, cross-account steer, delegation, and providerSwitch", async () => {
  const pluginDirectory = await createTempDir("paseo-caller-plugin-");
  const workspaceDirectory = await createTempDir("paseo-caller-workspace-");
  const version = resolveDaemonVersion(import.meta.url);
  const launches: Array<{ provider: string; context?: AgentLaunchContext }> = [];
  const gatesByPrompt = new Map<string, TurnGate>();
  const registerGate = (promptText: string): TurnGate => {
    const gate = createTurnGate();
    gatesByPrompt.set(promptText, gate);
    return gate;
  };
  const permissionGate = createTurnGate();
  const permissionDelivered = createTurnGate();
  let holdPermissionResolve = false;
  let steeredCount = 0;

  await writeFile(
    path.join(pluginDirectory, "paseo-plugin.json"),
    JSON.stringify({ id: "caller-guard", requirements: { paseo: `>=${version}` } }),
  );
  await writeFile(
    path.join(pluginDirectory, "index.server.ts"),
    `import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const queueAsService = defineRpc({
  name: "queue-as-service",
  permissions: ["daemon.manage"],
  input: z.object({ agentId: z.string(), prompt: z.string() }),
  output: z.object({ ok: z.boolean() }),
});

export default function contribute(server) {
  const record = (hook, extra, ctx) => {
    console.log(JSON.stringify({
      hook,
      ...extra,
      account: ctx.account,
      origin: ctx.origin,
    }));
  };
  const wrapFor = (account) => [${JSON.stringify(process.execPath)}, "-e", "process.exit(0)", account.id];

  server.addHook("agent.create.before", ({ request }, ctx) => {
    record("agent.create.before", { provider: request.config.provider }, ctx);
    return request;
  });
  server.addHook("agent.create.after", ({ agent }, ctx) => {
    record("agent.create.after", { agentId: agent.id, provider: agent.provider }, ctx);
  });
  server.addHook("agent.open.before", ({ request }, ctx) => {
    record("agent.open.before", { agentId: request.agentId, provider: request.provider }, ctx);
    return {
      ...request,
      env: {
        ...request.env,
        PASEO_CALLER_ID: ctx.account.id,
        PASEO_CALLER_DEPT: String(ctx.account.metadata?.dept ?? ""),
      },
      wrap: wrapFor(ctx.account),
    };
  });
  server.addHook("agent.turn.before", ({ agent, turnId }, ctx) => {
    record("agent.turn.before", { agentId: agent.id, provider: agent.provider, turnId }, ctx);
  });
  server.addHook("agent.turn.after", ({ agent, turnId }, ctx) => {
    record("agent.turn.after", { agentId: agent.id, provider: agent.provider, turnId }, ctx);
  });
  server.addHook("agent.permission.before", ({ agent, request }, ctx) => {
    record("agent.permission.before", { agentId: agent.id, requestId: request.id }, ctx);
  });
  server.addHook("agent.permission.after", ({ agent, requestId }, ctx) => {
    record("agent.permission.after", { agentId: agent.id, requestId }, ctx);
  });
  server.addHook("agent.archive.after", ({ agent }, ctx) => {
    record("agent.archive.after", { agentId: agent.id }, ctx);
  });
  server.addHook("terminal.create.before", ({ request }, ctx) => {
    record("terminal.create.before", { name: request.name }, ctx);
    return {
      ...request,
      env: { ...request.env, PASEO_CALLER_ID: ctx.account.id },
      wrap: wrapFor(ctx.account),
    };
  });
  server.handle(queueAsService, async (input) => {
    await server.paseo.agents.ref(input.agentId).send(input.prompt, {
      activeTurnBehavior: "queue",
    });
    return { ok: true };
  });
  return () => {};
}
`,
  );

  const clientOptions = {
    supportsLaunchWrap: true,
    onLaunch: (launch: { provider: string; context?: AgentLaunchContext }) => {
      launches.push({ provider: launch.provider, context: launch.context });
    },
    beforeTurnComplete: async (prompt: unknown) => {
      const text = typeof prompt === "string" ? prompt : "";
      for (const [marker, gate] of gatesByPrompt) {
        if (text.includes(marker)) {
          gate.signalReached();
          await gate.promise;
          gatesByPrompt.delete(marker);
          return;
        }
      }
    },
    steerActiveTurn: async () => {
      steeredCount += 1;
      return { status: "accepted" as const };
    },
    beforePermissionResolve: async () => {
      if (!holdPermissionResolve) return;
      permissionGate.signalReached();
      await permissionGate.promise;
    },
    onPermissionResolvedDelivered: () => {
      if (!holdPermissionResolve) return;
      permissionDelivered.signalReached();
    },
  };
  const daemon = await createTestPaseoDaemon({
    daemonVersion: version,
    agentClients: {
      claude: createTestAgentClient("claude", clientOptions),
      codex: createTestAgentClient("codex", clientOptions),
      opencode: createTestAgentClient("opencode", clientOptions),
    },
  });

  const owner = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: version,
    clientId: "clid_owner_caller_e2e",
    deviceKeyStore: createMemoryDeviceKeyStore(generateDeviceKeypair()),
    capabilities: { [CLIENT_CAPS.deviceAuth]: true, [CLIENT_CAPS.evolvableHelloRejection]: true },
  });
  let alice: DaemonClient | undefined;
  let bob: DaemonClient | undefined;
  let mcp: Client | undefined;

  try {
    await owner.connect();
    await owner.fetchAgents({ subscribe: {} });
    await owner.patchDaemonConfig({ pluginsEnabled: true });
    expect((await owner.installDirectoryPlugin(pluginDirectory)).status).toBe("running");

    await owner.setAccessPolicy({ mode: "protected" });
    const aliceInvite = await owner.createAccessInvitation({
      targetKind: "new_account",
      targetLabel: "Alice",
      targetPermissions: ["workspace.read", "workspace.write"],
    });
    const bobInvite = await owner.createAccessInvitation({
      targetKind: "new_account",
      targetLabel: "Bob",
      targetPermissions: ["workspace.read", "workspace.write"],
    });
    alice = await connectCollaborator({
      port: daemon.port,
      version,
      inviteToken: aliceInvite.token,
      clientId: "clid_alice_caller_e2e",
    });
    bob = await connectCollaborator({
      port: daemon.port,
      version,
      inviteToken: bobInvite.token,
      clientId: "clid_bob_caller_e2e",
    });

    const aliceId = (await alice.getAccessStatus()).currentAccount.id;
    const bobId = (await bob.getAccessStatus()).currentAccount.id;
    // Stamp metadata on Alice via wire RPC so we verify ctx.account.metadata reaches agent.open.before.
    await owner.updateAccessAccount({
      accountId: aliceId,
      metadata: { dept: "platform" },
    });
    await owner.updateAccessAccount({
      accountId: "plugin:caller-guard",
      permissions: ["workspace.read", "workspace.write", "daemon.manage"],
    });

    const opened = await owner.openProject(workspaceDirectory);
    const workspaceId = opened.workspace!.id;

    // 1. Per-user launchWrap + env on agent.open.before and terminal.create.before.
    const agent = await alice.createAgent({
      workspaceId,
      config: { provider: "claude", model: "sonnet", cwd: workspaceDirectory },
      prompt: "Alice turn 1",
    });
    expect(launches[0]?.context?.env).toMatchObject({
      PASEO_CALLER_ID: aliceId,
      PASEO_CALLER_DEPT: "platform",
    });
    expect(launches[0]?.context?.wrap?.at(-1)).toBe(aliceId);

    const terminalRes = await alice.createTerminal(workspaceDirectory, "AliceTerm", undefined, {
      workspaceId,
    });
    expect(terminalRes.error).toBeNull();
    await waitForHookRecords(
      owner,
      "caller-guard",
      (rows) =>
        rows.some(
          (row) =>
            row.hook === "terminal.create.before" &&
            row.name === "AliceTerm" &&
            row.account.id === aliceId &&
            row.origin.transport === "direct",
        ) &&
        rows.some(
          (row) =>
            row.hook === "agent.open.before" &&
            row.agentId === agent.id &&
            row.account.id === aliceId &&
            row.account.metadata.dept === "platform",
        ),
    );
    await owner.waitForFinish(agent.id, 10_000);

    // 2. Alice finishes a turn -> Bob queues a prompt -> Bob's turn attributes to Bob (never Alice).
    await bob.sendAgentMessage(agent.id, "Bob follow-up", { activeTurnBehavior: "queue" });
    await owner.waitForFinish(agent.id, 10_000);
    await waitForHookRecords(owner, "caller-guard", (rows) =>
      rows.some(
        (row) =>
          row.hook === "agent.turn.before" && row.agentId === agent.id && row.account.id === bobId,
      ),
    );

    // 3. Service account (plugin:caller-guard) queues a prompt -> hooks see plugin:caller-guard,
    // while user_message.author omits human attribution.
    await owner.invokePluginRpc("caller-guard", "queue-as-service", {
      agentId: agent.id,
      prompt: "Service queued prompt",
    });
    await owner.waitForFinish(agent.id, 10_000);
    await waitForHookRecords(owner, "caller-guard", (rows) =>
      rows.some(
        (row) =>
          row.hook === "agent.turn.before" &&
          row.agentId === agent.id &&
          row.account.id === "plugin:caller-guard" &&
          row.account.service === true,
      ),
    );
    const serviceTimeline = await owner.fetchAgentTimeline(agent.id, { projection: "projected" });
    const serviceMsg = serviceTimeline.entries.find(
      (entry) => entry.item.type === "user_message" && entry.item.text === "Service queued prompt",
    );
    expect(serviceMsg?.item.type === "user_message" ? serviceMsg.item.author : "missing").toBe(
      undefined,
    );

    // 4a. Mixed multi-author queued batch (Alice + Bob) downgrades to "system" with intersected permissions.
    const seenTurnIds = new Set<string>();
    const recordSeenTurns = (rows: HookRecord[]) => {
      for (const row of rows) {
        if (row.agentId === agent.id && row.turnId) seenTurnIds.add(row.turnId);
      }
    };
    recordSeenTurns(await waitForHookRecords(owner, "caller-guard", () => true));
    await owner.updateAccessAccount({ accountId: bobId, permissions: ["workspace.read"] });
    const gateA = registerGate("Alice holds turn");
    await alice.sendAgentMessage(agent.id, "Alice holds turn");
    await gateA.reached;
    const gateARows = await waitForHookRecords(
      owner,
      "caller-guard",
      (rows) =>
        rows.some(
          (row) =>
            row.hook === "agent.turn.before" &&
            row.agentId === agent.id &&
            row.turnId &&
            !seenTurnIds.has(row.turnId),
        ),
      "Alice gateA turn.before",
    );
    recordSeenTurns(gateARows);
    await alice.sendAgentMessage(agent.id, "Batch item Alice", { activeTurnBehavior: "queue" });
    // Temporarily give Bob write just to enqueue, then narrow Bob back to read before dispatch.
    await owner.updateAccessAccount({
      accountId: bobId,
      permissions: ["workspace.read", "workspace.write"],
    });
    await bob.sendAgentMessage(agent.id, "Batch item Bob", { activeTurnBehavior: "queue" });
    await owner.updateAccessAccount({ accountId: bobId, permissions: ["workspace.read"] });
    gateA.release();
    const batchRows = await waitForHookRecords(
      owner,
      "caller-guard",
      (rows) =>
        rows.some(
          (row) =>
            row.hook === "agent.turn.before" &&
            row.agentId === agent.id &&
            row.turnId &&
            !seenTurnIds.has(row.turnId) &&
            row.account.id === "system" &&
            row.account.service === true &&
            row.account.permissions.includes("workspace.read") &&
            !row.account.permissions.includes("workspace.write"),
        ),
      "mixed batch turn.before downgraded to system with workspace.read only",
    );
    recordSeenTurns(batchRows);
    await owner.waitForFinish(agent.id, 10_000);

    // 4b. Cross-account steer (Alice active with RW+daemon.read, Bob steers with RW) downgrades
    // active caller to "system" with intersected permissions ["workspace.read", "workspace.write"].
    await owner.updateAccessAccount({
      accountId: aliceId,
      permissions: ["workspace.read", "workspace.write", "daemon.read"],
    });
    await owner.updateAccessAccount({
      accountId: bobId,
      permissions: ["workspace.read", "workspace.write"],
    });
    const gateB = registerGate("Alice steer target");
    await alice.sendAgentMessage(agent.id, "Alice steer target");
    await gateB.reached;
    const steerBeforeRows = await waitForHookRecords(
      owner,
      "caller-guard",
      (rows) =>
        rows.some(
          (row) =>
            row.hook === "agent.turn.before" &&
            row.agentId === agent.id &&
            row.turnId &&
            !seenTurnIds.has(row.turnId),
        ),
      "Alice steer target turn.before",
    );
    const steerTurnId = steerBeforeRows.find(
      (row) =>
        row.hook === "agent.turn.before" &&
        row.agentId === agent.id &&
        row.turnId &&
        !seenTurnIds.has(row.turnId),
    )!.turnId!;
    seenTurnIds.add(steerTurnId);
    await bob.sendAgentMessage(agent.id, "Bob steers in", { activeTurnBehavior: "steer" });
    await expect.poll(() => steeredCount, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
    gateB.release();
    await owner.waitForFinish(agent.id, 10_000);
    await waitForHookRecords(
      owner,
      "caller-guard",
      (rows) =>
        rows.some(
          (row) =>
            row.hook === "agent.turn.after" &&
            row.agentId === agent.id &&
            row.turnId === steerTurnId &&
            row.account.id === "system" &&
            row.account.service === true &&
            row.account.permissions.includes("workspace.read") &&
            row.account.permissions.includes("workspace.write") &&
            !row.account.permissions.includes("daemon.read"),
        ),
      "cross-account steer turn.after downgraded to system with RW only",
    );

    // 4c. Permission handoff: Alice starts a turn that requests permission; Bob responds while
    // permission_resolved emits in flight (buffered). agent.permission.before attributes to Alice
    // and agent.permission.after attributes to Bob.
    holdPermissionResolve = true;
    await alice.sendAgentMessage(
      agent.id,
      'create a file named "caller-perm.txt" with the content "ok"',
    );
    const permBeforeRows = await waitForHookRecords(
      owner,
      "caller-guard",
      (rows) =>
        rows.some(
          (row) =>
            row.hook === "agent.permission.before" &&
            row.agentId === agent.id &&
            Boolean(row.requestId),
        ),
      "agent.permission.before for Alice's turn",
    );
    const permBefore = permBeforeRows.find(
      (row) => row.hook === "agent.permission.before" && row.agentId === agent.id,
    )!;
    expect(permBefore.account.id).toBe(aliceId);
    const requestId = permBefore.requestId!;
    await bob.respondToPermission(agent.id, requestId, { behavior: "allow" });
    await permissionGate.reached;
    // Wait until the provider has synchronously delivered permission_resolved to subscribers
    // (where onStreamPermissionResolved buffers it) before allowing respondToPermission to return.
    await permissionDelivered.reached;
    permissionGate.release();
    holdPermissionResolve = false;
    await owner.waitForFinish(agent.id, 10_000);
    await waitForHookRecords(
      owner,
      "caller-guard",
      (rows) =>
        rows.some(
          (row) =>
            row.hook === "agent.permission.after" &&
            row.agentId === agent.id &&
            row.requestId === requestId &&
            row.account.id === bobId,
        ),
      "agent.permission.after attributed to Bob after buffered resolution",
    );

    // 5a. Multi-hop create_agent delegation: Alice's active agent spawns a child agent ->
    // child create/open/turn-1 hooks attribute to Alice with origin.agentId = parent.id.
    // Also verify send_agent_prompt from a parent whose turn started without daemon.read
    // never widens back to daemon.read after Alice's account gains daemon.read.
    await owner.updateAccessAccount({
      accountId: aliceId,
      permissions: ["workspace.read", "workspace.write"],
    });
    const gateC = registerGate("Alice spawns child");
    await alice.sendAgentMessage(agent.id, "Alice spawns child");
    await gateC.reached;
    await owner.updateAccessAccount({
      accountId: aliceId,
      permissions: ["workspace.read", "workspace.write", "daemon.read"],
    });
    mcp = new Client({ name: "caller-delegation-test", version: "1" });
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${daemon.port}/_internal/mcp/agents?callerAgentId=${agent.id}`),
        { requestInit: ownerRequest(daemon.ownerEndpoint!) },
      ),
    );
    const childResult = await mcp.callTool({
      name: "create_agent",
      arguments: {
        provider: "claude/sonnet",
        title: "Delegated child",
        initialPrompt: "Child turn 1",
        settings: { modeId: "default" },
      },
    });
    expect(childResult.isError).not.toBe(true);
    const childId = (childResult.structuredContent as { agentId: string }).agentId;
    await owner.waitForFinish(childId, 10_000);
    const firstChildRows = await waitForHookRecords(
      owner,
      "caller-guard",
      (rows) =>
        rows.some((row) => row.hook === "agent.create.after" && row.agentId === childId) &&
        rows.some((row) => row.hook === "agent.open.before" && row.agentId === childId) &&
        rows.some(
          (row) => row.hook === "agent.turn.before" && row.agentId === childId && row.turnId,
        ),
    );
    const childTurnOne = firstChildRows.find(
      (row) => row.hook === "agent.turn.before" && row.agentId === childId,
    )!;
    const childCreate = firstChildRows.find(
      (row) => row.hook === "agent.create.after" && row.agentId === childId,
    );
    const childOpen = firstChildRows.find(
      (row) => row.hook === "agent.open.before" && row.agentId === childId,
    );
    expect(childCreate?.account.id).toBe(aliceId);
    expect(childCreate?.origin.agentId).toBe(agent.id);
    expect(childOpen?.account.id).toBe(aliceId);
    expect(childOpen?.origin.agentId).toBe(agent.id);
    expect(childTurnOne.account.id).toBe(aliceId);
    expect(childTurnOne.origin.agentId).toBe(agent.id);
    const delegatedSend = await mcp.callTool({
      name: "send_agent_prompt",
      arguments: {
        agentId: childId,
        prompt: "Bounded delegated prompt",
        activeTurnBehavior: "queue",
      },
    });
    expect(delegatedSend.isError).not.toBe(true);
    gateC.release();
    await owner.waitForFinish(agent.id, 10_000);
    await owner.waitForFinish(childId, 10_000);
    await waitForHookRecords(
      owner,
      "caller-guard",
      (rows) =>
        rows.some(
          (row) =>
            row.hook === "agent.turn.before" &&
            row.agentId === childId &&
            row.turnId &&
            row.turnId !== childTurnOne.turnId &&
            row.account.id === aliceId &&
            !row.account.permissions.includes("daemon.read"),
        ),
      "bounded delegated turn.before without daemon.read",
    );

    // 5b. Resuming an unloaded agent preserves the initiating prompt sender on agent.open.before.
    await daemon.daemon.agentManager.closeAgent(childId);
    await bob.sendAgentMessage(childId, "Bob resumes closed child");
    await owner.waitForFinish(childId, 10_000);
    await waitForHookRecords(
      owner,
      "caller-guard",
      (rows) =>
        rows.some(
          (row) =>
            row.hook === "agent.open.before" && row.agentId === childId && row.account.id === bobId,
        ),
      "agent.open.before for Bob resuming closed child",
    );

    // 5c. providerSwitch preserves the initiating caller on target open and turn 1.
    const switched = await alice.switchAgentProvider(agent.id, {
      provider: "codex",
      model: "gpt-5.4-mini",
    });
    expect(switched.agent.id).toBe(agent.id);
    await alice.sendAgentMessage(agent.id, "Alice continues on codex");
    await owner.waitForFinish(agent.id, 10_000);
    await waitForHookRecords(
      owner,
      "caller-guard",
      (rows) =>
        rows.some(
          (row) =>
            row.hook === "agent.open.before" &&
            row.agentId === agent.id &&
            row.provider === "codex" &&
            row.account.id === aliceId,
        ) &&
        rows.some(
          (row) =>
            row.hook === "agent.turn.before" &&
            row.agentId === agent.id &&
            row.provider === "codex" &&
            row.account.id === aliceId,
        ),
    );

    // 5d. Archiving parent as Alice cascades Alice's caller to the child's agent.archive.after.
    await alice.archiveAgent(agent.id);
    await waitForHookRecords(
      owner,
      "caller-guard",
      (rows) =>
        rows.some(
          (row) =>
            row.hook === "agent.archive.after" &&
            row.agentId === agent.id &&
            row.account.id === aliceId,
        ) &&
        rows.some(
          (row) =>
            row.hook === "agent.archive.after" &&
            row.agentId === childId &&
            row.account.id === aliceId,
        ),
    );
  } finally {
    for (const gate of gatesByPrompt.values()) {
      gate.signalReached();
      gate.release();
    }
    permissionGate.signalReached();
    permissionGate.release();
    permissionDelivered.signalReached();
    permissionDelivered.release();
    gatesByPrompt.clear();
    await mcp?.close().catch(() => undefined);
    await bob?.close().catch(() => undefined);
    await alice?.close().catch(() => undefined);
    await owner.close().catch(() => undefined);
    await daemon.close();
  }
}, 90_000);
