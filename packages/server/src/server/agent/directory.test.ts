import { resolveWorkspaceRootAgent } from "../workspace-directory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";

import { compareMatchClasses, type MatchClass } from "@getpaseo/protocol/search/text-match";
import { createTestLogger } from "../../test-utils/test-logger.js";
import {
  AGENT_STATUS_SORT_ORDER,
  buildStoredAgentPayload,
  compareAgentListItems,
  resolveAgentListActivityTime,
} from "./agent-projections.js";
import { projectTestStoredAgent } from "./test-utils/agent-projector.js";
import { TestAgentStorage as AgentStorage } from "../test-utils/agent-storage.js";
import {
  AgentDirectory,
  agentQueryMatchClass,
  createFetchAgentsPager,
  matchesAgentSnapshotFilters,
  type BackgroundVisibility,
  type FetchAgentsSortKey,
  type QueryAgentsInput,
  type QueryAgentsResult,
  type ScanAgentsInput,
} from "./directory.js";
import type { AgentSnapshotPayload, ProjectPlacementPayload } from "../messages.js";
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
    manager: { listAgents: () => [] },
    workspaces: {
      get: async (id) => workspaces.find((entry) => entry.workspaceId === id) ?? null,
    },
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

test("paging candidates only project the selected stored row, once per request", async () => {
  const rows = await directory.listCandidates({ includeBackground: true });
  const row = rows.find((candidate) => candidate.id === "visible")!;
  expect(row.workspaceId).toBe("open");
  expect(projected).toEqual([]);
  expect(row.snapshot()).toBe(row.snapshot());
  expect(projected).toEqual(["visible"]);
});

test("archived status priorities match projected rows without projecting the archive", async () => {
  const record = (await storage.get("visible"))!;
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
    const [row] = await directory.listCandidates({ includeArchived: true });
    expect(row.archivedAt).toBe(NOW);
    const pager = createFetchAgentsPager();
    const sort = [{ key: "status_priority", direction: "asc" }] as const;
    expect(pager.encode(row, sort)).toBe(pager.encode(full, sort));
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
      manager: { listAgents: () => [] },
      workspaces: {
        get: async (id) => workspaces.find((entry) => entry.workspaceId === id) ?? null,
      },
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
      manager: { listAgents: () => [] },
      workspaces: {
        get: async (id) => workspaces.find((entry) => entry.workspaceId === id) ?? null,
      },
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
    },
    workspaces: {
      get: async (id) => workspaces.find((entry) => entry.workspaceId === id) ?? null,
    },
    projectLive: async (agent) =>
      projectTestStoredAgent(byId.get(agent.id)!, { validProviders: registeredProviders }),
    projectStored: (record, providers) =>
      projectTestStoredAgent(record, { validProviders: providers }),
    isProviderVisible: (provider) => provider !== "hidden-provider",
    registeredProviders: () => registeredProviders,
  });
}

