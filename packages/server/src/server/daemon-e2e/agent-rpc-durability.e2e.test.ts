import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createPaseoApi } from "@getpaseo/client";
import { WebSocket } from "ws";

import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const CREATED_AT = "2026-06-29T11:12:42.000Z";
const HEALTHY_UPDATED_AT = "2026-06-29T11:40:00.000Z";
const ORPHAN_ARCHIVED_AT = "2026-06-29T11:35:35.000Z";

interface StaleAgentFixture {
  healthyProjectId: string;
  healthyWorkspaceId: string;
  orphanWorkspaceId: string;
  healthyAgentId: string;
  orphanAgentId: string;
  paseoHomeRoot: string;
  cleanupPaths: string[];
}

test("agent fetch RPCs tolerate an agent whose workspace project record is gone", async () => {
  const fixture = seedStaleAgentFixture();
  let daemon: TestPaseoDaemon | null = null;
  let client: DaemonClient | null = null;

  try {
    daemon = await createTestPaseoDaemon({ paseoHomeRoot: fixture.paseoHomeRoot, cleanup: false });
    client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    await client.connect();

    const agents = await client.fetchAgents({
      requestId: "req-agent-rpc-list",
      filter: { includeArchived: true },
    });
    const history = await client.fetchAgentHistory({
      requestId: "req-agent-rpc-history",
    });
    // Count full history reads while leaving the daemon's real storage in use.
    const storage = daemon.daemon.agentStorage;
    const listAll = storage.listAll.bind(storage);
    let historyReads = 0;
    storage.listAll = () => {
      historyReads += 1;
      return listAll();
    };
    const orphanAgent = await client.fetchAgent({
      requestId: "req-agent-rpc-detail",
      agentId: fixture.orphanAgentId,
    });

    expect(agents.entries.map(toAgentEntrySummary)).toEqual([healthyAgentSummary(fixture)]);
    expect(agents.pageInfo).toEqual({
      nextCursor: null,
      prevCursor: null,
      hasMore: false,
      totalCount: 1,
    });
    expect(history.entries.map(toAgentEntrySummary)).toEqual([healthyAgentSummary(fixture)]);
    expect(history.pageInfo).toEqual({
      nextCursor: null,
      prevCursor: null,
      hasMore: false,
    });
    expect({
      agentId: orphanAgent?.agent.id,
      workspaceId: orphanAgent?.agent.workspaceId,
      archivedAt: orphanAgent?.agent.archivedAt,
      project: orphanAgent?.project,
    }).toEqual({
      agentId: fixture.orphanAgentId,
      workspaceId: fixture.orphanWorkspaceId,
      archivedAt: ORPHAN_ARCHIVED_AT,
      project: null,
    });
    expect(historyReads).toBe(0);
  } finally {
    await client?.close().catch(() => undefined);
    await daemon?.close().catch(() => undefined);
    await removeTempPaths(fixture.cleanupPaths);
  }
});

test("history search filters before pagination and keeps newest matches first", async () => {
  const fixture = seedStaleAgentFixture();
  let daemon: TestPaseoDaemon | null = null;
  let client: DaemonClient | null = null;
  try {
    const agentsDir = path.join(fixture.paseoHomeRoot, ".paseo", "agents");
    const template = JSON.parse(
      readFileSync(path.join(agentsDir, `${fixture.healthyAgentId}.json`), "utf8"),
    );
    for (const [id, title, updatedAt] of [
      ["newer-partial", "Unbilled usage", "2026-06-29T13:00:00.000Z"],
      ["unrelated", "Terminal resizing", "2026-06-29T12:00:00.000Z"],
      ["older-exact", "bill", "2026-06-28T12:00:00.000Z"],
    ]) {
      writeJson(path.join(agentsDir, `${id}.json`), {
        ...template,
        id,
        title,
        updatedAt,
        lastActivityAt: updatedAt,
      });
    }
    daemon = await createTestPaseoDaemon({ paseoHomeRoot: fixture.paseoHomeRoot, cleanup: false });
    client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    await client.connect();
    const first = await client.fetchAgentHistory({ search: "bill", page: { limit: 1 } });
    expect(first.entries.map((entry) => entry.agent.id)).toEqual(["newer-partial"]);
    expect(first.pageInfo.hasMore).toBe(true);
    expect(first.pageInfo.nextCursor).toBeTypeOf("string");
    const second = await client.fetchAgentHistory({
      search: "bill",
      page: { limit: 1, cursor: first.pageInfo.nextCursor! },
    });
    expect(second.entries.map((entry) => entry.agent.id)).toEqual(["older-exact"]);
    expect(second.pageInfo.hasMore).toBe(false);
    expect(second.entries[0].searchMatches).toBeUndefined();
  } finally {
    await client?.close().catch(() => undefined);
    await daemon?.close().catch(() => undefined);
    await removeTempPaths(fixture.cleanupPaths);
  }
});

