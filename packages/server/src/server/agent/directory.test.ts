import { resolveWorkspaceRootAgent } from "../workspace-directory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { projectTestStoredAgent } from "./test-utils/agent-projector.js";
import {
  TestAgentStorage as AgentStorage,
  readAllTestAgentRecords,
} from "../test-utils/agent-storage.js";
import { workspaceReadsFromListAll } from "../test-utils/workspace-reads.js";
import {
  AgentDirectory,
  createFetchAgentsPager,
  matchesAgentSnapshotFilters,
  type BackgroundVisibility,
  type FetchAgentsSortKey,
  type QueryAgentHistoryInput,
} from "./directory.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import type { SortSpec } from "../pagination/sortable-pager.js";
import { openDaemonDatabase } from "../database/index.js";
import {
  agentStorageSchema,
  parseStoredAgentRecord,
  type StoredAgentRecord,
} from "./agent-storage.js";
import { AgentStorageTable } from "./agent-storage-table.js";
import { createManagedAgent } from "./test-utils/managed-agent.js";

const NOW = "2026-03-01T12:00:00.000Z";

let home: string;
let storage: AgentStorage;
let directory: AgentDirectory;
let registeredProviders: string[];
let projected: string[];

function workspace(workspaceId: string, background: boolean): PersistedWorkspaceRecord {
  return {
    workspaceId,
    projectId: "project",
    cwd: home,
    kind: "local_checkout",
    displayName: workspaceId,
    background,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  };
}