test("a batched scan lists what sorting the whole directory lists, from any cursor", async () => {
  const { live } = await seedHistory();
  const history = await historyDirectory({ live });
  const pager = createFetchAgentsPager();
  const filters: ScanAgentsInput["filter"][] = [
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

  for (const filter of filters) {
    const candidates = await history.listCandidates({
      ...filter,
      includeArchived: filter.includeArchived || filter.archivedOnly,
      workspaceIds: filter.workspaceId ? [filter.workspaceId] : undefined,
      includeUnavailablePersisted: true,
    });
    const snapshots = new Map(candidates.map((row) => [row.id, row.snapshot()]));
    // What the scan applies and `listCandidates` does not.
    const kept = (id: string) => {
      const agent = snapshots.get(id);
      return Boolean(agent?.workspaceId) && matchesAgentSnapshotFilters(agent!, filter);
    };
    for (const sort of sorts) {
      const expected = pager
        .sorted(candidates, sort)
        .map((row) => row.id)
        .filter(kept);
      const positions = [-1, 0, 4, 5, 505, expected.length - 1];
      for (const position of positions.filter((index) => index < expected.length)) {
        const last = snapshots.get(expected[position] ?? "");
        const cursor = last ? pager.decode(pager.encode(last, sort), sort) : null;
        const scanned: string[] = [];
        const scan = history.scan({
          filter: { ...filter, includeUnavailablePersisted: true },
          sort,
          cursor,
          firstBatchSize: 5,
        });
        for await (const batch of scan) scanned.push(...batch.map((agent) => agent.id));
        expect(scanned, JSON.stringify({ filter, sort, position })).toEqual(
          expected.slice(position + 1),
        );
      }
    }
  }
}, 60_000);

test("a scan places a live agent by its live timestamp, once, on its side of the cursor", async () => {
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
  const scanAfter = async (cursor: ScanAgentsInput["cursor"]) => {
    const scan = history.scan({
      filter: { includeArchived: true },
      sort,
      cursor,
      firstBatchSize: 1,
    });
    const listed = [];
    for await (const batch of scan) listed.push(...batch);
    return listed;
  };

  // `visible` is the suite's seeded agent, older than these three.
  const all = await scanAfter(null);
  expect(all.map((agent) => agent.id)).toEqual(["resumed", "newest", "middle", "visible"]);

  const newest = (await all[1]!.load())!;
  const older = await scanAfter(pager.decode(pager.encode(newest, sort), sort));
  expect(older.map((agent) => agent.id)).toEqual(["middle", "visible"]);
});

test("a scan decodes a record only when it is loaded, and never a subagent it leaves out", async () => {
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
      listOrdered: async (query) => table.readOrdered(query),
      listActive: () => storage.listActive(),
      listByWorkspaces: (ids) => storage.listByWorkspaces(ids),
      lastUserMessageAtByWorkspace: (ids) => storage.lastUserMessageAtByWorkspace(ids),
    },
  });

  const listed = [];
  const scan = history.scan({
    filter: { archivedOnly: true, excludeSubagents: true },
    sort: [{ key: "updated_at", direction: "desc" }],
    cursor: null,
    firstBatchSize: 10,
  });
  for await (const batch of scan) listed.push(...batch);
  expect(listed.map((agent) => agent.id)).toEqual(["root-a", "root-b"]);
  expect(decoded).toEqual([]);

  await listed[0]!.load();
  expect(decoded).toEqual(["root-a"]);
  await listed[1]!.load();
  expect(decoded).toEqual(["root-a", "root-b"]);
  database.close();
});

test("memoized workspace ancestry keeps cycles unresolved", () => {
  const first = {
    id: "first",
    workspaceId: "workspace",
    labels: { "paseo.parent-agent-id": "second" },
  } as Parameters<typeof resolveWorkspaceRootAgent>[0];
  const second = { ...first, id: "second", labels: { "paseo.parent-agent-id": "first" } };
  const descendant = { ...first, id: "descendant" };
  const agents = new Map([first, second, descendant].map((agent) => [agent.id, agent]));
  const roots = new Map();
  expect(resolveWorkspaceRootAgent(first, agents, roots)).toBeNull();
  expect(resolveWorkspaceRootAgent(second, agents, roots)).toBeNull();
  expect(resolveWorkspaceRootAgent(descendant, agents, roots)).toBeNull();
});

// ---------------------------------------------------------------------------
// Reference baseline implementation for queryAgents equivalence verification
// ---------------------------------------------------------------------------

const BASELINE_MATCH_CLASS_ORDER: Record<MatchClass, number> = {
  word: 0,
  "inside-word": 1,
  scattered: 2,
};