test("daemon WebSocket handles fetch_workspace_request and two-page filtered discovery", async () => {
  const fixture = seedDiscoveryFixture();
  let daemon: TestPaseoDaemon | null = null;
  let client: DaemonClient | null = null;
  let rawPeer: RawSessionPeer | null = null;

  try {
    daemon = await createTestPaseoDaemon({ paseoHomeRoot: fixture.paseoHomeRoot, cleanup: false });
    client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    await client.connect();
    rawPeer = await connectRawSessionPeer(daemon.port);

    // 1. Single-workspace lookup by ID (found and missing).
    const wsFound = await rawPeer.request({
      type: "fetch_workspace_request",
      requestId: "req-ws-found",
      workspaceId: "wks_zeta91_word",
    });
    expect(wsFound.type).toBe("fetch_workspace_response");
    expect(wsFound.payload.error).toBeNull();
    expect(wsFound.payload.workspace).toMatchObject({
      id: "wks_zeta91_word",
      baseBranch: "origin/main",
      metadata: { issues: ["#77"] },
      updatedAt: expect.any(String),
    });

    const wsMissing = await rawPeer.request({
      type: "fetch_workspace_request",
      requestId: "req-ws-missing",
      workspaceId: "wks_missing",
    });
    expect(wsMissing).toEqual({
      type: "fetch_workspace_response",
      payload: { requestId: "req-ws-missing", workspace: null, error: null },
    });

    // 2. Filtered workspace discovery across two pages (word match before newer inside-word match).
    const wsPage1 = await client.fetchWorkspaces({
      filter: { query: "zeta91", cwd: fixture.repoRoot },
      page: { limit: 1 },
    });
    expect(wsPage1.entries.map((e) => e.id)).toEqual(["wks_zeta91_word"]);
    expect(wsPage1.pageInfo).toMatchObject({ hasMore: true, totalCount: 2 });
    const wsPage2 = await client.fetchWorkspaces({
      filter: { query: "zeta91", cwd: fixture.repoRoot },
      page: { limit: 1, cursor: wsPage1.pageInfo.nextCursor! },
    });
    expect(wsPage2.entries.map((e) => e.id)).toEqual(["wks_unzeta91d_inside"]);
    expect(wsPage2.pageInfo).toMatchObject({ hasMore: false, totalCount: 2 });

    // 3. Unsorted agent pagination without query keeps consistent updated_at order across mixed statuses.
    const agDefaultP1 = await client.fetchAgents({
      filter: { workspaceId: "wks_alpha" },
      page: { limit: 1 },
    });
    expect(agDefaultP1.entries.map((e) => e.agent.id)).toEqual(["ag_inside_newer"]);
    expect(agDefaultP1.pageInfo).toMatchObject({ hasMore: true, totalCount: 2 });
    const agDefaultP2 = await client.fetchAgents({
      filter: { workspaceId: "wks_alpha" },
      page: { limit: 1, cursor: agDefaultP1.pageInfo.nextCursor! },
    });
    expect(agDefaultP2.entries.map((e) => e.agent.id)).toEqual(["ag_word_older"]);
    expect(agDefaultP2.pageInfo).toMatchObject({ hasMore: false, totalCount: 2 });

    // 4. Filtered agent query pagination preserves match-class order across two pages.
    const agQueryP1 = await client.fetchAgents({
      filter: { query: "zeta91", workspaceId: "wks_alpha", cwd: fixture.wsAlphaDir },
      page: { limit: 1 },
    });
    expect(agQueryP1.entries.map((e) => e.agent.id)).toEqual(["ag_word_older"]);
    expect(agQueryP1.pageInfo).toMatchObject({ hasMore: true, totalCount: 2 });
    const agQueryP2 = await client.fetchAgents({
      filter: { query: "zeta91", workspaceId: "wks_alpha", cwd: fixture.wsAlphaDir },
      page: { limit: 1, cursor: agQueryP1.pageInfo.nextCursor! },
    });
    expect(agQueryP2.entries.map((e) => e.agent.id)).toEqual(["ag_inside_newer"]);
    expect(agQueryP2.pageInfo).toMatchObject({ hasMore: false, totalCount: 2 });
  } finally {
    rawPeer?.close();
    await client?.close().catch(() => undefined);
    await daemon?.close().catch(() => undefined);
    await removeTempPaths(fixture.cleanupPaths);
  }
});