function workspacesStub(entries: readonly PersistedWorkspaceRecord[]) {
  return {
    ...workspaceReadsFromListAll,
    listAll: async () => [...entries],
    get: async (id: string) => entries.find((entry) => entry.workspaceId === id) ?? null,
  };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agent-directory-"));
  storage = new AgentStorage(home, createTestLogger());
  const base = {
    provider: "codex",
    cwd: home,
    createdAt: NOW,
    updatedAt: NOW,
    labels: {},
    lastStatus: "idle" as const,
  };
  await storage.upsert({ ...base, id: "visible", workspaceId: "open" });
  await storage.upsert({ ...base, id: "background", workspaceId: "open", background: true });
  await storage.upsert({ ...base, id: "in-background-workspace", workspaceId: "hidden" });
  await storage.upsert({ ...base, id: "internal", workspaceId: "open", internal: true });
  const workspaces = [workspace("open", false), workspace("hidden", true)];
  registeredProviders = ["codex"];
  projected = [];
  directory = new AgentDirectory({
    storage,
    manager: { listAgents: () => [], listBusyAgentIds: () => [] },
    workspaces: workspacesStub(workspaces),
    projectLive: () => {
      throw new Error("No live agents in this suite");
    },
    projectStored: (record, providers) => {
      projected.push(record.id);
      return projectTestStoredAgent(record, { validProviders: providers });
    },
    isProviderVisible: () => true,
    registeredProviders: () => registeredProviders,
  });
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function listedIds(includeBackground: BackgroundVisibility): Promise<string[]> {
  return (await directory.list({ includeBackground })).map((agent) => agent.id).toSorted();
}

test("queryAgents only projects the selected page winners", async () => {
  const page = await directory.queryAgents({ includeBackground: true, limit: 1 });
  expect(page.entries).toHaveLength(1);
  expect(projected).toEqual([page.entries[0]!.agent.id]);
});

test("archived status priorities in SQLite queryRows match projected snapshots without hydrating non-page rows", async () => {
  const record = (await storage.get("visible"))!;
  const pager = createFetchAgentsPager();
  const sort = [{ key: "status_priority", direction: "asc" }] as const;
  for (const [lastStatus, attentionReason, requiresAttention] of [
    ["idle", "permission", true],
    ["idle", "permission", false],
    ["error", "error", true],
    ["running", null, false],
    ["initializing", null, false],
    ["closed", null, false],
  ] as const) {
    const stored = {
      ...record,
      archivedAt: NOW,
      lastStatus,
      attentionReason,
      requiresAttention,
    };
    const full = projectTestStoredAgent(stored, {
      validProviders: ["codex"],
      backgroundWork: { count: 3 },
      waitingOn: 2,
    });
    expect(full.backgroundWork).toBeUndefined();
    expect(full.waitingOn).toBeUndefined();
    await storage.upsert(stored);
    const batch = await storage.queryRows({
      filter: { archived: "only" },
      order: { kind: "sort", specs: sort },
      limit: 1,
    });
    expect(batch.rows).toHaveLength(1);
    expect(batch.rows[0]!.archivedAt).toBe(NOW);
    expect(batch.rows[0]!.sortValues[0]).toBe(
      pager.decode(pager.encode(full, sort), sort).values.status_priority,
    );
    expect(projected).toEqual([]);
  }
});

test("default lists hide agents that are background or live in a background workspace", async () => {
  expect(await listedIds(false)).toEqual(["visible"]);
});

test("each list uses the current provider registry, including history of unavailable providers", async () => {
  expect(await listedIds(false)).toEqual(["visible"]);
  registeredProviders = [];
  expect(await listedIds(false)).toEqual([]);
  expect(
    (await directory.list({ includeUnavailablePersisted: true })).map((agent) => agent.id),
  ).toEqual(["visible"]);
});

test("inclusive lists show every background agent", async () => {
  expect(await listedIds(true)).toEqual(["background", "in-background-workspace", "visible"]);
});

test("workspace-only visibility hides agent-level background agents from older clients", async () => {
  expect(await listedIds("workspaces")).toEqual(["in-background-workspace", "visible"]);
});

test("includes applies the same visibility to a single agent", async () => {
  const background = { workspaceId: "open", background: true };
  const inBackgroundWorkspace = { workspaceId: "hidden" };
  expect(await directory.includes(background)).toBe(false);
  expect(await directory.includes(background, "workspaces")).toBe(false);
  expect(await directory.includes(background, true)).toBe(true);
  expect(await directory.includes(inBackgroundWorkspace)).toBe(false);
  expect(await directory.includes(inBackgroundWorkspace, "workspaces")).toBe(true);
});

test("prompt recency ignores background agents", async () => {
  const base = {
    provider: "codex",
    cwd: home,
    workspaceId: "open",
    createdAt: NOW,
    updatedAt: NOW,
    labels: {},
    lastStatus: "idle" as const,
  };
  await storage.upsert({ ...base, id: "visible", lastUserMessageAt: "2026-03-02T00:00:00.000Z" });
  await storage.upsert({
    ...base,
    id: "background",
    background: true,
    lastUserMessageAt: "2026-03-03T00:00:00.000Z",
  });
  expect(await directory.workspaceLastUserMessageTimes()).toEqual(
    new Map([["open", "2026-03-02T00:00:00.000Z"]]),
  );
});

test("scoped status queries retain cross-workspace parent context", async () => {
  const base = { provider: "codex", cwd: home, createdAt: NOW, updatedAt: NOW };
  await storage.upsert({ ...base, id: "parent", workspaceId: "open" });
  await storage.upsert({
    ...base,
    id: "child",
    workspaceId: "hidden",
    labels: { "paseo.parent-agent-id": "parent" },
    lastStatus: "running",
  });
  const agents = await directory.list({
    workspaceIds: ["hidden"],
    includeBackground: true,
    includeAncestors: true,
  });
  const child = agents.find((agent) => agent.id === "child")!;
  expect(
    resolveWorkspaceRootAgent(child, new Map(agents.map((agent) => [agent.id, agent])))?.id,
  ).toBe("child");
  expect(child.status).toBe("running");
  expect(
    (await directory.list({ workspaceIds: ["hidden"], includeBackground: true })).map((a) => a.id),
  ).not.toContain("parent");
});

async function withAgentQueryDirectory(run: (directory: AgentDirectory) => Promise<void>) {
  const queryHome = await mkdtemp(join(tmpdir(), "agent-directory-query-"));
  try {
    const userHome = homedir();
    const repoCwd = join(userHome, "dev", "paseo");
    const subCwd = join(repoCwd, "packages", "server");
    const siblingCwd = join(userHome, "dev", "paseo-other");
    const workspaces: PersistedWorkspaceRecord[] = [
      {
        workspaceId: "wks_main",
        projectId: "prj_1",
        cwd: repoCwd,
        kind: "local_checkout",
        displayName: "main",
        branch: "main",
        background: false,
        createdAt: NOW,
        updatedAt: NOW,
        archivedAt: null,
      },
      {
        workspaceId: "wks_sub",
        projectId: "prj_1",
        cwd: subCwd,
        kind: "worktree",
        displayName: "feat-sub",
        branch: "feat/sub",
        background: false,
        createdAt: NOW,
        updatedAt: NOW,
        archivedAt: null,
      },
      {
        workspaceId: "wks_sibling",
        projectId: "prj_2",
        cwd: siblingCwd,
        kind: "local_checkout",
        displayName: "other",
        branch: "main",
        background: false,
        createdAt: NOW,
        updatedAt: NOW,
        archivedAt: null,
      },
    ];
    const queryStorage = new AgentStorage(queryHome, createTestLogger());
    await queryStorage.upsert({
      id: "ag-running",
      provider: "codex",
      config: { model: "gpt-5.4" },
      cwd: subCwd,
      workspaceId: "wks_sub",
      title: "Relay Lead",
      labels: { role: "lead" },
      lastStatus: "running",
      createdAt: NOW,
      updatedAt: "2026-03-01T12:00:00.000Z",
    });
    await queryStorage.upsert({
      id: "ag-idle",
      provider: "claude",
      config: { model: "claude-sonnet-4-6" },
      cwd: repoCwd,
      workspaceId: "wks_main",
      title: "Builder",
      labels: { role: "worker" },
      lastStatus: "idle",
      createdAt: NOW,
      updatedAt: "2026-03-02T12:00:00.000Z",
    });
    await queryStorage.upsert({
      id: "ag-archived",
      provider: "codex",
      cwd: repoCwd,
      workspaceId: "wks_main",
      title: "Archived Lead",
      labels: { role: "lead" },
      lastStatus: "closed",
      createdAt: NOW,
      updatedAt: "2026-03-03T12:00:00.000Z",
      archivedAt: "2026-03-03T12:00:00.000Z",
    });
    await queryStorage.upsert({
      id: "ag-sibling",
      provider: "codex",
      cwd: siblingCwd,
      workspaceId: "wks_sibling",
      title: "Sibling",
      labels: { role: "lead" },
      lastStatus: "idle",
      createdAt: NOW,
      updatedAt: "2026-03-04T12:00:00.000Z",
    });

    const queryDir = new AgentDirectory({
      storage: queryStorage,
      manager: { listAgents: () => [], listBusyAgentIds: () => [] },
      workspaces: workspacesStub(workspaces),
      resolveProjectPlacement: async (workspaceId) => {
        const ws = workspaces.find((entry) => entry.workspaceId === workspaceId);
        if (!ws) return null;
        return {
          projectKey: ws.projectId,
          projectName: ws.projectId === "prj_1" ? "Paseo Repo" : "Quartz Ledger",
          workspaceName: ws.displayName,
          checkout: {
            isGit: true,
            currentBranch: ws.branch ?? null,
            repoRoot: ws.cwd,
            worktreeRoot: ws.cwd,
            isPaseoWorktree: ws.kind === "worktree",
            remoteUrl: null,
          },
        };
      },
      projectLive: () => {
        throw new Error("No live agents");
      },
      projectStored: (record) =>
        projectTestStoredAgent(record, { validProviders: ["codex", "claude"] }),
      isProviderVisible: () => true,
      registeredProviders: () => ["codex", "claude"],
    });

    await run(queryDir);
  } finally {
    await rm(queryHome, { recursive: true, force: true });
  }
}

test("queryAgents filters by workspaceId, cwd, statuses, labels, archived, and background", async () => {
  await withAgentQueryDirectory(async (queryDir) => {
    // cwd expands ~/ and matches descendants but not sibling prefix (sorted by updated_at desc)
    const byCwd = await queryDir.queryAgents({ cwd: "~/dev/paseo" });
    expect(byCwd.entries.map((e) => e.agent.id)).toEqual(["ag-idle", "ag-running"]);
    expect(byCwd.totalCount).toBe(2);
    expect(byCwd.hasMore).toBe(false);

    // workspaceId filter
    expect(
      (await queryDir.queryAgents({ workspaceId: "wks_main" })).entries.map((e) => e.agent.id),
    ).toEqual(["ag-idle"]);

    // statuses + labels + includeArchived
    expect(
      (
        await queryDir.queryAgents({
          statuses: ["closed"],
          labels: { role: "lead" },
          includeArchived: true,
        })
      ).entries.map((e) => e.agent.id),
    ).toEqual(["ag-archived"]);

    // query matches provider/model, branch, projectName, id, title
    expect(
      (await queryDir.queryAgents({ query: "codex/gpt-5.4" })).entries.map((e) => e.agent.id),
    ).toEqual(["ag-running"]);
    expect(
      (await queryDir.queryAgents({ query: "feat/sub" })).entries.map((e) => e.agent.id),
    ).toEqual(["ag-running"]);
    expect(
      (await queryDir.queryAgents({ query: "Quartz Ledger" })).entries.map((e) => e.agent.id),
    ).toEqual(["ag-sibling"]);
  });
});

test.runIf(process.platform === "win32")(
  "queryAgents expands ~\\ backslash home prefix on Windows",
  async () => {
    await withAgentQueryDirectory(async (queryDir) => {
      const byBackslashCwd = await queryDir.queryAgents({ cwd: "~\\dev\\paseo" });
      expect(byBackslashCwd.entries.map((e) => e.agent.id)).toEqual(["ag-idle", "ag-running"]);
    });
  },
);

test("queryAgents defaults to updated_at desc with cursor pagination without query and ranks by match class then recency with query", async () => {
  const sortHome = await mkdtemp(join(tmpdir(), "agent-directory-sort-"));
  try {
    const queryStorage = new AgentStorage(sortHome, createTestLogger());
    const wsNewer: PersistedWorkspaceRecord = {
      workspaceId: "wks_newer",
      projectId: "prj_sort",
      cwd: home,
      kind: "local_checkout",
      displayName: "newer",
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    };
    const wsOlder: PersistedWorkspaceRecord = {
      workspaceId: "wks_older",
      projectId: "prj_sort",
      cwd: home,
      kind: "local_checkout",
      displayName: "older",
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    };
    const workspaces = [wsNewer, wsOlder];
    await queryStorage.upsert({
      id: "ag-idle-attention",
      provider: "codex",
      cwd: home,
      workspaceId: "wks_older",
      title: "relay attention",
      lastStatus: "idle",
      requiresAttention: true,
      attentionReason: "finished",
      createdAt: NOW,
      updatedAt: "2026-03-01T12:00:00.000Z",
    });
    await queryStorage.upsert({
      id: "ag-running-word",
      provider: "codex",
      cwd: home,
      workspaceId: "wks_older",
      title: "relay worker",
      lastStatus: "running",
      createdAt: NOW,
      updatedAt: "2026-03-02T12:00:00.000Z",
    });
    await queryStorage.upsert({
      id: "ag-inside-word",
      provider: "codex",
      cwd: home,
      workspaceId: "wks_newer",
      title: "unrelayed",
      lastStatus: "idle",
      createdAt: NOW,
      updatedAt: "2026-03-04T12:00:00.000Z",
    });
    await queryStorage.upsert({
      id: "ag-scattered",
      provider: "codex",
      cwd: home,
      workspaceId: "wks_newer",
      title: "rxexlxaxy",
      lastStatus: "idle",
      createdAt: NOW,
      updatedAt: "2026-03-05T12:00:00.000Z",
    });

    const resolvedPlacementIds: string[] = [];
    const queryDir = new AgentDirectory({
      storage: queryStorage,
      manager: { listAgents: () => [], listBusyAgentIds: () => [] },
      workspaces: workspacesStub(workspaces),
      listWorkspaceProjectKeys: async (workspaceIds) =>
        new Map(
          workspaces
            .filter((entry) => workspaceIds.includes(entry.workspaceId))
            .map((entry) => [entry.workspaceId, entry.projectId]),
        ),
      resolveProjectPlacement: async (workspaceId) => {
        resolvedPlacementIds.push(workspaceId);
        const ws = workspaces.find((entry) => entry.workspaceId === workspaceId);
        if (!ws) return null;
        return {
          projectKey: ws.projectId,
          projectName: "Sort Project",
          workspaceName: ws.displayName,
          checkout: {
            isGit: false,
            currentBranch: null,
            repoRoot: ws.cwd,
            worktreeRoot: ws.cwd,
            isPaseoWorktree: false,
            remoteUrl: null,
          },
        };
      },
      projectLive: () => {
        throw new Error("No live agents");
      },
      projectStored: (record) => projectTestStoredAgent(record, { validProviders: ["codex"] }),
      isProviderVisible: () => true,
      registeredProviders: () => ["codex", "claude"],
    });

    // Without query: updated_at desc (matching fetch_agents_request), cursor pagination, and bounded placement resolution
    const unfilteredP1 = await queryDir.queryAgents({ requireProjectPlacement: true, limit: 2 });
    expect(unfilteredP1.totalCount).toBe(4);
    expect(unfilteredP1.hasMore).toBe(true);
    expect(unfilteredP1.nextCursor).toBeTypeOf("string");
    expect(unfilteredP1.entries.map((e) => e.agent.id)).toEqual(["ag-scattered", "ag-inside-word"]);
    expect(resolvedPlacementIds).toEqual(["wks_newer"]);

    resolvedPlacementIds.length = 0;
    const unfilteredP2 = await queryDir.queryAgents({
      requireProjectPlacement: true,
      limit: 2,
      cursor: unfilteredP1.nextCursor!,
    });
    expect(unfilteredP2.totalCount).toBe(4);
    expect(unfilteredP2.hasMore).toBe(false);
    expect(unfilteredP2.nextCursor).toBeNull();
    expect(unfilteredP2.entries.map((e) => e.agent.id)).toEqual([
      "ag-running-word",
      "ag-idle-attention",
    ]);
    expect(resolvedPlacementIds).toEqual(["wks_older"]);

    // With query: word matches first (ordered by recency desc), then inside-word, then scattered
    const ranked = await queryDir.queryAgents({ query: "relay", limit: 3 });
    expect(ranked.totalCount).toBe(4);
    expect(ranked.hasMore).toBe(true);
    expect(ranked.entries.map((e) => e.agent.id)).toEqual([
      "ag-running-word",
      "ag-idle-attention",
      "ag-inside-word",
    ]);

    // With order: "attention", unqueried results sort by attention, status priority, then recency desc across pages
    const attentionP1 = await queryDir.queryAgents({ order: "attention", limit: 2 });
    expect(attentionP1.totalCount).toBe(4);
    expect(attentionP1.hasMore).toBe(true);
    expect(attentionP1.entries.map((e) => e.agent.id)).toEqual([
      "ag-idle-attention",
      "ag-running-word",
    ]);
    const attentionP2 = await queryDir.queryAgents({
      order: "attention",
      limit: 2,
      cursor: attentionP1.nextCursor!,
    });
    expect(attentionP2.hasMore).toBe(false);
    expect(attentionP2.nextCursor).toBeNull();
    expect(attentionP2.entries.map((e) => e.agent.id)).toEqual(["ag-scattered", "ag-inside-word"]);
  } finally {
    await rm(sortHome, { recursive: true, force: true });
  }
});

/** The value of the first case that holds. */
function pick(...cases: [boolean, string][]): string | undefined {
  return cases.find(([holds]) => holds)?.[1];
}

/**
 * Enough agents to need several batches, with runs of equal timestamps that straddle them, every
 * reason a listing leaves an agent out, and live agents to merge in between.
 */
async function seedHistory() {
  const at = (seconds: number) => new Date(Date.parse(NOW) + seconds * 1000).toISOString();
  const records: StoredAgentRecord[] = Array.from({ length: 1200 }, (_, index) => {
    const tick = Math.floor(index / 7);
    const every = (n: number) => index % n === 1;
    return {
      id: `agent-${String((index * 769) % 1200).padStart(4, "0")}`,
      provider: pick([every(31), "uninstalled"], [every(37), "hidden-provider"]) ?? "codex",
      cwd: home,
      workspaceId: every(17) ? undefined : (pick([every(11), "hidden"]) ?? "open"),
      title: every(4) ? null : `Task ${index % 9}`,
      createdAt: at(-(index % 13)),
      updatedAt: at(tick),
      lastActivityAt: pick([every(5), at(tick + 40)], [every(3), at(tick - 40)]),
      archivedAt: index % 3 === 0 ? at(Math.floor(index / 50)) : undefined,
      lastStatus: every(41) ? "error" : "idle",
      labels: {
        ...(every(29) ? { team: "a" } : {}),
        ...(every(8) ? { [PARENT_AGENT_ID_LABEL]: "agent-0000" } : {}),
        // A blank parent label names no parent.
        ...(every(43) ? { [PARENT_AGENT_ID_LABEL]: "\t\u00a0 " } : {}),
      },
      internal: every(19),
      background: every(23),
    };
  });
  for (const record of records) await storage.upsert(record);
  const live = [0, 4, 500, 506, 507, 1199].map((index) => records[index]!);
  return { records, live };
}

const isHistoryProviderVisible = (provider: string) => provider !== "hidden-provider";

async function historyDirectory(input: {
  live: StoredAgentRecord[];
  storage?: ConstructorParameters<typeof AgentDirectory>[0]["storage"];
}) {
  const workspaces = [workspace("open", false), workspace("hidden", true)];
  const byId = new Map(input.live.map((record) => [record.id, record]));
  return new AgentDirectory({
    storage: input.storage ?? storage,
    manager: {
      listAgents: () =>
        input.live.map((record) =>
          Object.assign(createManagedAgent({ id: record.id, cwd: record.cwd }), {
            workspaceId: record.workspaceId,
            labels: record.labels ?? {},
            internal: record.internal,
            background: record.background,
          }),
        ),
      listBusyAgentIds: () => [],
    },
    workspaces: workspacesStub(workspaces),
    projectLive: async (agent) =>
      projectTestStoredAgent(byId.get(agent.id)!, { validProviders: registeredProviders }),
    projectStored: (record, providers) =>
      projectTestStoredAgent(record, { validProviders: providers }),
    isProviderVisible: isHistoryProviderVisible,
    registeredProviders: () => registeredProviders,
  });
}

test("queryAgentHistory lists what sorting the whole directory lists, from any cursor", async () => {
  const { live } = await seedHistory();
  const history = await historyDirectory({ live });
  const pager = createFetchAgentsPager();
  const filters: QueryAgentHistoryInput[] = [
    { includeArchived: true },
    { includeArchived: true, includeBackground: true },
    { includeArchived: true, includeBackground: "workspaces" },
    { includeArchived: false },
    { archivedOnly: true },
    { includeArchived: true, excludeSubagents: true },
    { includeArchived: true, labels: { team: "a" } },
    { includeArchived: true, statuses: ["error"] },
    { includeArchived: true, workspaceId: "hidden", includeBackground: true },
  ];
  const sorts: SortSpec<FetchAgentsSortKey>[][] = [
    [{ key: "updated_at", direction: "desc" }],
    [{ key: "updated_at", direction: "asc" }],
    [{ key: "created_at", direction: "desc" }],
    [{ key: "archived_at", direction: "desc" }],
    [{ key: "archived_at", direction: "asc" }],
    [{ key: "title", direction: "asc" }],
    [
      { key: "updated_at", direction: "desc" },
      { key: "created_at", direction: "asc" },
    ],
  ];

  async function collectAllHistoryIds(
    filter: QueryAgentHistoryInput,
    sort: SortSpec<FetchAgentsSortKey>[],
    startCursor: string | undefined,
  ): Promise<string[]> {
    const collected: string[] = [];
    let cursor = startCursor;
    for (;;) {
      const page = await history.queryAgentHistory({
        ...filter,
        includeUnavailablePersisted: true,
        sort,
        cursor,
        limit: 120,
      });
      collected.push(...page.entries.map((entry) => entry.agent.id));
      if (!page.hasMore) return collected;
      cursor = page.nextCursor ?? undefined;
    }
  }

  const allRecords = await readAllTestAgentRecords(storage);
  const liveById = new Map(live.map((record) => [record.id, record]));
  const combinedRecords = [...live, ...allRecords.filter((record) => !liveById.has(record.id))];

  for (const filter of filters) {
    const includeArchived = Boolean(filter.includeArchived || filter.archivedOnly);
    const candidateSnapshots = (
      await Promise.all(
        combinedRecords.map(async (record) => {
          if (!isHistoryProviderVisible(record.provider)) return null;
          if (!includeArchived && record.archivedAt) return null;
          if (filter.workspaceId && record.workspaceId !== filter.workspaceId) return null;
          if (!(await history.includes(record, filter.includeBackground))) return null;
          if (
            filter.labels &&
            !Object.entries(filter.labels).every(([key, value]) => record.labels?.[key] === value)
          ) {
            return null;
          }
          return projectTestStoredAgent(record, { validProviders: registeredProviders });
        }),
      )
    ).filter(
      (agent): agent is NonNullable<typeof agent> =>
        agent !== null && Boolean(agent.workspaceId) && matchesAgentSnapshotFilters(agent, filter),
    );
    const snapshots = new Map(candidateSnapshots.map((agent) => [agent.id, agent]));
    for (const sort of sorts) {
      const expected = pager.sorted(candidateSnapshots, sort).map((row) => row.id);
      const positions = [-1, 0, 4, 5, 505, expected.length - 1];
      for (const position of positions.filter((index) => index < expected.length)) {
        const last = snapshots.get(expected[position] ?? "");
        const startCursor = last ? pager.encode(last, sort) : undefined;
        const collected = await collectAllHistoryIds(filter, sort, startCursor);
        expect(collected, JSON.stringify({ filter, sort, position })).toEqual(
          expected.slice(position + 1),
        );
      }
    }
  }
}, 60_000);

test("queryAgentHistory places a live agent by its live timestamp, once, on its side of the cursor", async () => {
  const at = (seconds: number) => new Date(Date.parse(NOW) + seconds * 1000).toISOString();
  const record = (id: string, seconds: number): StoredAgentRecord => ({
    id,
    provider: "codex",
    cwd: home,
    workspaceId: "open",
    createdAt: NOW,
    updatedAt: at(seconds),
    lastStatus: "idle",
    labels: {},
  });
  const resumed = record("resumed", 10);
  for (const stored of [resumed, record("middle", 20), record("newest", 30)]) {
    await storage.upsert(stored);
  }
  // Live state has moved on since it was stored, past every other agent.
  const history = await historyDirectory({ live: [{ ...resumed, updatedAt: at(40) }] });
  const sort: SortSpec<FetchAgentsSortKey>[] = [{ key: "updated_at", direction: "desc" }];
  const pager = createFetchAgentsPager();

  // `visible` is the suite's seeded agent, older than these three.
  const all = await history.queryAgentHistory({
    includeArchived: true,
    sort,
    limit: 10,
  });
  expect(all.entries.map((entry) => entry.agent.id)).toEqual([
    "resumed",
    "newest",
    "middle",
    "visible",
  ]);

  const newest = all.entries[1]!.agent;
  const older = await history.queryAgentHistory({
    includeArchived: true,
    sort,
    cursor: pager.encode(newest, sort),
    limit: 10,
  });
  expect(older.entries.map((entry) => entry.agent.id)).toEqual(["middle", "visible"]);
});

test("queryAgentHistory decodes only page winners, and never a subagent or lookahead row", async () => {
  const database = openDaemonDatabase({
    path: ":memory:",
    modules: [agentStorageSchema],
    logger: createTestLogger(),
  });
  storage = new AgentStorage(home, createTestLogger(), { database });
  const record = (id: string, parentId?: string): StoredAgentRecord => ({
    id,
    provider: "codex",
    cwd: home,
    workspaceId: "open",
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: NOW,
    lastStatus: "idle",
    labels: parentId ? { [PARENT_AGENT_ID_LABEL]: parentId } : {},
  });
  for (const id of ["root-a", "root-b"]) await storage.upsert(record(id));
  for (const id of ["child-a", "child-b"]) await storage.upsert(record(id, "root-a"));
  // The same database, read through a table that says which records it decodes.
  const decoded: string[] = [];
  const table = new AgentStorageTable(database, (json, id) => {
    decoded.push(id);
    return parseStoredAgentRecord(JSON.parse(json));
  });
  const history = await historyDirectory({
    live: [],
    storage: {
      get: async (id) => table.get(id),
      getMany: async (ids) => table.getMany(ids),
      queryRows: async (query) => table.queryRows(query),
      countByWorkspace: async (filter) => table.countByWorkspace(filter),
      listActive: () => storage.listActive(),
      listByWorkspaces: (ids) => storage.listByWorkspaces(ids),
      lastUserMessageAtByWorkspace: (ids) => storage.lastUserMessageAtByWorkspace(ids),
    },
  });

  const page1 = await history.queryAgentHistory({
    archivedOnly: true,
    excludeSubagents: true,
    sort: [{ key: "updated_at", direction: "desc" }],
    limit: 1,
  });
  expect(page1.entries.map((entry) => entry.agent.id)).toEqual(["root-a"]);
  expect(page1.hasMore).toBe(true);
  expect(decoded).toEqual(["root-a"]);

  const page2 = await history.queryAgentHistory({
    archivedOnly: true,
    excludeSubagents: true,
    sort: [{ key: "updated_at", direction: "desc" }],
    cursor: page1.nextCursor!,
    limit: 1,
  });
  expect(page2.entries.map((entry) => entry.agent.id)).toEqual(["root-b"]);
  expect(page2.hasMore).toBe(false);
  expect(decoded).toEqual(["root-a", "root-b"]);
  database.close();
});