function baselineQueryAgentsWithQuery(
  candidates: readonly AgentSnapshotPayload[],
  input: QueryAgentsInput,
  queryText: string,
  projectKeys: ReadonlySet<string> | null,
  getPlacement: (workspaceId: string | undefined) => ProjectPlacementPayload | null,
  workspacesById: ReadonlyMap<string, PersistedWorkspaceRecord>,
): QueryAgentsResult {
  const decodedCursor = input.cursor
    ? (JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")) as {
        matchClassRank: number;
        recencyMs: number;
        id: string;
      })
    : null;
  const matched = candidates
    .map((agent) => {
      const project = getPlacement(agent.workspaceId);
      if (input.requireProjectPlacement && !project) return null;
      if (projectKeys?.size && (!project || !projectKeys.has(project.projectKey))) return null;
      const recencyMs = resolveAgentListActivityTime(agent);
      const wsRecord =
        !project && agent.workspaceId ? (workspacesById.get(agent.workspaceId) ?? null) : null;
      const matchClass = agentQueryMatchClass(queryText, agent, project, wsRecord);
      return matchClass ? { entry: { agent, project }, matchClass, recencyMs } : null;
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);
  matched.sort((left, right) => {
    const classDelta = compareMatchClasses(left.matchClass, right.matchClass);
    if (classDelta !== 0) return classDelta;
    if (right.recencyMs !== left.recencyMs) return right.recencyMs - left.recencyMs;
    return left.entry.agent.id.localeCompare(right.entry.agent.id);
  });
  const totalCount = matched.length;
  const afterCursor = decodedCursor
    ? matched.filter((item) => {
        const itemRank = BASELINE_MATCH_CLASS_ORDER[item.matchClass];
        if (itemRank !== decodedCursor.matchClassRank) {
          return itemRank > decodedCursor.matchClassRank;
        }
        if (item.recencyMs !== decodedCursor.recencyMs) {
          return item.recencyMs < decodedCursor.recencyMs;
        }
        return item.entry.agent.id.localeCompare(decodedCursor.id) > 0;
      })
    : matched;
  const sliced = input.limit !== undefined ? afterCursor.slice(0, input.limit) : afterCursor;
  const entries = sliced.map((item) => item.entry);
  const hasMore = sliced.length < afterCursor.length;
  const lastSelected = sliced.at(-1);
  const nextCursor =
    hasMore && lastSelected
      ? Buffer.from(
          JSON.stringify({
            mode: "agent_query",
            query: queryText,
            matchClassRank: BASELINE_MATCH_CLASS_ORDER[lastSelected.matchClass],
            recencyMs: lastSelected.recencyMs,
            id: lastSelected.entry.agent.id,
          }),
          "utf8",
        ).toString("base64url")
      : null;
  return { entries, totalCount, hasMore, nextCursor };
}