test(
  "MCP discovery enforces compact output, cross-workspace search, inspect_workspace, and >200 remote parity",
  { timeout: 30_000 },
  async () => {
    const localFixture = seedDiscoveryFixture();
    const remoteRepoRoot = mkdtempSync(path.join(os.tmpdir(), "paseo-remote-scale-"));
    const remoteHomeRoot = mkdtempSync(path.join(os.tmpdir(), "paseo-remote-home-"));
    const remotePaseoHome = path.join(remoteHomeRoot, ".paseo");
    const remoteProjectsDir = path.join(remotePaseoHome, "projects");
    const remoteAgentsDir = path.join(remotePaseoHome, "agents");
    mkdirSync(remoteProjectsDir, { recursive: true });
    mkdirSync(remoteAgentsDir, { recursive: true });

    writeJson(path.join(remoteProjectsDir, "projects.json"), [
      {
        projectId: "prj_scale",
        rootPath: remoteRepoRoot,
        kind: "non_git",
        displayName: "Scale Project",
        customName: null,
        createdAt: CREATED_AT,
        updatedAt: HEALTHY_UPDATED_AT,
        archivedAt: null,
      },
    ]);

    const needleDir = path.join(remoteRepoRoot, "needle-dir");
    mkdirSync(needleDir, { recursive: true });
    const remoteWorkspaces = Array.from({ length: 210 }, (_, index) => {
      const isNeedle = index === 5;
      const wsDir = isNeedle ? needleDir : path.join(remoteRepoRoot, `ws-${index}`);
      if (!isNeedle) mkdirSync(wsDir, { recursive: true });
      const ts = new Date(Date.UTC(2026, 5, 1, 0, index)).toISOString();
      return {
        workspaceId: isNeedle
          ? "wks_remote_needle"
          : `wks_remote_${String(index).padStart(3, "0")}`,
        projectId: "prj_scale",
        cwd: wsDir,
        kind: "directory",
        displayName: isNeedle ? "Needle Feature" : `Workspace ${index}`,
        title: isNeedle ? "Needle Feature" : `Workspace ${index}`,
        branch: isNeedle ? "feat/needle" : undefined,
        baseBranch: isNeedle ? "origin/main" : undefined,
        metadata: isNeedle ? { issues: ["#501"], notes: "Past page 1 target" } : undefined,
        createdAt: ts,
        updatedAt: ts,
        archivedAt: null,
      };
    });
    writeJson(path.join(remoteProjectsDir, "workspaces.json"), remoteWorkspaces);

    for (let index = 0; index < 210; index += 1) {
      const isNeedle = index === 5;
      const ts = new Date(Date.UTC(2026, 5, 1, 0, index)).toISOString();
      writeJson(
        path.join(
          remoteAgentsDir,
          `${isNeedle ? "ag_remote_needle" : `ag_remote_${String(index).padStart(3, "0")}`}.json`,
        ),
        {
          id: isNeedle ? "ag_remote_needle" : `ag_remote_${String(index).padStart(3, "0")}`,
          provider: "codex",
          config: { model: "gpt-5.4" },
          cwd: isNeedle ? needleDir : remoteRepoRoot,
          workspaceId: isNeedle ? "wks_remote_needle" : "wks_remote_000",
          createdAt: ts,
          updatedAt: ts,
          lastActivityAt: ts,
          lastUserMessageAt: null,
          title: isNeedle ? "Relay Lead" : `Worker ${index}`,
          labels: isNeedle
            ? { role: "lead", "paseo.open-agent-tab.ui": "true" }
            : { "paseo.open-agent-tab.ui": "true" },
          lastStatus: isNeedle ? "idle" : "idle",
          ...(isNeedle
            ? {
                requiresAttention: true,
                attentionReason: "permission",
                attentionTimestamp: ts,
              }
            : {}),
          lastModeId: "full-access",
          persistence: null,
        },
      );
    }

    let localDaemon: TestPaseoDaemon | null = null;
    let remoteDaemon: TestPaseoDaemon | null = null;
    let client: DaemonClient | null = null;
    let paseoApi: ReturnType<typeof createPaseoApi> | null = null;
    let mcp: Client | null = null;

    try {
      localDaemon = await createTestPaseoDaemon({
        paseoHomeRoot: localFixture.paseoHomeRoot,
        agentClients: createTestAgentClients(),
        cleanup: false,
      });
      remoteDaemon = await createTestPaseoDaemon({
        paseoHomeRoot: remoteHomeRoot,
        agentClients: createTestAgentClients(),
        cleanup: false,
      });
      client = new DaemonClient({ url: `ws://127.0.0.1:${localDaemon.port}/ws` });
      await client.connect();
      const liveCaller = await client.createAgent({
        config: { provider: "claude", model: "claude-test-model", cwd: localFixture.wsAlphaDir },
        workspaceId: "wks_alpha",
        title: "Caller Alpha",
      });
      paseoApi = createPaseoApi(client);
      await paseoApi.hosts.add({ connection: `127.0.0.1:${remoteDaemon.port}`, label: "Remote" });

      let remoteServerId = "";
      await expect
        .poll(
          async () => {
            const directory = await paseoApi!.hosts.list();
            const host = directory.hosts[0];
            remoteServerId = host?.serverId ?? "";
            return host?.status;
          },
          { timeout: 15_000 },
        )
        .toBe("online");

      // Connect as live caller agent in wks_alpha (different directory from wks_outside)
      mcp = new Client({ name: "phase2-e2e", version: "1.0.0" });
      await mcp.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${localDaemon.port}/mcp/agents?callerAgentId=${liveCaller.id}`),
        ),
      );

      const call = async (name: string, args: Record<string, unknown>) => {
        const res = await mcp!.callTool({ name, arguments: args });
        expect(res.isError, JSON.stringify(res)).not.toBe(true);
        const text = res.content[0]?.type === "text" ? res.content[0].text : "";
        expect(text).not.toContain("_ids=");
        expect(text).not.toContain("\n  ");
        return res.structuredContent as Record<string, unknown>;
      };

      // Local: list_workspaces omits inline metadata; inspect_workspace({}) inspects caller's workspace
      const localWs = await call("list_workspaces", {});
      expect(localWs.totalCount).toBe(4);
      expect(localWs.hasMore).toBe(false);
      const zetaRow = (localWs.workspaces as Array<Record<string, unknown>>).find(
        (w) => w.workspaceId === "wks_zeta91_word",
      );
      expect(zetaRow).toMatchObject({ workspaceId: "wks_zeta91_word", hasMetadata: true });
      expect(zetaRow).not.toHaveProperty("metadata");

      const selfInspected = await call("inspect_workspace", {});
      expect(selfInspected).toMatchObject({
        workspaceId: "wks_alpha",
        name: "Alpha",
      });

      // Local: cross-workspace list_agents without cwd finds agent in wks_outside
      const crossWsAgents = await call("list_agents", { query: "Zeta91 Outside" });
      expect(crossWsAgents.agents).toEqual([
        expect.objectContaining({
          agentId: "ag_other_ws",
          workspaceId: "wks_outside",
        }),
      ]);

      // Remote (>200 items): default list bounded to 20, accurate totalCount & hasMore
      const remoteWsDefault = await call("list_workspaces", { serverId: remoteServerId });
      expect(remoteWsDefault).toMatchObject({
        serverId: remoteServerId,
        totalCount: 210,
        hasMore: true,
      });
      expect(remoteWsDefault.workspaces as unknown[]).toHaveLength(20);

      // Remote (>200 items): query finds needle past page 1 without losing it
      const remoteWsQuery = await call("list_workspaces", {
        serverId: remoteServerId,
        query: "#501",
      });
      expect(remoteWsQuery).toMatchObject({
        serverId: remoteServerId,
        totalCount: 1,
        hasMore: false,
        workspaces: [
          expect.objectContaining({
            workspaceId: "wks_remote_needle",
            hasMetadata: true,
          }),
        ],
      });
      expect((remoteWsQuery.workspaces as Array<Record<string, unknown>>)[0]).not.toHaveProperty(
        "metadata",
      );

      // Remote: inspect_workspace returns full metadata
      const remoteInspected = await call("inspect_workspace", {
        serverId: remoteServerId,
        workspaceId: "wks_remote_needle",
      });
      expect(remoteInspected).toMatchObject({
        serverId: remoteServerId,
        workspaceId: "wks_remote_needle",
        baseBranch: "origin/main",
        metadata: { issues: ["#501"], notes: "Past page 1 target" },
      });

      // Remote (>200 items): list_agents bounded to 20, strips UI labels, puts running Relay Lead first, and query finds it
      const remoteAgentsDefault = await call("list_agents", { serverId: remoteServerId });
      expect(remoteAgentsDefault).toMatchObject({
        serverId: remoteServerId,
        totalCount: 210,
        hasMore: true,
      });
      expect(remoteAgentsDefault.agents as unknown[]).toHaveLength(20);
      expect((remoteAgentsDefault.agents as Array<Record<string, unknown>>)[0]).toMatchObject({
        agentId: "ag_remote_needle",
        title: "Relay Lead",
        provider: "codex/gpt-5.4",
        workspaceId: "wks_remote_needle",
        labels: { role: "lead" },
      });

      const remoteAgentsFiltered = await call("list_agents", {
        serverId: remoteServerId,
        workspaceId: "wks_remote_needle",
        query: "Relay Lead",
      });
      expect(remoteAgentsFiltered).toMatchObject({
        serverId: remoteServerId,
        totalCount: 1,
        hasMore: false,
        agents: [expect.objectContaining({ agentId: "ag_remote_needle" })],
      });
    } finally {
      await mcp?.close().catch(() => undefined);
      await paseoApi?.dispose().catch(() => undefined);
      await client?.close().catch(() => undefined);
      await localDaemon?.close().catch(() => undefined);
      await remoteDaemon?.close().catch(() => undefined);
      await removeTempPaths([...localFixture.cleanupPaths, remoteRepoRoot, remoteHomeRoot]);
    }
  },
);

test(
  "inspect_workspace advances statusEnteredAt across separate runs and shares transition history with WebSocket reads",
  { timeout: 25_000 },
  async () => {
    const fixture = seedDiscoveryFixture();
    let releaseTurn: (() => void) | null = null;
    let turnStartedCount = 0;
    const waitTurnGate = async () =>
      await new Promise<void>((resolve) => {
        releaseTurn = resolve;
      });
    const agentClients = createTestAgentClients({
      onStartTurn: () => {
        turnStartedCount += 1;
      },
      beforeTurnComplete: waitTurnGate,
    });

    let daemon: TestPaseoDaemon | null = null;
    let client: DaemonClient | null = null;
    let mcp: Client | null = null;

    try {
      daemon = await createTestPaseoDaemon({
        paseoHomeRoot: fixture.paseoHomeRoot,
        agentClients,
        cleanup: false,
      });
      client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
      await client.connect();

      const worker = await client.createAgent({
        config: { provider: "claude", model: "sonnet", cwd: fixture.wsAlphaDir },
        workspaceId: "wks_alpha",
        title: "Run Tracker",
      });

      const inspectViaHttpMcp = async () => {
        mcp = new Client({ name: "status-history-e2e", version: "1.0.0" });
        await mcp.connect(
          new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${daemon!.port}/mcp/agents`)),
        );
        try {
          const res = await mcp.callTool({
            name: "inspect_workspace",
            arguments: { workspaceId: "wks_alpha" },
          });
          expect(res.isError, JSON.stringify(res)).not.toBe(true);
          return res.structuredContent as { status: string; statusEnteredAt: string | null };
        } finally {
          await mcp.close().catch(() => undefined);
          mcp = null;
        }
      };

      // Run 1: pause inside run, inspect via HTTP MCP
      const run1Done = client.waitForFinish(worker.id, 10_000);
      await client.sendAgentMessage(worker.id, "run 1");
      await expect.poll(() => turnStartedCount, { timeout: 5_000 }).toBe(1);
      await expect
        .poll(async () => (await inspectViaHttpMcp()).status, { timeout: 5_000 })
        .toBe("running");
      const run1Inspect = await inspectViaHttpMcp();
      expect(run1Inspect.statusEnteredAt).toEqual(expect.any(String));

      // Finish Run 1 with zero reads while idle, wait slightly so timestamps differ
      releaseTurn?.();
      releaseTurn = null;
      await run1Done;
      await expect
        .poll(() => daemon!.daemon.agentManager.getAgent(worker.id)?.lifecycle, { timeout: 5_000 })
        .toBe("idle");
      await new Promise((resolve) => setTimeout(resolve, 25));

      // Run 2: pause inside run, inspect again via fresh HTTP MCP session + WebSocket
      const run2Done = client.waitForFinish(worker.id, 10_000);
      await client.sendAgentMessage(worker.id, "run 2");
      await expect.poll(() => turnStartedCount, { timeout: 5_000 }).toBe(2);
      await expect
        .poll(async () => daemon!.daemon.agentManager.getAgent(worker.id)?.lifecycle, {
          timeout: 5_000,
        })
        .toBe("running");

      const run2Inspect = await inspectViaHttpMcp();
      expect(run2Inspect.status).toBe("running");
      expect(run2Inspect.statusEnteredAt).toEqual(expect.any(String));
      expect(Date.parse(run2Inspect.statusEnteredAt!)).toBeGreaterThan(
        Date.parse(run1Inspect.statusEnteredAt!),
      );

      // Re-reading during Run 2 keeps statusEnteredAt pinned
      const run2InspectAgain = await inspectViaHttpMcp();
      expect(run2InspectAgain.statusEnteredAt).toBe(run2Inspect.statusEnteredAt);

      // WebSocket fetch shares the exact same statusEnteredAt
      const wsResult = await client.fetchWorkspaces({ filter: { query: "wks_alpha" } });
      expect(wsResult.entries[0]).toMatchObject({
        id: "wks_alpha",
        status: "running",
        statusEnteredAt: run2Inspect.statusEnteredAt,
      });

      releaseTurn?.();
      releaseTurn = null;
      await run2Done;
    } finally {
      releaseTurn?.();
      await mcp?.close().catch(() => undefined);
      await client?.close().catch(() => undefined);
      await daemon?.close().catch(() => undefined);
      await removeTempPaths(fixture.cleanupPaths);
    }
  },
);

