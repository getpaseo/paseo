import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { WebSocket } from "ws";
import { createPaseoApi, DaemonRpcError } from "@getpaseo/client";
import { ArchivedWorkspaceHead } from "@getpaseo/protocol/sync/resources";
import { expect, test } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { hashDaemonPassword } from "../auth.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import {
  makeOwnerIpcClient,
  makeTestDaemonClient,
  waitForCondition,
  writeTestPlugin,
} from "./test-fixtures/access-e2e-harness.js";
import { createAttentionLog } from "./test-fixtures/attention-log.js";
import { createImportableAgentClient } from "./test-fixtures/importable-agent-client.js";

const VERSION = resolveDaemonVersion(import.meta.url);

async function expectAccessDenied(promise: Promise<unknown>, label: string): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, `${label} should fail with access_denied`).toBeInstanceOf(DaemonRpcError);
  expect((caught as DaemonRpcError).code, label).toBe("access_denied");
}

test("daemon-enforced SessionScope isolates projects, workspaces, agents, terminals, files, sync, HTTP downloads, ctx.paseo, and live setScope", async () => {
  const root = await createTempDir("paseo-scope-e2e-");
  const dirA = path.join(root, "dirA");
  const dirASibling = path.join(root, "dirA-evil");
  const dirB = path.join(root, "dirB");
  const subDirA = path.join(dirA, "sub");
  const paseoHomeRoot = path.join(root, "daemon");
  const schedulesDir = path.join(paseoHomeRoot, ".paseo", "schedules");
  const missingScheduleId = "88888888";
  const missingWorkspaceId = "wks_missing";
  await Promise.all([
    mkdir(subDirA, { recursive: true }),
    mkdir(dirASibling, { recursive: true }),
    mkdir(dirB, { recursive: true }),
    mkdir(schedulesDir, { recursive: true }),
  ]);
  await writeFile(
    path.join(schedulesDir, `${missingScheduleId}.json`),
    JSON.stringify({
      id: missingScheduleId,
      name: null,
      prompt: "Workspace was removed",
      cadence: { type: "cron", expression: "0 9 * * *" },
      target: {
        type: "new-agent",
        config: { provider: "claude", cwd: dirA, workspaceId: missingWorkspaceId },
      },
      status: "active",
      createdAt: "2026-12-31T09:00:00.000Z",
      updatedAt: "2026-12-31T09:00:00.000Z",
      nextRunAt: "2099-01-01T09:00:00.000Z",
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: null,
      runs: [],
    }),
  );
  await writeFile(path.join(dirA, "hello.txt"), "hello from A");
  await writeFile(path.join(dirASibling, "secret.txt"), "evil sibling secret");
  await writeFile(path.join(dirB, "secret.txt"), "secret from B");
  await symlink(
    dirB,
    path.join(dirA, "escape-to-b"),
    process.platform === "win32" ? "junction" : "dir",
  );

  const authDir = await writeTestPlugin(
    "scope-auth",
    VERSION,
    `import { defineRpc } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const deniedEvents: Array<{ operation: string; requirementKind: string; reason: string }> = [];
const getDenied = defineRpc({
  name: "denied",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: z.object({
    events: z.array(z.object({ operation: z.string(), requirementKind: z.string(), reason: z.string() })),
  }),
});
const listViaCtx = defineRpc({
  name: "list-via-ctx",
  permissions: ["workspace.read"],
  input: z.object({}),
  output: z.object({
    projectIds: z.array(z.string()),
    workspaceIds: z.array(z.string()),
    agentIds: z.array(z.string()),
    terminalIds: z.array(z.string()),
    scheduleIds: z.array(z.string()),
  }),
});
const probeScope = defineRpc({
  name: "probe",
  permissions: ["workspace.read"],
  input: z.object({}),
  output: z.object({ sessionId: z.string().nullable() }),
});

export default function contribute(server: PluginServerContext) {
  server.registerAccessAuthenticator({
    id: "scope-idp",
    async authenticate(conn) {
      if (conn.auth?.payload?.token === "alice") {
        return {
          type: "authenticated",
          identity: {
            type: "external",
            provider: "oidc",
            subject: "alice",
            label: "Alice",
            permissions: [
              "daemon.read",
              "workspace.read",
              "workspace.write",
              "workspace.manage",
              "automation.manage",
            ],
          },
          scope: { pathPrefixes: [${JSON.stringify(dirA)}, ${JSON.stringify(dirB)}] },
          sessionMetadata: { user: "alice" },
        };
      }
      if (conn.auth?.payload?.token === "bob") {
        return {
          type: "authenticated",
          identity: {
            type: "external",
            provider: "oidc",
            subject: "bob",
            label: "Bob",
            permissions: ["daemon.read", "workspace.read", "workspace.write"],
          },
        };
      }
      return { type: "abstain" };
    },
  });
  server.addHook("access.denied.after", async (event) => {
    deniedEvents.push({
      operation: event.operation,
      requirementKind: event.requirement.kind,
      reason: event.reason,
    });
  });
  server.handle(getDenied, async () => ({ events: [...deniedEvents] }));
  server.handle(probeScope, async (_input, ctx) => ({ sessionId: ctx.origin.sessionId ?? null }));
  server.handle(listViaCtx, async (_input, ctx) => {
    const [projects, workspaces, agents, terminals, schedules] = await Promise.all([
      ctx.paseo.projects.list(),
      ctx.paseo.workspaces.list(),
      ctx.paseo.agents.list(),
      ctx.paseo.terminals.list(),
      ctx.paseo.schedules.list(),
    ]);
    return {
      projectIds: projects.projects.map((p) => p.projectId),
      workspaceIds: workspaces.entries.map((w) => w.id),
      agentIds: agents.entries.map((a) => a.agent.id),
      terminalIds: terminals.entries.map((t) => t.id),
      scheduleIds: schedules.map((s) => s.id),
    };
  });
  return () => {};
}`,
  );

  // Second plugin narrows Alice monotonically to dirA; a second handler tries to widen back to dirB.
  const narrowDir = await writeTestPlugin(
    "z-scope-narrow",
    VERSION,
    `import type { PluginServerContext } from "@getpaseo/plugin/server";
export default function contribute(server: PluginServerContext) {
  server.addHook("access.admit.before", async ({ request }) => {
    if (request.sessionMetadata?.user === "alice") {
      return { type: "allow", scope: { pathPrefixes: [${JSON.stringify(dirA)}] } };
    }
  });
  server.addHook("access.admit.before", async ({ request }) => {
    if (request.sessionMetadata?.user === "alice") {
      return { type: "allow", scope: { pathPrefixes: [${JSON.stringify(dirA)}, ${JSON.stringify(dirB)}] } };
    }
  });
  return () => {};
}`,
  );

  const daemon = await createTestPaseoDaemon({
    daemonVersion: VERSION,
    paseoHomeRoot,
    pluginsEnabled: true,
    auth: { password: hashDaemonPassword("owner-pw") },
    agentClients: {
      claude: createImportableAgentClient("claude", [
        { providerHandleId: "session-a", cwd: dirA },
        { providerHandleId: "session-b", cwd: dirB },
      ]),
    },
    plugins: {
      "scope-auth": { source: "directory", path: authDir, enabled: true },
      "z-scope-narrow": { source: "directory", path: narrowDir, enabled: true },
    },
  });
  const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;
  const httpBase = `http://127.0.0.1:${daemon.port}`;
  const owner = makeOwnerIpcClient(daemon.ownerEndpoint!, VERSION, "clid_scope_owner");
  let aliceWs!: WebSocket;
  const alice = makeTestDaemonClient(wsUrl, VERSION, "clid_scope_alice", {
    pluginAuth: { payload: { token: "alice" } },
    webSocketFactory: (url) => {
      aliceWs = new WebSocket(url);
      return aliceWs as unknown as globalThis.WebSocket;
    },
  });

  const bob = makeTestDaemonClient(wsUrl, VERSION, "clid_scope_bob", {
    pluginAuth: { payload: { token: "bob" } },
  });

  try {
    await owner.connect();
    const projectAId = (await owner.addProject(dirA)).project.projectId;
    const projectBId = (await owner.addProject(dirB)).project.projectId;
    const wsA = await owner.createWorkspace({
      source: { kind: "directory", path: dirA, projectId: projectAId },
      title: "WS A",
    });
    const wsB = await owner.createWorkspace({
      source: { kind: "directory", path: dirB, projectId: projectBId },
      title: "WS B",
    });
    const agentA = await owner.createAgent({
      workspaceId: wsA.workspace.id,
      provider: "claude",
      cwd: dirA,
    });
    const agentB = await owner.createAgent({
      workspaceId: wsB.workspace.id,
      provider: "claude",
      cwd: dirB,
    });
    const termA = await owner.createTerminal(dirA, "Term A", undefined, {
      workspaceId: wsA.workspace.id,
    });
    const termB = await owner.createTerminal(dirB, "Term B", undefined, {
      workspaceId: wsB.workspace.id,
    });
    expect(termA.terminal && termB.terminal).toBeTruthy();

    // Archive one extra workspace in each project so workspace.archive.sync filtering is proven live.
    const archivedA = await owner.createWorkspace({
      source: { kind: "directory", path: subDirA, projectId: projectAId },
      title: "Archived A",
    });
    const archivedB = await owner.createWorkspace({
      source: { kind: "directory", path: dirB, projectId: projectBId },
      title: "Archived B",
    });
    await owner.archiveWorkspace(archivedA.workspace.id);
    await owner.archiveWorkspace(archivedB.workspace.id);

    await alice.connect();
    const { sessionId: aliceSessionId } = (await alice.invokePluginRpc(
      "scope-auth",
      "probe",
      {},
    )) as {
      sessionId: string;
    };
    expect(aliceSessionId).toBeTruthy();

    // Owner sees A + B; Alice sees ONLY A across all list endpoints and ctx.paseo.
    expect((await owner.listProjects()).projects.map((p) => p.projectId)).toEqual(
      expect.arrayContaining([projectAId, projectBId]),
    );
    expect((await alice.listProjects()).projects.map((p) => p.projectId)).toEqual([projectAId]);
    expect((await alice.fetchWorkspaces({})).entries.map((w) => w.id)).toEqual([wsA.workspace.id]);
    expect((await alice.fetchAgents({})).entries.map((a) => a.agent.id)).toEqual([agentA.id]);
    expect((await alice.listTerminals()).terminals.map((t) => t.id)).toEqual([termA.terminal!.id]);
    expect(await alice.invokePluginRpc("scope-auth", "list-via-ctx", {})).toEqual({
      projectIds: [projectAId],
      workspaceIds: [wsA.workspace.id],
      agentIds: [agentA.id],
      terminalIds: [termA.terminal!.id],
      scheduleIds: [],
    });

    // workspace.archive.sync returns ONLY archived A (never archived B).
    const ownerArchiveSync = await owner.readSync(ArchivedWorkspaceHead, {});
    expect(ownerArchiveSync.items.map((item) => item.workspaceId)).toEqual(
      expect.arrayContaining([archivedA.workspace.id, archivedB.workspace.id]),
    );
    const aliceArchiveSync = await alice.readSync(ArchivedWorkspaceHead, {});
    expect(aliceArchiveSync.items.map((item) => item.workspaceId)).toEqual([
      archivedA.workspace.id,
    ]);

    // SDK workspace handles obey the same scope.
    const aliceSdk = createPaseoApi(alice);
    const sdkWsB = aliceSdk.workspaces.ref(wsB.workspace.id);
    const sdkArchivedB = aliceSdk.workspaces.ref(archivedB.workspace.id);
    await expectAccessDenied(sdkWsB.clearAttention(), "workspace.clear_attention B");
    await expectAccessDenied(sdkWsB.markUnread(), "workspace.mark_unread B");
    const sdkTerminalB = aliceSdk.terminals.ref(termB.terminal!.id);
    await expectAccessDenied(sdkTerminalB.rename("Hacked"), "terminal.rename B");
    await expectAccessDenied(sdkTerminalB.subscribe(() => {}).ready, "subscribe_terminal B");
    await expectAccessDenied(
      sdkWsB.setLabel("Scoped", { assigned: true }),
      "workspace.label.assignment.set B",
    );
    await expectAccessDenied(sdkWsB.scripts.list(), "workspace.script.list B");
    await expectAccessDenied(sdkWsB.scripts.start("any"), "workspace.script.start B");
    await expectAccessDenied(sdkWsB.scripts.stop("any"), "workspace.script.stop B");
    await expectAccessDenied(sdkArchivedB.inspectRecovery(), "workspace.recovery.inspect B");
    await expectAccessDenied(sdkArchivedB.restore(), "workspace.recovery.restore B");
    expect(
      (await aliceSdk.workspaces.listArchived()).workspaces.map((entry) => entry.workspaceId),
    ).toEqual([archivedA.workspace.id]);
    await aliceSdk.dispose();

    // Without workspace.manage a session can read the catalog and recovery state, not change them.
    await bob.connect();
    const bobSdk = createPaseoApi(bob);
    const bobArchivedA = bobSdk.workspaces.ref(archivedA.workspace.id);
    await expect(bobArchivedA.inspectRecovery()).resolves.toMatchObject({ kind: "recoverable" });
    await expect(bobSdk.workspaces.labels.list()).resolves.toEqual({ labels: [] });
    await expectAccessDenied(bobArchivedA.restore(), "workspace.recovery.restore without manage");
    await expectAccessDenied(
      bobSdk.workspaces.ref(wsA.workspace.id).setLabel("Bob", { assigned: true }),
      "workspace.label.assignment.set without manage",
    );
    await expectAccessDenied(
      bobSdk.workspaces.labels.update({ name: "Bob", color: "sky" }),
      "workspace.label.update without manage",
    );
    await expectAccessDenied(
      bobSdk.workspaces.labels.delete("Bob"),
      "workspace.label.delete without manage",
    );
    await bobSdk.dispose();

    // Path-only session can resolve visible project IDs for project.icon.get.
    expect((await alice.getProjectIcon(projectAId)).error).toBeNull();

    // Direct denials via typed DaemonClient calls.
    await expectAccessDenied(alice.renameProject(projectBId, "Hacked"), "project.rename B");
    await expectAccessDenied(alice.fetchWorkspace(wsB.workspace.id), "fetch_workspace B");
    await expectAccessDenied(alice.archiveWorkspace(wsB.workspace.id), "archive_workspace B");
    await expectAccessDenied(
      alice.createWorkspace({ source: { kind: "directory", path: dirB, projectId: projectBId } }),
      "workspace.create B",
    );
    await expectAccessDenied(alice.fetchAgent(agentB.id), "fetch_agent B");
    await expectAccessDenied(alice.sendAgentMessage(agentB.id, "hi"), "send_agent_message B");
    await expectAccessDenied(alice.killTerminal(termB.terminal!.id), "kill_terminal B");
    await expectAccessDenied(alice.listDirectory(dirB), "file_explorer dirB");
    await expectAccessDenied(alice.readFile(dirA, "../dirB/secret.txt"), "file_explorer traversal");
    await expectAccessDenied(
      alice.readFile(dirASibling, "secret.txt"),
      "file_explorer sibling prefix",
    );
    await expectAccessDenied(
      alice.readFile(dirA, "escape-to-b/secret.txt"),
      "file_explorer symlink escape",
    );
    await expectAccessDenied(
      alice.setAccessSessionScope(aliceSessionId, null),
      "alice self set_scope",
    );
    await expectAccessDenied(
      alice.closeItems({ agentIds: [], terminalIds: [termB.terminal!.id] }),
      "close_items terminalIds B",
    );
    await expectAccessDenied(
      alice.archivePaseoWorktree({ worktreePath: dirB }),
      "paseo_worktree_archive worktreePath B",
    );
    await expectAccessDenied(
      alice.resumeAgent({ provider: "claude", sessionId: "foreign-session" }, { cwd: dirB }),
      "resume_agent overrides.cwd B",
    );
    await expectAccessDenied(
      alice.resumeAgent({ provider: "claude", sessionId: "unimported-handle" }, { cwd: dirA }),
      "resume_agent unknown handle with in-scope overrides.cwd",
    );
    await expectAccessDenied(
      alice.createAgent({
        workspaceId: wsA.workspace.id,
        provider: "claude",
        cwd: dirA,
        callerAgentId: agentB.id,
      }),
      "create_agent callerAgentId B",
    );
    await expectAccessDenied(
      alice.listProviderSubagents(agentB.id),
      "agent.provider_subagents.list parentAgentId B",
    );
    await expectAccessDenied(
      alice.inspectWorkspaceArchive([archivedB.workspace.id]),
      "workspace.archive.inspect workspaceIds B",
    );
    // An "every" schedule runs on create by default, which would add agents these lists count.
    const ownerSchedA = await owner.scheduleCreate({
      prompt: "run in A",
      cadence: { type: "every", everyMs: 3_600_000 },
      runOnCreate: false,
      target: { type: "new-agent", config: { provider: "claude", cwd: dirA } },
    });
    const ownerSchedB = await owner.scheduleCreate({
      prompt: "run in B",
      cadence: { type: "every", everyMs: 3_600_000 },
      runOnCreate: false,
      target: { type: "new-agent", config: { provider: "claude", cwd: dirB } },
    });
    const aliceSchedules = await alice.scheduleList();
    expect(aliceSchedules.schedules.map((s) => s.id)).toEqual([ownerSchedA.schedule!.id]);
    await expectAccessDenied(
      alice.scheduleInspect({ id: ownerSchedB.schedule!.id }),
      "schedule/inspect B",
    );
    await expectAccessDenied(
      alice.schedulePause({ id: ownerSchedB.schedule!.id }),
      "schedule/pause B",
    );
    await expectAccessDenied(
      alice.scheduleDelete({ id: ownerSchedB.schedule!.id }),
      "schedule/delete B",
    );
    await expectAccessDenied(
      alice.scheduleCreate({
        prompt: "escape to B",
        cadence: { type: "every", everyMs: 3_600_000 },
        target: { type: "new-agent", config: { provider: "claude", cwd: dirB } },
      }),
      "schedule/create B",
    );
    // SDK schedules obey the same scope, for both kinds of target.
    const aliceScheduleSdk = createPaseoApi(alice);
    const { schedules } = aliceScheduleSdk;
    const cron = { type: "cron", expression: "0 0 1 1 *" } as const;
    const schedB = ownerSchedB.schedule!.id;
    expect((await schedules.list()).map((s) => s.id)).toEqual([ownerSchedA.schedule!.id]);
    await expect(schedules.inspect(ownerSchedA.schedule!.id)).resolves.toMatchObject({
      prompt: "run in A",
    });
    await expectAccessDenied(schedules.inspect(schedB), "schedules.inspect B");
    await expectAccessDenied(schedules.logs(schedB), "schedules.logs B");
    await expectAccessDenied(schedules.update(schedB, { name: "Hacked" }), "schedules.update B");
    await expectAccessDenied(schedules.pause(schedB), "schedules.pause B");
    await expectAccessDenied(schedules.resume(schedB), "schedules.resume B");
    await expectAccessDenied(schedules.runOnce(schedB), "schedules.runOnce B");
    await expectAccessDenied(schedules.delete(schedB), "schedules.delete B");
    await expectAccessDenied(
      schedules.create({
        prompt: "drive agent B",
        cadence: cron,
        target: { type: "agent", agentId: agentB.id },
      }),
      "schedules.create agent B",
    );
    await expectAccessDenied(
      schedules.create({
        prompt: "escape to B",
        cadence: cron,
        target: { type: "new-agent", config: { provider: "claude/test", cwd: dirB } },
      }),
      "schedules.create new-agent dirB",
    );
    await expectAccessDenied(
      schedules.update(ownerSchedA.schedule!.id, { newAgentConfig: { cwd: dirB } }),
      "schedules.update A into dirB",
    );
    await aliceScheduleSdk.dispose();
    expect(await alice.invokePluginRpc("scope-auth", "list-via-ctx", {})).toMatchObject({
      scheduleIds: [ownerSchedA.schedule!.id],
    });
    // SDK project writes obey the same scope.
    const aliceProjectSdk = createPaseoApi(alice);
    const { projects } = aliceProjectSdk;
    await expectAccessDenied(projects.add(dirB), "projects.add dirB");
    await expectAccessDenied(projects.rename(projectBId, "Hacked"), "projects.rename B");
    await expectAccessDenied(projects.remove(projectBId), "projects.remove B");
    await expectAccessDenied(
      projects.remove(projectBId, { force: true }),
      "projects.remove B with force",
    );
    await expect(projects.rename(projectAId, null)).resolves.toEqual({ customName: null });
    expect((await owner.listProjects()).projects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ projectId: projectBId, projectCustomName: null }),
      ]),
    );
    await aliceProjectSdk.dispose();
    // Controlled HOME ensures omitted-cwd directory suggestions always find a known out-of-scope match.
    const prevHome = process.env.HOME;
    const controlledHome = path.join(root, "fake-home");
    const homeSecretDir = path.join(controlledHome, "owner-secret-dir");
    await mkdir(homeSecretDir, { recursive: true });
    process.env.HOME = controlledHome;
    try {
      const ownerHomeSuggestions = await owner.getDirectorySuggestions({
        query: "owner-secret-dir",
        includeDirectories: true,
      });
      expect(ownerHomeSuggestions.directories.some((d) => d.includes("owner-secret-dir"))).toBe(
        true,
      );
      const aliceHomeSuggestions = await alice.getDirectorySuggestions({
        query: "owner-secret-dir",
        includeDirectories: true,
      });
      expect(aliceHomeSuggestions.directories).toEqual([]);
      expect(aliceHomeSuggestions.entries).toEqual([]);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
    await expectAccessDenied(
      alice.getDirectorySuggestions({ query: "secret", cwd: dirB }),
      "directory_suggestions cwd dirB",
    );
    const creationKey = "owner-only-creation-key";
    await owner.createWorkspace({
      source: { kind: "directory", path: dirB, projectId: projectBId },
      title: "WS B Created",
      idempotencyKey: creationKey,
    });
    await expectAccessDenied(
      alice.observe("creation.subscribe.response", {
        type: "creation.subscribe.request",
        kind: "workspace",
        idempotencyKey: creationKey,
        subscribe: false,
      }).ready,
      "creation.subscribe B",
    );

    // Deterministic outbound broadcast isolation: allowed owner observer confirms B mutations arrived
    // and Alice receives A's live update while receiving ZERO B updates.
    const ownerSeenWs: string[] = [];
    const aliceSeenWs: string[] = [];
    const aliceSawB: string[] = [];
    const ownerWsSub = owner.observeWorkspaces();
    const aliceWsSub = alice.observeWorkspaces();
    const unsubOwnerWs = owner.on("workspace_update", (msg) => {
      if (msg.payload.kind === "upsert") {
        ownerSeenWs.push(`${msg.payload.workspace.id}:${msg.payload.workspace.title}`);
      }
    });
    const unsubAliceWs = alice.on("workspace_update", (msg) => {
      if (msg.payload.kind === "upsert") {
        aliceSeenWs.push(`${msg.payload.workspace.id}:${msg.payload.workspace.title}`);
      }
    });
    await Promise.all([ownerWsSub.ready, aliceWsSub.ready]);
    const onAliceRaw = (raw: WebSocket.RawData) => {
      const text = raw.toString();
      if (
        text.includes(wsB.workspace.id) ||
        text.includes(agentB.id) ||
        text.includes(termB.terminal!.id)
      ) {
        aliceSawB.push(text);
      }
    };
    aliceWs.on("message", onAliceRaw);

    await owner.setWorkspaceTitle(wsB.workspace.id, "WS B Secret Update");
    await owner.setWorkspaceTitle(wsA.workspace.id, "WS A Live Update");
    await waitForCondition(
      () => ownerSeenWs,
      (seen) =>
        seen.includes(`${wsB.workspace.id}:WS B Secret Update`) &&
        seen.includes(`${wsA.workspace.id}:WS A Live Update`),
    );
    await waitForCondition(
      () => aliceSeenWs,
      (seen) => seen.includes(`${wsA.workspace.id}:WS A Live Update`),
    );
    aliceWs.off("message", onAliceRaw);
    unsubOwnerWs();
    unsubAliceWs();
    await Promise.all([ownerWsSub.release(), aliceWsSub.release()]);
    expect(aliceSawB).toEqual([]);

    // Legacy client (without explicitEventSubscriptions) also receives ONLY in-scope project.update.
    const legacyAliceWs = new WebSocket(wsUrl);
    const legacyFrames: string[] = [];
    legacyAliceWs.on("message", (raw) => {
      legacyFrames.push(raw.toString());
    });
    await new Promise<void>((resolve, reject) => {
      legacyAliceWs.once("open", resolve);
      legacyAliceWs.once("error", reject);
    });
    legacyAliceWs.send(
      JSON.stringify({
        type: "hello",
        clientId: "clid_scope_alice_legacy",
        clientType: "browser",
        protocolVersion: 1,
        appVersion: VERSION,
        auth: { kind: "plugin", payload: { token: "alice" } },
        capabilities: { project_updates: true },
      }),
    );
    await waitForCondition(
      () => legacyFrames,
      (frames) => frames.some((f) => f.includes("server_info")),
    );
    const ownerProjectUpdates: string[] = [];
    const ownerProjSub = owner.observeEvents(["project.update"]);
    const unsubOwnerProj = owner.on("project.update", (msg) => {
      if (msg.payload.kind === "upsert") {
        ownerProjectUpdates.push(
          `${msg.payload.project.projectId}:${msg.payload.project.projectCustomName ?? ""}`,
        );
      }
    });
    await ownerProjSub.ready;
    await owner.renameProject(projectBId, "Secret B Renamed");
    await owner.renameProject(projectAId, "Public A Renamed");
    await waitForCondition(
      () => ownerProjectUpdates,
      (seen) =>
        seen.includes(`${projectBId}:Secret B Renamed`) &&
        seen.includes(`${projectAId}:Public A Renamed`),
    );
    await waitForCondition(
      () => legacyFrames,
      (frames) => frames.some((f) => f.includes("Public A Renamed")),
    );
    unsubOwnerProj();
    await ownerProjSub.release();
    legacyAliceWs.close();
    expect(
      legacyFrames.filter((f) => f.includes(projectBId) || f.includes("Secret B Renamed")),
    ).toEqual([]);

    // A scoped session hears attention only for its own agents. B finishes first, so its alert
    // would arrive ahead of A's.
    const ownerAttentionSdk = createPaseoApi(owner);
    const aliceAttentionSdk = createPaseoApi(alice);
    const heardByOwner = createAttentionLog();
    const heardByAlice = createAttentionLog();
    await Promise.all([
      ownerAttentionSdk.agents.subscribeAttention(heardByOwner.record).ready,
      aliceAttentionSdk.agents.subscribeAttention(heardByAlice.record).ready,
    ]);
    await owner.sendAgentMessage(agentB.id, "finish");
    await heardByOwner.through(agentB.id);
    await owner.sendAgentMessage(agentA.id, "finish");
    await expect(heardByAlice.through(agentA.id)).resolves.toEqual([agentA.id]);
    await Promise.all([ownerAttentionSdk.dispose(), aliceAttentionSdk.dispose()]);

    // A scoped session lists and imports only the provider sessions inside its scope.
    const aliceImportSdk = createPaseoApi(alice);
    const listedHandles = async (api: ReturnType<typeof createPaseoApi>) =>
      (await api.agents.listRecentProviderSessions({ providers: ["claude"] })).entries
        .map((entry) => entry.providerHandleId)
        .sort();
    expect(await listedHandles(createPaseoApi(owner))).toEqual(["session-a", "session-b"]);
    expect(await listedHandles(aliceImportSdk)).toEqual(["session-a"]);
    const sessionA = { providerId: "claude", providerHandleId: "session-a", cwd: dirA };
    await expectAccessDenied(
      aliceImportSdk.agents.import({
        providerId: "claude",
        providerHandleId: "session-b",
        cwd: dirB,
      }),
      "agents.import cwd dirB",
    );
    await expectAccessDenied(
      aliceImportSdk.agents.import({ ...sessionA, workspaceId: wsB.workspace.id }),
      "agents.import into workspace B",
    );
    const importedA = await aliceImportSdk.agents.import(sessionA);
    expect((await alice.fetchAgents({})).entries.map((a) => a.agent.id).sort()).toEqual(
      [agentA.id, importedA.id].sort(),
    );
    await aliceImportSdk.dispose();

    // A scoped session reads the host's usage and its own agent's, never an outside agent's.
    const aliceUsageSdk = createPaseoApi(alice);
    await expect(aliceUsageSdk.usage.list()).resolves.toEqual({ reports: [] });
    await expect(aliceUsageSdk.usage.list({ agentId: agentA.id })).resolves.toEqual({
      reports: [],
    });
    await expectAccessDenied(aliceUsageSdk.usage.list({ agentId: agentB.id }), "usage.list B");
    await aliceUsageSdk.dispose();

    // HTTP download token works while in scope, then fails with 403 after live setScope narrows it out.
    const token1 = await alice.requestDownloadToken(dirA, "hello.txt");
    const res1 = await fetch(
      `${httpBase}/api/files/download?token=${encodeURIComponent(token1.token)}`,
    );
    expect(res1.status).toBe(200);
    expect(await res1.text()).toBe("hello from A");
    const token2 = await alice.requestDownloadToken(dirA, "hello.txt");

    // Deterministic file-watch teardown: owner observer confirms file modification delivered while
    // Alice's narrowed watch receives zero updates.
    const ownerFileUpdates: string[] = [];
    const aliceFileUpdates: string[] = [];
    const ownerWatch = await owner.subscribeFile({ cwd: dirA, path: "hello.txt" }, (v) => {
      ownerFileUpdates.push(v.status === "ready" ? (v.revision ?? v.modifiedAt) : v.status);
    });
    const aliceWatch = await alice.subscribeFile({ cwd: dirA, path: "hello.txt" }, (v) => {
      aliceFileUpdates.push(JSON.stringify(v));
    });
    expect(aliceWatch.initial.status).toBe("ready");

    const updated = await owner.setAccessSessionScope(aliceSessionId, {
      projectIds: [],
      workspaceIds: [],
      pathPrefixes: [subDirA],
    });
    expect(updated).toMatchObject({
      sessionId: aliceSessionId,
      updated: true,
      scope: { projectIds: [], workspaceIds: [], pathPrefixes: [subDirA] },
    });

    const res2 = await fetch(
      `${httpBase}/api/files/download?token=${encodeURIComponent(token2.token)}`,
    );
    expect(res2.status).toBe(403);

    await writeFile(path.join(dirA, "hello.txt"), "updated secret after narrow");
    await waitForCondition(
      () => ownerFileUpdates.length,
      (count) => count > 0,
    );
    expect(aliceFileUpdates).toEqual([]);
    await Promise.all([
      ownerWatch.unsubscribe().catch(() => undefined),
      aliceWatch.unsubscribe().catch(() => undefined),
    ]);

    await expectAccessDenied(alice.readFile(dirA, "hello.txt"), "file_explorer dirA after narrow");
    expect(await alice.invokePluginRpc("scope-auth", "list-via-ctx", {})).toEqual({
      projectIds: [],
      workspaceIds: [],
      agentIds: [],
      terminalIds: [],
      scheduleIds: [],
    });

    await waitForCondition(
      async () =>
        (
          (await owner.invokePluginRpc("scope-auth", "denied", {})) as {
            events: Array<{ operation: string; requirementKind: string }>;
          }
        ).events,
      (events) =>
        events.some(
          (event) =>
            event.operation === "file_explorer_request" && event.requirementKind === "scope",
        ),
    );

    const samePath = await owner.createWorkspace({
      source: { kind: "directory", path: dirA, projectId: projectAId },
      title: "Another workspace at dirA",
    });
    const allowedId = samePath.workspace.id;
    const deniedId = wsA.workspace.id;
    await owner.setAccessSessionScope(aliceSessionId, {
      workspaceIds: [allowedId, missingWorkspaceId],
      pathPrefixes: [dirA],
    });
    const boundSchedule = (workspaceId: string) => ({
      prompt: "Run in a workspace by ID",
      cadence: cron,
      target: {
        type: "new-agent" as const,
        config: { provider: "claude", workspaceId, cwd: dirA },
      },
    });
    const allowed = (await alice.scheduleCreate(boundSchedule(allowedId))).schedule!.id;
    const denied = (await owner.scheduleCreate(boundSchedule(deniedId))).schedule!.id;
    await expectAccessDenied(
      alice.scheduleCreate(boundSchedule(deniedId)),
      "schedule/create same path",
    );
    await expectAccessDenied(
      alice.scheduleUpdate({ id: allowed, newAgentConfig: { workspaceId: deniedId } }),
      "schedule/update same path",
    );
    await expect(
      alice.scheduleUpdate({ id: allowed, newAgentConfig: { workspaceId: allowedId, cwd: dirA } }),
    ).resolves.toMatchObject({ schedule: { target: { config: { workspaceId: allowedId } } } });
    expect((await alice.scheduleList()).schedules.map((schedule) => schedule.id)).toEqual([
      allowed,
    ]);
    await expectAccessDenied(alice.scheduleRunOnce({ id: denied }), "schedule/run-once same path");

    await expectAccessDenied(
      alice.scheduleInspect({ id: missingScheduleId }),
      "schedule/inspect missing workspace",
    );
    await expect(
      owner.scheduleUpdate({ id: missingScheduleId, prompt: "Edit after workspace deletion" }),
    ).resolves.toMatchObject({ schedule: { prompt: "Edit after workspace deletion" } });
    await expect(owner.scheduleRunOnce({ id: missingScheduleId })).resolves.toMatchObject({
      schedule: { status: "completed", runs: [{ status: "failed" }] },
    });
  } finally {
    await alice.close().catch(() => undefined);
    await bob.close().catch(() => undefined);
    await owner.close().catch(() => undefined);
    await daemon.close();
  }
}, 45_000);