function baselineQueryAgentsByDefaultSort(
  candidates: readonly AgentSnapshotPayload[],
  input: QueryAgentsInput,
  projectKeys: ReadonlySet<string> | null,
  activePlacements: ReadonlyMap<string, ProjectPlacementPayload> | null,
  getPlacement: (workspaceId: string | undefined) => ProjectPlacementPayload | null,
): QueryAgentsResult {
  const pager = createFetchAgentsPager();
  const attentionOrder = input.order === "attention";
  const sort = pager.normalizeSort(undefined);
  const decodedAttentionCursor =
    attentionOrder && input.cursor
      ? (JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")) as {
          requiresAttention: boolean;
          statusRank: number;
          recencyMs: number;
          id: string;
        })
      : null;
  const decodedDefaultCursor =
    !attentionOrder && input.cursor ? pager.decode(input.cursor, sort) : null;

  const eligible = candidates.filter((agent) => {
    if (activePlacements) {
      if (!projectKeys?.size) return true;
      const placement = agent.workspaceId ? activePlacements.get(agent.workspaceId) : undefined;
      return Boolean(placement && projectKeys.has(placement.projectKey));
    }
    if (!input.requireProjectPlacement && !projectKeys?.size) return true;
    const placement = getPlacement(agent.workspaceId);
    if (!placement) return false;
    return !projectKeys?.size || projectKeys.has(placement.projectKey);
  });

  eligible.sort((left, right) =>
    attentionOrder ? compareAgentListItems(left, right) : pager.compare(left, right, sort),
  );
  const totalCount = eligible.length;
  let afterCursor = eligible;
  if (decodedAttentionCursor) {
    afterCursor = eligible.filter((agent) => {
      const attentionDelta =
        Number(decodedAttentionCursor.requiresAttention) - Number(agent.requiresAttention ?? false);
      if (attentionDelta !== 0) return attentionDelta > 0;
      const statusRank = AGENT_STATUS_SORT_ORDER[agent.status] ?? 999;
      if (statusRank !== decodedAttentionCursor.statusRank) {
        return statusRank > decodedAttentionCursor.statusRank;
      }
      const recencyMs = resolveAgentListActivityTime(agent);
      if (recencyMs !== decodedAttentionCursor.recencyMs) {
        return recencyMs < decodedAttentionCursor.recencyMs;
      }
      return agent.id.localeCompare(decodedAttentionCursor.id) > 0;
    });
  } else if (decodedDefaultCursor) {
    afterCursor = eligible.filter(
      (agent) => pager.compareWithCursor(agent, decodedDefaultCursor, sort) > 0,
    );
  }
  const sliced = input.limit !== undefined ? afterCursor.slice(0, input.limit) : afterCursor;
  const entries = sliced.map((agent) => ({
    agent,
    project: getPlacement(agent.workspaceId),
  }));
  const hasMore = sliced.length < afterCursor.length;
  const lastSelected = sliced.at(-1);
  let nextCursor: string | null = null;
  if (hasMore && lastSelected) {
    nextCursor = attentionOrder
      ? Buffer.from(
          JSON.stringify({
            mode: "agent_attention",
            requiresAttention: lastSelected.requiresAttention ?? false,
            statusRank: AGENT_STATUS_SORT_ORDER[lastSelected.status] ?? 999,
            recencyMs: resolveAgentListActivityTime(lastSelected),
            id: lastSelected.id,
          }),
          "utf8",
        ).toString("base64url")
      : pager.encode(lastSelected, sort);
  }
  return { entries, totalCount, hasMore, nextCursor };
}

function baselineQueryAgents(
  candidatesInput: readonly AgentSnapshotPayload[],
  input: QueryAgentsInput,
  placementsByWorkspaceId: ReadonlyMap<string, ProjectPlacementPayload>,
  workspacesById: ReadonlyMap<string, PersistedWorkspaceRecord>,
): QueryAgentsResult {
  const queryText = input.query?.trim() ?? "";
  const workspaceIdFilter = input.workspaceId?.trim() || undefined;
  const activePlacements = input.activePlacementsByWorkspaceId ?? null;
  let candidates = [...candidatesInput];
  if (workspaceIdFilter) {
    candidates = candidates.filter((agent) => agent.workspaceId === workspaceIdFilter);
  }
  if (activePlacements) {
    candidates = candidates.filter(
      (agent) =>
        !agent.archivedAt && agent.workspaceId != null && activePlacements.has(agent.workspaceId),
    );
  }
  candidates = candidates.filter((agent) => matchesAgentSnapshotFilters(agent, input));

  const projectKeys =
    input.projectKeys && input.projectKeys.length > 0
      ? new Set(input.projectKeys.filter((item) => item.trim().length > 0))
      : null;

  const getPlacement = (workspaceId: string | undefined): ProjectPlacementPayload | null => {
    if (!workspaceId) return null;
    if (activePlacements) return activePlacements.get(workspaceId) ?? null;
    return placementsByWorkspaceId.get(workspaceId) ?? null;
  };

  if (queryText.length > 0) {
    return baselineQueryAgentsWithQuery(
      candidates,
      input,
      queryText,
      projectKeys,
      getPlacement,
      workspacesById,
    );
  }
  return baselineQueryAgentsByDefaultSort(
    candidates,
    input,
    projectKeys,
    activePlacements,
    getPlacement,
  );
}