function seedStaleAgentFixture(): StaleAgentFixture {
  const healthyCwd = mkdtempSync(path.join(os.tmpdir(), "paseo-healthy-agent-"));
  const orphanCwd = mkdtempSync(path.join(os.tmpdir(), "paseo-orphan-agent-"));
  const paseoHomeRoot = mkdtempSync(path.join(os.tmpdir(), "paseo-orphan-agent-home-"));
  const paseoHome = path.join(paseoHomeRoot, ".paseo");
  const projectsDir = path.join(paseoHome, "projects");
  const agentsDir = path.join(paseoHome, "agents");
  const healthyProjectId = "proj-healthy-agent-rpc";
  const healthyWorkspaceId = "ws-healthy-agent-rpc";
  const orphanWorkspaceId = "c:\\Users\\paseo\\stale-project";
  const orphanProjectId = "proj-removed-agent-rpc";
  const healthyAgentId = "agent-healthy-rpc";
  const orphanAgentId = "a41e87d0-3847-4e20-b8f0-9783be8a29aa";

  mkdirSync(projectsDir, { recursive: true });
  mkdirSync(agentsDir, { recursive: true });
  writeJson(path.join(projectsDir, "projects.json"), [
    {
      projectId: healthyProjectId,
      rootPath: healthyCwd,
      kind: "non_git",
      displayName: "healthy",
      customName: null,
      createdAt: CREATED_AT,
      updatedAt: HEALTHY_UPDATED_AT,
      archivedAt: null,
    },
  ]);
  writeJson(path.join(projectsDir, "workspaces.json"), [
    {
      workspaceId: healthyWorkspaceId,
      projectId: healthyProjectId,
      cwd: healthyCwd,
      kind: "directory",
      displayName: "healthy",
      title: null,
      branch: null,
      baseBranch: null,
      createdAt: CREATED_AT,
      updatedAt: HEALTHY_UPDATED_AT,
      archivedAt: null,
    },
    {
      workspaceId: orphanWorkspaceId,
      projectId: orphanProjectId,
      cwd: orphanCwd,
      kind: "directory",
      displayName: "stale project",
      title: null,
      branch: null,
      baseBranch: null,
      createdAt: CREATED_AT,
      updatedAt: ORPHAN_ARCHIVED_AT,
      archivedAt: ORPHAN_ARCHIVED_AT,
    },
  ]);
  writeJson(path.join(agentsDir, `${healthyAgentId}.json`), {
    id: healthyAgentId,
    provider: "codex",
    cwd: healthyCwd,
    workspaceId: healthyWorkspaceId,
    createdAt: CREATED_AT,
    updatedAt: HEALTHY_UPDATED_AT,
    lastActivityAt: HEALTHY_UPDATED_AT,
    lastUserMessageAt: null,
    title: "Healthy Agent",
    labels: {},
    lastStatus: "idle",
    lastModeId: "full-access",
    config: null,
    persistence: null,
  });
  writeJson(path.join(agentsDir, `${orphanAgentId}.json`), {
    id: orphanAgentId,
    provider: "codex",
    cwd: orphanCwd,
    workspaceId: orphanWorkspaceId,
    createdAt: CREATED_AT,
    updatedAt: ORPHAN_ARCHIVED_AT,
    lastActivityAt: ORPHAN_ARCHIVED_AT,
    lastUserMessageAt: null,
    title: "Orphaned Archived Agent",
    labels: {},
    lastStatus: "closed",
    lastModeId: "full-access",
    config: null,
    persistence: null,
    archivedAt: ORPHAN_ARCHIVED_AT,
  });

  return {
    healthyProjectId,
    healthyWorkspaceId,
    orphanWorkspaceId,
    healthyAgentId,
    orphanAgentId,
    paseoHomeRoot,
    cleanupPaths: [healthyCwd, orphanCwd, paseoHomeRoot],
  };
}