function buildEquivalenceFixture() {
  const userHome = homedir();
  const cwds = [
    join(userHome, "dev", "paseo"),
    join(userHome, "dev", "paseo", "packages", "server"),
    join(userHome, "dev", "paseo", "packages", "app"),
    join(userHome, "dev", "paseo-other"),
    join(userHome, "dev", "infra"),
  ];
  const statuses: AgentSnapshotPayload["status"][] = [
    "running",
    "initializing",
    "idle",
    "error",
    "closed",
  ];
  const titles = [
    "relay worker",
    "Relay Lead",
    "unrelayed task",
    "rxexlxaxy",
    "auth sync",
    "build runner",
    "relay-api handler",
    "dashboard polish",
  ];
  const providers = ["codex", "claude"];
  const models = ["gpt-5.4", "claude-sonnet-4-6", "o3-mini"];
  // Deliberately small timestamp pool so there are many exact ties across agents.
  const timestamps = Array.from({ length: 12 }, (_, idx) =>
    new Date(Date.parse("2026-04-01T00:00:00.000Z") + idx * 60_000).toISOString(),
  );

  const workspacesById = new Map<string, PersistedWorkspaceRecord>();
  const placementsByWorkspaceId = new Map<string, ProjectPlacementPayload>();
  for (let w = 0; w < 8; w++) {
    const workspaceId = `wks_${w}`;
    const cwd = cwds[w % cwds.length]!;
    const projectKey = `prj_${w % 3}`;
    workspacesById.set(workspaceId, {
      workspaceId,
      projectId: projectKey,
      cwd,
      kind: w % 2 === 0 ? "local_checkout" : "worktree",
      displayName: w % 3 === 0 ? `relay-ws-${w}` : `ws-${w}`,
      branch: w % 4 === 0 ? "feat/relay-sync" : `main-${w}`,
      background: false,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    });
    // Leave workspaces 6 and 7 without placements to exercise workspace record fallback.
    if (w < 6) {
      placementsByWorkspaceId.set(workspaceId, {
        projectKey,
        projectName: w % 2 === 0 ? "Paseo Relay" : "Other Project",
        workspaceName: w % 3 === 0 ? `relay-ws-${w}` : `ws-${w}`,
        checkout: {
          isGit: true,
          currentBranch: w % 4 === 0 ? "feat/relay-sync" : `main-${w}`,
          repoRoot: cwd,
          worktreeRoot: cwd,
          isPaseoWorktree: w % 2 === 1,
          remoteUrl: null,
        },
      });
    }
  }

  // Deterministic pseudo-random IDs including mixed case to test locale collation tie-breaking.
  const idPrefixes = ["ag", "Ag", "AG", "bg", "Bg", "zg"];
  const agents: AgentSnapshotPayload[] = [];
  for (let i = 0; i < 120; i++) {
    const wsIndex = i % 8;
    const workspaceId = `wks_${wsIndex}`;
    const cwd = cwds[wsIndex % cwds.length]!;
    const status = statuses[(i * 7 + 3) % statuses.length]!;
    const updatedAt = timestamps[(i * 5) % timestamps.length]!;
    const lastUserMessageAt = i % 3 === 0 ? timestamps[(i * 3 + 2) % timestamps.length]! : null;
    const requiresAttention = i % 5 === 0;
    const archivedAt = i % 11 === 0 ? timestamps[(i * 2) % timestamps.length]! : null;
    const provider = providers[i % providers.length]!;
    const model = models[i % models.length]!;
    const id = `${idPrefixes[i % idPrefixes.length]}-${String((i * 37) % 120).padStart(3, "0")}-${i}`;
    agents.push({
      serverId: "srv_test",
      id,
      provider,
      model,
      cwd,
      workspaceId,
      title: titles[i % titles.length]!,
      status,
      lifecycle: status,
      createdAt: timestamps[0]!,
      updatedAt,
      lastActivityAt: updatedAt,
      lastUserMessageAt,
      archivedAt,
      requiresAttention,
      attentionReason: requiresAttention ? "finished" : null,
      attentionTimestamp: requiresAttention ? updatedAt : null,
      labels: i % 9 === 0 ? { "paseo.parent-agent-id": "parent-0" } : {},
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: true,
      },
      availableModes: [],
      controls: [],
      features: [],
      pendingPermissions: [],
    } as unknown as AgentSnapshotPayload);
  }

  const dir = new AgentDirectory({
    storage,
    manager: { listAgents: () => [] },
    workspaces: {
      get: async (id) => workspacesById.get(id) ?? null,
    },
    resolveProjectPlacement: async (workspaceId) =>
      placementsByWorkspaceId.get(workspaceId) ?? null,
    projectLive: () => {
      throw new Error("No live agents");
    },
    projectStored: (record, registered) =>
      buildStoredAgentPayload(record, registered, (_provider, own) => own ?? {}),
    isProviderVisible: () => true,
    isStoredProviderAvailable: () => true,
  });

  return { dir, agents, placementsByWorkspaceId, workspacesById };
}