function writeJson(filePath: string, value: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function removeTempPaths(paths: readonly string[]): Promise<void> {
  await Promise.all(
    paths.map((target) =>
      rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
    ),
  );
}

interface AgentDirectoryEntrySummaryInput {
  agent: {
    id: string;
    workspaceId?: string;
    archivedAt?: string | null;
  };
  project: {
    projectKey: string;
    projectName: string;
    workspaceName?: string | null;
  };
}

function healthyAgentSummary(fixture: StaleAgentFixture) {
  return {
    agentId: fixture.healthyAgentId,
    workspaceId: fixture.healthyWorkspaceId,
    archivedAt: null,
    projectKey: fixture.healthyProjectId,
    projectName: "healthy",
    workspaceName: "healthy",
  };
}

function toAgentEntrySummary(entry: AgentDirectoryEntrySummaryInput) {
  return {
    agentId: entry.agent.id,
    workspaceId: entry.agent.workspaceId,
    archivedAt: entry.agent.archivedAt ?? null,
    projectKey: entry.project.projectKey,
    projectName: entry.project.projectName,
    workspaceName: entry.project.workspaceName ?? null,
  };
}

interface RawSessionPeer {
  request(
    message: Record<string, unknown>,
  ): Promise<{ type: string; payload: Record<string, unknown> }>;
  close(): void;
}

async function connectRawSessionPeer(port: number): Promise<RawSessionPeer> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const frames: Array<Record<string, unknown>> = [];
  socket.on("message", (data, binary) => {
    if (!binary) frames.push(JSON.parse(data.toString()) as Record<string, unknown>);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  socket.send(
    JSON.stringify({
      type: "hello",
      clientType: "browser",
      clientId: "clid_ws_discovery_e2e",
      protocolVersion: 1,
      appVersion: "0.19.2",
      capabilities: {},
    }),
  );
  await expect
    .poll(() =>
      frames.some(
        (frame) =>
          frame.type === "session" &&
          (frame.message as { type?: string; payload?: { status?: string } })?.type === "status" &&
          (frame.message as { payload?: { status?: string } })?.payload?.status === "server_info",
      ),
    )
    .toBe(true);

  return {
    async request(message: Record<string, unknown>) {
      const startIndex = frames.length;
      socket.send(JSON.stringify({ type: "session", message }));
      let found: Record<string, unknown> | undefined;
      await expect
        .poll(() => {
          found = frames
            .slice(startIndex)
            .find(
              (frame) =>
                frame.type === "session" &&
                (frame.message as { payload?: { requestId?: string } })?.payload?.requestId ===
                  message.requestId,
            );
          return Boolean(found);
        })
        .toBe(true);
      return found!.message as { type: string; payload: Record<string, unknown> };
    },
    close() {
      socket.close();
    },
  };
}

function seedDiscoveryFixture(): {
  repoRoot: string;
  wsAlphaDir: string;
  paseoHomeRoot: string;
  cleanupPaths: string[];
} {
  const repoRoot = mkdtempSync(path.join(os.tmpdir(), "paseo-ws-discovery-"));
  const wsWordDir = path.join(repoRoot, "w1");
  const wsInsideDir = path.join(repoRoot, "w2");
  const wsAlphaDir = path.join(repoRoot, "alpha");
  const wsOtherDir = mkdtempSync(path.join(os.tmpdir(), "paseo-ws-other-"));
  mkdirSync(wsWordDir, { recursive: true });
  mkdirSync(wsInsideDir, { recursive: true });
  mkdirSync(wsAlphaDir, { recursive: true });

  const paseoHomeRoot = mkdtempSync(path.join(os.tmpdir(), "paseo-ws-discovery-home-"));
  const paseoHome = path.join(paseoHomeRoot, ".paseo");
  const projectsDir = path.join(paseoHome, "projects");
  const agentsDir = path.join(paseoHome, "agents");
  mkdirSync(projectsDir, { recursive: true });
  mkdirSync(agentsDir, { recursive: true });

  writeJson(path.join(projectsDir, "projects.json"), [
    {
      projectId: "prj_disc",
      rootPath: repoRoot,
      kind: "non_git",
      displayName: "Discovery Project",
      customName: null,
      createdAt: CREATED_AT,
      updatedAt: HEALTHY_UPDATED_AT,
      archivedAt: null,
    },
    {
      projectId: "prj_other",
      rootPath: wsOtherDir,
      kind: "non_git",
      displayName: "Other",
      customName: null,
      createdAt: CREATED_AT,
      updatedAt: HEALTHY_UPDATED_AT,
      archivedAt: null,
    },
  ]);

  writeJson(path.join(projectsDir, "workspaces.json"), [
    {
      workspaceId: "wks_zeta91_word",
      projectId: "prj_disc",
      cwd: wsWordDir,
      kind: "directory",
      displayName: "Zeta91",
      title: "Zeta91",
      branch: "feat/zeta91",
      baseBranch: "origin/main",
      metadata: { issues: ["#77"] },
      createdAt: "2026-06-01T10:00:00.000Z",
      updatedAt: "2026-06-01T10:00:00.000Z",
      archivedAt: null,
    },
    {
      workspaceId: "wks_unzeta91d_inside",
      projectId: "prj_disc",
      cwd: wsInsideDir,
      kind: "directory",
      displayName: "Unzeta91d",
      title: "Unzeta91d",
      branch: "feat/unzeta91d",
      baseBranch: "origin/main",
      createdAt: "2026-06-05T10:00:00.000Z",
      updatedAt: "2026-06-05T10:00:00.000Z",
      archivedAt: null,
    },
    {
      workspaceId: "wks_alpha",
      projectId: "prj_disc",
      cwd: wsAlphaDir,
      kind: "directory",
      displayName: "Alpha",
      title: "Alpha",
      createdAt: "2026-06-01T10:00:00.000Z",
      updatedAt: "2026-06-01T10:00:00.000Z",
      archivedAt: null,
    },
    {
      workspaceId: "wks_outside",
      projectId: "prj_other",
      cwd: wsOtherDir,
      kind: "directory",
      displayName: "Zeta91 Outside",
      title: "Zeta91 Outside",
      createdAt: "2026-06-06T10:00:00.000Z",
      updatedAt: "2026-06-06T10:00:00.000Z",
      archivedAt: null,
    },
  ]);

  const baseAgent = {
    provider: "codex",
    createdAt: CREATED_AT,
    lastUserMessageAt: null,
    labels: {},
    lastModeId: "full-access",
    config: null,
    persistence: null,
  };
  writeJson(path.join(agentsDir, "ag_word_older.json"), {
    ...baseAgent,
    id: "ag_word_older",
    cwd: wsAlphaDir,
    workspaceId: "wks_alpha",
    title: "Zeta91 Lead",
    lastStatus: "running",
    updatedAt: "2026-06-01T10:00:00.000Z",
    lastActivityAt: "2026-06-01T10:00:00.000Z",
  });
  writeJson(path.join(agentsDir, "ag_inside_newer.json"), {
    ...baseAgent,
    id: "ag_inside_newer",
    cwd: wsAlphaDir,
    workspaceId: "wks_alpha",
    title: "Unzeta91d Helper",
    lastStatus: "idle",
    updatedAt: "2026-06-05T10:00:00.000Z",
    lastActivityAt: "2026-06-05T10:00:00.000Z",
  });
  writeJson(path.join(agentsDir, "ag_other_ws.json"), {
    ...baseAgent,
    id: "ag_other_ws",
    cwd: wsOtherDir,
    workspaceId: "wks_outside",
    title: "Zeta91 Outside",
    lastStatus: "idle",
    updatedAt: "2026-06-06T10:00:00.000Z",
    lastActivityAt: "2026-06-06T10:00:00.000Z",
  });

  return {
    repoRoot,
    wsAlphaDir,
    paseoHomeRoot,
    cleanupPaths: [repoRoot, wsOtherDir, paseoHomeRoot],
  };
}