test("queryAgents matches baseline across default sort, attention sort, text queries, cwd filters, ties, and cursor pagination", async () => {
  const { dir, agents, placementsByWorkspaceId, workspacesById } = buildEquivalenceFixture();
  const loadCandidates = async () => agents;

  const scenarios: QueryAgentsInput[] = [
    // Default sort with bounded top-K, limit=0, limit>=count, and no limit
    { limit: 7 },
    { limit: 0 },
    { limit: 150 },
    {},
    // Default sort with CWD filter (~/...) and ties
    { cwd: "~/dev/paseo", limit: 5 },
    { cwd: "~/dev/paseo", statuses: ["running", "idle"], limit: 6 },
    // Attention sort with bounded top-K, limit=0, limit>=count, and filters
    { order: "attention", limit: 7 },
    { order: "attention", limit: 0 },
    { order: "attention", limit: 200 },
    { order: "attention", cwd: "~/dev/paseo", excludeSubagents: true, limit: 5 },
    {
      order: "attention",
      requireProjectPlacement: true,
      projectKeys: ["prj_0", "prj_1"],
      limit: 6,
    },
    {
      order: "attention",
      activePlacementsByWorkspaceId: placementsByWorkspaceId,
      limit: 5,
    },
    // Text queries: single-token, multi-token, provider/model, workspace fallback, with CWD & project filters
    { query: "relay", limit: 7 },
    { query: "relay", limit: 0 },
    { query: "relay", limit: 200 },
    { query: "relay", cwd: "~/dev/paseo", limit: 5 },
    { query: "codex/gpt-5.4 relay", limit: 6 },
    { query: "feat/relay-sync", limit: 5 },
    { query: "relay", requireProjectPlacement: true, projectKeys: ["prj_0"], limit: 4 },
    {
      query: "relay",
      activePlacementsByWorkspaceId: placementsByWorkspaceId,
      limit: 5,
    },
  ];

  for (const scenario of scenarios) {
    let cursor: string | undefined = scenario.cursor;
    for (let page = 0; page < 30; page++) {
      const pageInput: QueryAgentsInput = cursor ? { ...scenario, cursor } : scenario;
      const actual = await dir.queryAgents(pageInput, loadCandidates);
      const expected = await baselineQueryAgents(
        agents,
        pageInput,
        placementsByWorkspaceId,
        workspacesById,
      );
      expect(actual).toEqual(expected);
      if (!actual.hasMore || !actual.nextCursor) break;
      cursor = actual.nextCursor;
    }
  }
});
