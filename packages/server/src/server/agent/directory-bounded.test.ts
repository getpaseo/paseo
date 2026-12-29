import path from "node:path";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { compareMatchClasses, type MatchClass } from "@getpaseo/protocol/search/text-match";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { prepareAgentHistoryQuery } from "../agent-history-search.js";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import type { AgentSnapshotPayload, ProjectPlacementPayload } from "../messages.js";
import { CursorError } from "../pagination/cursor.js";
import { compareUtf8Binary, type SortSpec } from "../pagination/sortable-pager.js";
import { isStoredAgentProviderAvailable } from "../persistence-hooks.js";
import { SqliteWorkspaceRegistry, workspaceRegistrySchema } from "../sqlite-workspace-registry.js";
import { interceptDatabase, type RecordedQuery } from "../test-utils/database.js";
import {
  createPersistedWorkspaceRecord,
  type PersistedWorkspaceRecord,
} from "../workspace-registry.js";
import { compareAgentListItems, resolveAgentListActivityTime } from "./agent-projections.js";
import { AgentStorage, agentStorageSchema, type StoredAgentRecord } from "./agent-storage.js";
import {
  AgentDirectory,
  agentQueryMatchClass,
  createFetchAgentsPager,
  matchesAgentSnapshotFilters,
  type FetchAgentsSortKey,
  type QueryAgentHistoryInput,
  type QueryAgentsInput,
} from "./directory.js";
import { projectTestStoredAgent } from "./test-utils/agent-projector.js";
import { createManagedAgent } from "./test-utils/managed-agent.js";

const BASE_MS = Date.parse("2026-03-01T00:00:00.000Z");

function atSec(seconds: number): string {
  return new Date(BASE_MS + seconds * 1000).toISOString();
}

function selectColumnList(sql: string): string {
  const upper = sql.toUpperCase();
  const selectIndex = upper.indexOf("SELECT ");
  const fromIndex = upper.indexOf(" FROM ");
  if (selectIndex === -1 || fromIndex === -1 || fromIndex <= selectIndex) return sql;
  return sql.slice(selectIndex + "SELECT ".length, fromIndex);
}

function selectsRawRecordJsonColumn(sql: string): boolean {
  const stripped = selectColumnList(sql)
    .replace(/json_extract\s*\([^)]*\)/gi, "")
    .replace(/json_type\s*\([^)]*\)/gi, "");
  return /\brecord_json\b/i.test(stripped);
}

function assertBoundedAgentsQueries(
  queries: readonly RecordedQuery[],
  maxHydratedRecords: number,
  label: string,
): void {
  let hydratedCount = 0;
  for (const query of queries) {
    if (!/\bFROM\s+agents\b/i.test(query.sql)) continue;

    if (selectsRawRecordJsonColumn(query.sql)) {
      if (/\bWHERE\s+id\s*=\s*\?/i.test(query.sql)) {
        hydratedCount += 1;
      } else if (
        /\bWHERE\s+id\s+IN\s*\(\s*SELECT\s+value\s+FROM\s+json_each\(\?\)\s*\)/i.test(query.sql)
      ) {
        const ids = JSON.parse(String(query.params[0])) as string[];
        expect(ids.length, `${label}: getMany chunk exceeds 500`).toBeLessThanOrEqual(500);
        hydratedCount += ids.length;
      } else {
        throw new Error(`${label}: Unbounded raw record_json query on agents: ${query.sql}`);
      }
      continue;
    }

    const isGroupCount = /\bGROUP\s+BY\s+workspace_id\b/i.test(query.sql);
    if (!isGroupCount) {
      expect(query.sql, `${label}: Missing LIMIT on agents query: ${query.sql}`).toMatch(
        /\bLIMIT\s+\?/i,
      );
      const limitParam = query.params.at(-1);
      expect(typeof limitParam, `${label}: LIMIT param must be number`).toBe("number");
      expect(limitParam as number, `${label}: LIMIT >= 1`).toBeGreaterThanOrEqual(1);
      expect(limitParam as number, `${label}: LIMIT <= 500`).toBeLessThanOrEqual(500);
    }
  }
  expect(
    hydratedCount,
    `${label}: hydrated ${hydratedCount} > budget ${maxHydratedRecords}`,
  ).toBeLessThanOrEqual(maxHydratedRecords);
}

interface OracleFixture {
  home: string;
  db: DaemonDatabase;
  queries: RecordedQuery[];
  storage: AgentStorage;
  workspaces: SqliteWorkspaceRegistry;
  directory: AgentDirectory;
  allWorkspaces: Map<string, PersistedWorkspaceRecord>;
  validProjects: Map<string, { projectId: string; name: string }>;
  storedRecords: Map<string, StoredAgentRecord>;
  liveSnapshots: Map<string, AgentSnapshotPayload>;
  busyMeta: Map<string, { backgroundWork?: { count: number }; waitingOn?: number }>;
  registeredProviders: readonly string[];
  isProviderVisible: (provider: string) => boolean;
  placementOf: (workspaceId: string | undefined) => ProjectPlacementPayload | null;
  oracleQuery: (input: QueryAgentsInput & { historySearch?: string }) => {
    ids: string[];
    totalCount: number;
  };
  cleanup: () => Promise<void>;
}

function pickSeedLastActivityAt(i: number, tick: number): string | undefined {
  if (i % 7 === 0) return atSec(2000 + tick * 10 + 50);
  if (i % 11 === 0) return atSec(2000 + tick * 10 - 50);
  return undefined;
}

function pickSeedAttentionReason(
  i: number,
  requiresAttention: boolean,
): "permission" | "error" | "finished" | null {
  if (requiresAttention) {
    if (i % 30 === 0) return "permission";
    if (i % 20 === 0) return "error";
    return "finished";
  }
  return i % 19 === 0 ? "error" : null;
}

function pickSeedProvider(i: number): string {
  if (i % 31 === 0) return "uninstalled";
  if (i % 37 === 0) return "hidden-provider";
  return i % 2 === 0 ? "codex" : "claude";
}

function pickSeedThinkingConfig(i: number): string | null {
  if (i % 5 === 0) return "high";
  if (i % 5 === 1) return "  low  ";
  return null;
}

const WS_POOL = [
  "ws-active-a",
  "ws-active-b",
  "ws-arch-1",
  "ws-arch-2",
  "ws-bg",
  "ws-projectless",
  "ws-orphan-proj",
  "ws-deleted",
] as const;

const STATUS_POOL: readonly StoredAgentRecord["lastStatus"][] = [
  "idle",
  "closed",
  "error",
  "running",
  "initializing",
];

const TITLE_POOL = [
  "Relay worker",
  "relay worker",
  "Alpha task",
  "ALPHA task",
  "École notes",
  "école notes",
  "Éclair fix",
  "unrelayed helper",
  "rxexlxaxy scatter",
  "🚀 Launch check",
  "\uFF01 Fullwidth alert",
  "Stripe billing invoice",
  null,
  "",
] as const;

const repoPath = (suffix: string) => path.resolve("/repo", suffix);

const CWDS_BY_WS: Record<string, readonly string[]> = {
  "ws-active-a": [repoPath("alpha/a"), repoPath("alpha/a/sub"), repoPath("alpha/a-other")],
  "ws-active-b": [repoPath("beta/b"), repoPath("beta/b/pkg")],
  "ws-arch-1": [repoPath("alpha/arch1"), repoPath("alpha/arch1/nested")],
  "ws-arch-2": [repoPath("beta/arch2")],
  "ws-bg": [repoPath("alpha/bg")],
  "ws-projectless": [repoPath("loose")],
  "ws-orphan-proj": [repoPath("orphan")],
  "ws-deleted": [repoPath("deleted")],
};

function buildSeedRecord(i: number, totalAgents: number): StoredAgentRecord {
  const scrambled = (i * 769 + 13) % totalAgents;
  const casePrefix = i % 5 === 0 ? "Ag" : "ag";
  const id = `${casePrefix}-${String(scrambled).padStart(4, "0")}`;
  const wsId = WS_POOL[i % WS_POOL.length]!;
  const archived = i >= 100;
  const tick = Math.floor(i / 9);
  const createdAt = atSec(1000 + (i % 41));
  const updatedAt = atSec(2000 + tick * 10);
  const lastActivityAt = pickSeedLastActivityAt(i, tick);
  const archivedAt = archived ? atSec(3000 + Math.floor(i / 11) * 10) : null;
  const lastUserMessageAt = i % 13 === 0 ? atSec(4000 + tick * 5) : null;
  const requiresAttention = i % 10 === 0;
  const attentionReason = pickSeedAttentionReason(i, requiresAttention);
  const attentionTimestamp = requiresAttention || i % 17 === 0 ? atSec(5000 + i * 3) : null;
  const provider = pickSeedProvider(i);
  const cwdChoices = CWDS_BY_WS[wsId]!;
  const cwd = cwdChoices[i % cwdChoices.length]!;

  const labels: Record<string, string> = {};
  if (i % 6 === 0) labels.team = "core";
  if (i % 10 === 0) labels.env = "prod";
  if (i % 12 === 0) labels[PARENT_AGENT_ID_LABEL] = "ag-0000";
  if (i % 43 === 0) labels[PARENT_AGENT_ID_LABEL] = "\t\u00a0 ";

  const runtimeInfo =
    i % 9 === 0
      ? {
          provider,
          sessionId: `sess-${i}`,
          model: i % 2 === 0 ? "gpt-5.4-rt" : null,
          thinkingOptionId: i % 18 === 0 ? "medium" : null,
        }
      : undefined;

  return {
    id,
    provider,
    cwd,
    workspaceId: wsId,
    title: TITLE_POOL[i % TITLE_POOL.length]!,
    createdAt,
    updatedAt,
    ...(lastActivityAt ? { lastActivityAt } : {}),
    lastUserMessageAt,
    archivedAt,
    lastStatus: STATUS_POOL[i % STATUS_POOL.length]!,
    requiresAttention,
    attentionReason,
    attentionTimestamp,
    internal: i % 53 === 0,
    background: i % 23 === 0,
    labels,
    metadata: {},
    config: {
      model: i % 2 === 0 ? "gpt-5.4" : "claude-sonnet-4-6",
      thinkingOptionId: pickSeedThinkingConfig(i),
    },
    ...(runtimeInfo ? { runtimeInfo } : {}),
  };
}

interface OracleEntry {
  agent: AgentSnapshotPayload;
  project: ProjectPlacementPayload | null;
  matchClass: MatchClass | null;
  recencyMs: number;
}

function oracleMatchesProjectKeys(
  project: ProjectPlacementPayload | null,
  projectKeys: ReadonlySet<string>,
): boolean {
  if (projectKeys.size === 0) return true;
  return Boolean(project && projectKeys.has(project.projectKey));
}

function oracleMatchesActiveMembership(params: {
  agent: AgentSnapshotPayload;
  project: ProjectPlacementPayload | null;
  activePlacements: ReadonlyMap<string, ProjectPlacementPayload | null>;
  input: QueryAgentsInput;
  projectKeys: ReadonlySet<string>;
}): boolean {
  const { agent, project, activePlacements, input, projectKeys } = params;
  if (input.archivedOnly || agent.archivedAt) return false;
  if (!agent.workspaceId || !activePlacements.has(agent.workspaceId)) return false;
  if (input.includeProjectless === false && !project) return false;
  return oracleMatchesProjectKeys(project, projectKeys);
}

function oracleMatchesGlobalPlacement(params: {
  ws: PersistedWorkspaceRecord | null;
  project: ProjectPlacementPayload | null;
  validProjects: ReadonlyMap<string, { projectId: string; name: string }>;
  input: QueryAgentsInput;
  projectKeys: ReadonlySet<string>;
}): boolean {
  const { ws, project, validProjects, input, projectKeys } = params;
  const includeProjectless = input.includeProjectless !== false;
  const needsPlacement =
    input.requireProjectPlacement === true || !includeProjectless || projectKeys.size > 0;
  if (!needsPlacement) return true;
  if (!ws) return false;
  if (ws.projectId !== null && !validProjects.has(ws.projectId)) return false;
  if (!includeProjectless && ws.projectId === null) return false;
  return oracleMatchesProjectKeys(project, projectKeys);
}

function oracleMatchesMembership(params: {
  agent: AgentSnapshotPayload;
  ws: PersistedWorkspaceRecord | null;
  project: ProjectPlacementPayload | null;
  validProjects: ReadonlyMap<string, { projectId: string; name: string }>;
  input: QueryAgentsInput;
  projectKeys: ReadonlySet<string>;
}): boolean {
  const { agent, ws, project, validProjects, input, projectKeys } = params;
  const visibility = input.includeBackground ?? false;
  if (agent.background && visibility !== true) return false;
  if (ws?.background && visibility === false) return false;

  const activePlacements = input.activePlacementsByWorkspaceId ?? null;
  if (activePlacements) {
    return oracleMatchesActiveMembership({ agent, project, activePlacements, input, projectKeys });
  }

  if (input.archivedOnly && !agent.archivedAt) return false;
  if (!input.archivedOnly && !input.includeArchived && agent.archivedAt) return false;
  return oracleMatchesGlobalPlacement({ ws, project, validProjects, input, projectKeys });
}

function oracleMatchEntry(params: {
  agent: AgentSnapshotPayload;
  ws: PersistedWorkspaceRecord | null;
  project: ProjectPlacementPayload | null;
  validProjects: ReadonlyMap<string, { projectId: string; name: string }>;
  input: QueryAgentsInput;
  projectKeys: ReadonlySet<string>;
  queryText: string;
  matchesHistory: ReturnType<typeof prepareAgentHistoryQuery> | null;
}): OracleEntry | null {
  const { agent, ws, project, validProjects, input, projectKeys, queryText, matchesHistory } =
    params;
  if (!oracleMatchesMembership({ agent, ws, project, validProjects, input, projectKeys })) {
    return null;
  }
  if (input.labels && !Object.entries(input.labels).every(([k, v]) => agent.labels[k] === v)) {
    return null;
  }
  if (!matchesAgentSnapshotFilters(agent, input)) return null;

  const fallbackWs = project ? null : ws;
  const matchClass =
    queryText.length > 0 ? agentQueryMatchClass(queryText, agent, project, fallbackWs) : null;
  if (queryText.length > 0 && !matchClass) return null;
  if (
    matchesHistory &&
    !matchesHistory({ agent: { title: agent.title }, project, workspace: fallbackWs })
  ) {
    return null;
  }

  return {
    agent,
    project,
    matchClass,
    recencyMs: resolveAgentListActivityTime(agent),
  };
}

function sortOracleEntries(
  filtered: OracleEntry[],
  input: QueryAgentsInput,
  queryText: string,
  pager: ReturnType<typeof createFetchAgentsPager>,
): void {
  const explicitSort = input.sort?.length ? pager.normalizeSort(input.sort) : null;
  if (!explicitSort && queryText.length > 0) {
    filtered.sort((left, right) => {
      const classDelta = compareMatchClasses(left.matchClass!, right.matchClass!);
      if (classDelta !== 0) return classDelta;
      if (right.recencyMs !== left.recencyMs) return right.recencyMs - left.recencyMs;
      return compareUtf8Binary(left.agent.id, right.agent.id);
    });
    return;
  }
  if (!explicitSort && input.order === "attention") {
    filtered.sort((left, right) => compareAgentListItems(left.agent, right.agent));
    return;
  }
  const sortSpecs = explicitSort ?? pager.normalizeSort(undefined);
  filtered.sort((left, right) => pager.compare(left.agent, right.agent, sortSpecs));
}

async function createOracleFixture(options?: { totalAgents?: number }): Promise<OracleFixture> {
  const totalAgents = options?.totalAgents ?? 1120;
  const home = await createTempDir("agent-dir-oracle-");
  const logger = createTestLogger();
  const db = openDaemonDatabase({
    path: ":memory:",
    modules: [workspaceRegistrySchema, agentStorageSchema],
    logger,
  });
  const queries: RecordedQuery[] = [];
  const observedDb = interceptDatabase(db, { onQuery: (q) => queries.push(q) });
  const workspaces = new SqliteWorkspaceRegistry({ database: observedDb, paseoHome: home, logger });
  const storage = new AgentStorage(path.join(home, "agents"), logger, { database: observedDb });
  await Promise.all([workspaces.initialize(), storage.initialize()]);

  // Trap any accidental call to legacy unbounded read methods.
  const forbidUnbounded = (name: string) => () => {
    throw new Error(`Forbidden unbounded method called in production path: ${name}`);
  };
  storage.listAll = forbidUnbounded("AgentStorage.listAll");
  storage.listOrdered = forbidUnbounded("AgentStorage.listOrdered");
  const origListActive = storage.listActive.bind(storage);
  storage.listActive = (opts?: { includeArchived?: boolean }) => {
    if (opts?.includeArchived) {
      throw new Error(
        "Forbidden unbounded call: AgentStorage.listActive({ includeArchived: true })",
      );
    }
    return origListActive();
  };

  const validProjects = new Map<string, { projectId: string; name: string }>([
    ["proj-alpha", { projectId: "proj-alpha", name: "Alpha Core" }],
    ["proj-beta", { projectId: "proj-beta", name: "Beta Ledger" }],
  ]);

  const wsRecords: PersistedWorkspaceRecord[] = [
    createPersistedWorkspaceRecord({
      workspaceId: "ws-active-a",
      projectId: "proj-alpha",
      cwd: repoPath("alpha/a"),
      kind: "worktree",
      displayName: "alpha-main",
      branch: "feat/relay-sync",
      createdAt: atSec(1),
      updatedAt: atSec(1),
      archivedAt: null,
    }),
    createPersistedWorkspaceRecord({
      workspaceId: "ws-active-b",
      projectId: "proj-beta",
      cwd: repoPath("beta/b"),
      kind: "worktree",
      displayName: "beta-work",
      branch: "fix/billing",
      createdAt: atSec(2),
      updatedAt: atSec(2),
      archivedAt: null,
    }),
    createPersistedWorkspaceRecord({
      workspaceId: "ws-arch-1",
      projectId: "proj-alpha",
      cwd: repoPath("alpha/arch1"),
      kind: "worktree",
      displayName: "alpha-archived",
      branch: "chore/old-relay",
      createdAt: atSec(3),
      updatedAt: atSec(3),
      archivedAt: atSec(100),
    }),
    createPersistedWorkspaceRecord({
      workspaceId: "ws-arch-2",
      projectId: "proj-beta",
      cwd: repoPath("beta/arch2"),
      kind: "directory",
      displayName: "beta-archived",
      branch: "main",
      createdAt: atSec(4),
      updatedAt: atSec(4),
      archivedAt: atSec(101),
    }),
    createPersistedWorkspaceRecord({
      workspaceId: "ws-bg",
      projectId: "proj-alpha",
      cwd: repoPath("alpha/bg"),
      kind: "directory",
      displayName: "bg-workspace",
      background: true,
      createdAt: atSec(5),
      updatedAt: atSec(5),
      archivedAt: null,
    }),
    createPersistedWorkspaceRecord({
      workspaceId: "ws-projectless",
      projectId: null,
      cwd: repoPath("loose"),
      kind: "directory",
      displayName: "Loose Scratchpad",
      title: "Projectless Haven",
      createdAt: atSec(6),
      updatedAt: atSec(6),
      archivedAt: null,
    }),
    createPersistedWorkspaceRecord({
      workspaceId: "ws-orphan-proj",
      projectId: "proj-deleted",
      cwd: repoPath("orphan"),
      kind: "directory",
      displayName: "orphan-workspace",
      createdAt: atSec(7),
      updatedAt: atSec(7),
      archivedAt: null,
    }),
  ];
  const allWorkspaces = new Map<string, PersistedWorkspaceRecord>();
  for (const ws of wsRecords) {
    await workspaces.upsert(ws);
    allWorkspaces.set(ws.workspaceId, ws);
  }

  const registeredProviders = ["codex", "claude"] as const;
  const isProviderVisible = (provider: string) => provider !== "hidden-provider";

  const storedRecords = new Map<string, StoredAgentRecord>();
  for (let i = 0; i < totalAgents; i++) {
    const record = buildSeedRecord(i, totalAgents);
    await storage.upsert(record);
    storedRecords.set(record.id, record);
  }
  await storage.flush();

  // Select live agents whose runtime state diverges from SQLite snapshots (testing overlay precedence).
  const allIds = Array.from(storedRecords.keys());
  const liveCandidates = [
    // 1. Active agent that moved from SQLite status -> running with newer updatedAt & pending permission
    {
      base: storedRecords.get(allIds[1]!)!,
      patch: {
        status: "running" as const,
        updatedAt: atSec(9000),
        title: "Relay live lead",
        requiresAttention: true,
        attentionReason: "permission" as const,
        attentionTimestamp: atSec(9001),
        pendingPermissions: [
          {
            id: "perm-1",
            agentId: allIds[1]!,
            provider: "codex",
            name: "shell",
            kind: "tool" as const,
            createdAt: atSec(9001),
          },
        ],
      },
    },
    // 2. Active agent whose SQLite status was changed to closed in memory (must NOT match old SQLite status)
    {
      base: storedRecords.get(allIds[2]!)!,
      patch: {
        status: "closed" as const,
        updatedAt: atSec(9010),
        title: "École live update",
        requiresAttention: false,
        attentionReason: null,
        attentionTimestamp: null,
      },
    },
    // 3. Resumed-from-archive live agent (archivedAt non-null in storage, fresh live title/timestamp)
    {
      base: storedRecords.get(allIds[120]!)!,
      patch: {
        status: "idle" as const,
        updatedAt: atSec(9020),
        title: "Relay resumed archive",
      },
    },
    // 4. Live agent tying exact updatedAt with stored rows (tests tie-break merge across batch boundary)
    {
      base: storedRecords.get(allIds[15]!)!,
      patch: {
        status: "idle" as const,
        updatedAt: atSec(2000 + 20 * 10),
        title: "Alpha task",
      },
    },
  ];

  const liveSnapshots = new Map<string, AgentSnapshotPayload>();
  const managedLiveAgents = liveCandidates.map(({ base, patch }) => {
    const projectedBase = projectTestStoredAgent(base, { validProviders: registeredProviders });
    const snapshot: AgentSnapshotPayload = {
      ...projectedBase,
      ...patch,
    };
    liveSnapshots.set(snapshot.id, snapshot);
    return Object.assign(
      createManagedAgent({ id: base.id, cwd: base.cwd, provider: base.provider }),
      {
        workspaceId: base.workspaceId,
        labels: snapshot.labels,
        internal: snapshot.internal,
        background: snapshot.background,
      },
    );
  });

  // Pick 2 unarchived non-live stored agents as "busy" (backgroundWork / waitingOn) for status_priority overlay!
  const busyMeta = new Map<string, { backgroundWork?: { count: number }; waitingOn?: number }>();
  const busyCandidates = Array.from(storedRecords.values())
    .filter(
      (r) =>
        !r.archivedAt &&
        !r.internal &&
        !r.background &&
        !liveSnapshots.has(r.id) &&
        r.lastStatus === "idle" &&
        !r.requiresAttention &&
        registeredProviders.includes(r.provider as (typeof registeredProviders)[number]) &&
        (r.workspaceId === "ws-active-a" || r.workspaceId === "ws-active-b"),
    )
    .slice(0, 2);
  if (busyCandidates[0]) {
    busyMeta.set(busyCandidates[0].id, { backgroundWork: { count: 2 }, waitingOn: 2 });
  }
  if (busyCandidates[1]) busyMeta.set(busyCandidates[1].id, { waitingOn: 1 });

  const placementOf = (workspaceId: string | undefined): ProjectPlacementPayload | null => {
    if (!workspaceId) return null;
    const ws = allWorkspaces.get(workspaceId);
    if (!ws || !ws.projectId) return null;
    const proj = validProjects.get(ws.projectId);
    if (!proj) return null;
    return {
      projectKey: proj.projectId,
      projectName: proj.name,
      workspaceName: ws.displayName,
      checkout: {
        isGit: ws.kind === "worktree",
        currentBranch: ws.branch ?? null,
        repoRoot: ws.cwd,
        worktreeRoot: ws.cwd,
        isPaseoWorktree: ws.kind === "worktree",
        remoteUrl: null,
      },
    };
  };

  const directory = new AgentDirectory({
    manager: {
      listAgents: () => managedLiveAgents,
      listBusyAgentIds: () => Array.from(busyMeta.keys()),
    },
    storage,
    workspaces,
    listWorkspaceProjectKeys: async (workspaceIds) => {
      const meta = await workspaces.listMetadataByIds(workspaceIds);
      const out = new Map<string, string | null>();
      for (const ws of meta.values()) {
        if (ws.projectId === null) {
          out.set(ws.workspaceId, null);
        } else if (validProjects.has(ws.projectId)) {
          out.set(ws.workspaceId, ws.projectId);
        }
      }
      return out;
    },
    resolveProjectPlacement: async (workspaceId) => placementOf(workspaceId),
    projectLive: async (agent) => liveSnapshots.get(agent.id)!,
    projectStored: (record, providers) => {
      const busy = busyMeta.get(record.id);
      return projectTestStoredAgent(record, {
        validProviders: providers,
        ...(busy?.backgroundWork ? { backgroundWork: busy.backgroundWork } : {}),
        ...(busy?.waitingOn !== undefined ? { waitingOn: busy.waitingOn } : {}),
      });
    },
    isProviderVisible,
    registeredProviders: () => registeredProviders,
  });

  // Independent in-memory reference oracle over the full dataset.
  const pager = createFetchAgentsPager();
  function buildOracleEffectiveSnapshots(includeUnavailable: boolean): AgentSnapshotPayload[] {
    const snapshots: AgentSnapshotPayload[] = [];
    for (const [id, record] of storedRecords) {
      if (liveSnapshots.has(id)) {
        const live = liveSnapshots.get(id)!;
        if (!live.internal && isProviderVisible(live.provider)) snapshots.push(live);
        continue;
      }
      if (record.internal || !record.workspaceId || !isProviderVisible(record.provider)) continue;
      if (!includeUnavailable && !isStoredAgentProviderAvailable(record, registeredProviders)) {
        continue;
      }
      const busy = busyMeta.get(record.id);
      snapshots.push(
        projectTestStoredAgent(record, {
          validProviders: registeredProviders,
          ...(busy?.backgroundWork ? { backgroundWork: busy.backgroundWork } : {}),
          ...(busy?.waitingOn !== undefined ? { waitingOn: busy.waitingOn } : {}),
        }),
      );
    }
    return snapshots;
  }

  function oracleQuery(input: QueryAgentsInput & { historySearch?: string }) {
    const activePlacements = input.activePlacementsByWorkspaceId ?? null;
    const workspaceIdFilter = input.workspaceId?.trim() || undefined;
    const projectKeys = new Set(
      (input.projectKeys ?? []).map((k) => k.trim()).filter((k) => k.length > 0),
    );
    const queryText = input.query?.trim() ?? "";
    const historySearch = input.historySearch?.trim() ?? "";
    const matchesHistory = historySearch
      ? prepareAgentHistoryQuery(historySearch, { oneWorkspace: Boolean(workspaceIdFilter) })
      : null;

    const filtered: OracleEntry[] = [];
    for (const agent of buildOracleEffectiveSnapshots(input.includeUnavailablePersisted === true)) {
      if (workspaceIdFilter && agent.workspaceId !== workspaceIdFilter) continue;
      const ws = agent.workspaceId ? (allWorkspaces.get(agent.workspaceId) ?? null) : null;
      const project = activePlacements
        ? (activePlacements.get(agent.workspaceId!) ?? null)
        : placementOf(agent.workspaceId);
      const entry = oracleMatchEntry({
        agent,
        ws,
        project,
        validProjects,
        input,
        projectKeys,
        queryText,
        matchesHistory,
      });
      if (entry) filtered.push(entry);
    }

    sortOracleEntries(filtered, input, queryText, pager);
    return {
      ids: filtered.map((item) => item.agent.id),
      totalCount: filtered.length,
    };
  }

  return {
    home,
    db,
    queries,
    storage,
    workspaces,
    directory,
    allWorkspaces,
    validProjects,
    storedRecords,
    liveSnapshots,
    busyMeta,
    registeredProviders,
    isProviderVisible,
    placementOf,
    oracleQuery,
    cleanup: async () => {
      db.close();
      await removeTempDir(home);
    },
  };
}

describe("AgentDirectory bounded SQLite query parity & invariants (1,120-agent fixture)", () => {
  let fixture: OracleFixture;

  beforeEach(async () => {
    fixture = await createOracleFixture({ totalAgents: 1120 });
  });

  afterEach(async () => {
    await fixture.cleanup();
  });

  async function verifyFullPaginationParity(
    label: string,
    input: QueryAgentsInput,
    pageSize: number,
  ) {
    const expected = fixture.oracleQuery(input);
    const collected: string[] = [];
    let cursor: string | undefined;
    let pageNum = 0;

    for (;;) {
      pageNum += 1;
      fixture.queries.length = 0;
      const page = await fixture.directory.queryAgents({
        ...input,
        limit: pageSize,
        ...(cursor ? { cursor } : {}),
      });

      assertBoundedAgentsQueries(fixture.queries, pageSize, `${label} page ${pageNum}`);
      expect(page.totalCount, `${label} page ${pageNum} totalCount`).toBe(expected.totalCount);
      expect(page.entries.length, `${label} page ${pageNum} size`).toBeLessThanOrEqual(pageSize);

      for (const entry of page.entries) {
        collected.push(entry.agent.id);
      }

      if (!page.hasMore) {
        expect(page.nextCursor, `${label} page ${pageNum} terminal cursor`).toBeNull();
        break;
      }
      expect(page.nextCursor, `${label} page ${pageNum} nextCursor`).toBeTypeOf("string");
      cursor = page.nextCursor!;
      expect(pageNum, `${label}: pagination loop runaway`).toBeLessThan(200);
    }

    expect(collected, `${label}: exact ordered ID parity`).toEqual(expected.ids);
    expect(new Set(collected).size, `${label}: zero duplicates`).toBe(collected.length);
  }

  test("matches oracle across all 5 single sort keys (asc/desc) and multi-key sorts with pagination", async () => {
    const sortCases: SortSpec<FetchAgentsSortKey>[][] = [
      [{ key: "updated_at", direction: "desc" }],
      [{ key: "updated_at", direction: "asc" }],
      [{ key: "created_at", direction: "desc" }],
      [{ key: "created_at", direction: "asc" }],
      [{ key: "archived_at", direction: "desc" }],
      [{ key: "archived_at", direction: "asc" }],
      [{ key: "title", direction: "asc" }],
      [{ key: "title", direction: "desc" }],
      [{ key: "status_priority", direction: "asc" }],
      [{ key: "status_priority", direction: "desc" }],
      [
        { key: "status_priority", direction: "asc" },
        { key: "updated_at", direction: "desc" },
      ],
      [
        { key: "title", direction: "asc" },
        { key: "created_at", direction: "desc" },
        { key: "archived_at", direction: "asc" },
      ],
    ];

    for (const sort of sortCases) {
      await verifyFullPaginationParity(
        `sort=${JSON.stringify(sort)}`,
        {
          includeArchived: true,
          requireProjectPlacement: true,
          includeProjectless: true,
          sort,
        },
        73, // prime page size that straddles equal-value ties and batches
      );
    }
  }, 60_000);

  test("matches oracle across attention order, ranked query, sorted query, and all filter permutations", async () => {
    const activePlacements = new Map<string, ProjectPlacementPayload | null>([
      ["ws-active-a", fixture.placementOf("ws-active-a")],
      ["ws-active-b", fixture.placementOf("ws-active-b")],
      ["ws-projectless", null],
      ["ws-bg", fixture.placementOf("ws-bg")],
    ]);

    const cases: Array<{ label: string; input: QueryAgentsInput; pageSize: number }> = [
      {
        label: "attention all archived",
        input: { includeArchived: true, order: "attention", requireProjectPlacement: true },
        pageSize: 80,
      },
      {
        label: "attention requiresAttention=true",
        input: {
          includeArchived: true,
          order: "attention",
          requiresAttention: true,
          requireProjectPlacement: true,
        },
        pageSize: 25,
      },
      {
        label: "attention requiresAttention=false (MCP no requireProjectPlacement)",
        input: { includeArchived: true, order: "attention", requiresAttention: false },
        pageSize: 90,
      },
      {
        label: "ranked query='relay' archived",
        input: { includeArchived: true, query: "relay", requireProjectPlacement: true },
        pageSize: 19,
      },
      {
        label: "ranked query='codex/gpt-5.4' archived",
        input: { includeArchived: true, query: "codex/gpt-5.4", requireProjectPlacement: true },
        pageSize: 67,
      },
      {
        label: "ranked query='Projectless Haven'",
        input: { includeArchived: true, query: "Projectless Haven", requireProjectPlacement: true },
        pageSize: 20,
      },
      {
        label: "explicit sort + query='relay'",
        input: {
          includeArchived: true,
          query: "relay",
          sort: [{ key: "title", direction: "asc" }],
          requireProjectPlacement: true,
        },
        pageSize: 23,
      },
      {
        label: "archivedOnly + excludeSubagents + includeBackground=workspaces",
        input: {
          archivedOnly: true,
          excludeSubagents: true,
          includeBackground: "workspaces",
          requireProjectPlacement: true,
        },
        pageSize: 61,
      },
      {
        label: "includeBackground=true + includeProjectless=false",
        input: {
          includeArchived: true,
          includeBackground: true,
          includeProjectless: false,
          requireProjectPlacement: true,
        },
        pageSize: 79,
      },
      {
        label: "projectKeys=['proj-alpha'] + thinkingOptionId='high'",
        input: {
          includeArchived: true,
          projectKeys: ["proj-alpha"],
          thinkingOptionId: "high",
          requireProjectPlacement: true,
        },
        pageSize: 17,
      },
      {
        label: "thinkingOptionId=null + labels={team:'core'}",
        input: {
          includeArchived: true,
          thinkingOptionId: null,
          labels: { team: "core" },
          requireProjectPlacement: true,
        },
        pageSize: 29,
      },
      {
        label: "cwd='/repo/alpha/a' excludes sibling '/repo/alpha/a-other'",
        input: {
          includeArchived: true,
          cwd: repoPath("alpha/a"),
          requireProjectPlacement: true,
        },
        pageSize: 15,
      },
      {
        label: "statuses=['running','error'] with live overlay divergence",
        input: {
          includeArchived: true,
          statuses: ["running", "error"],
          requireProjectPlacement: true,
        },
        pageSize: 31,
      },
      {
        label: "scope=active (activePlacementsByWorkspaceId) even with includeArchived=true",
        input: {
          includeArchived: true,
          activePlacementsByWorkspaceId: activePlacements,
          requireProjectPlacement: true,
          includeProjectless: true,
        },
        pageSize: 11,
      },
      {
        label: "scope=active + archivedOnly yields empty",
        input: {
          archivedOnly: true,
          activePlacementsByWorkspaceId: activePlacements,
          requireProjectPlacement: true,
        },
        pageSize: 10,
      },
      {
        label: "workspaceId='ws-bg' with includeBackground=false yields empty",
        input: {
          includeArchived: true,
          workspaceId: "ws-bg",
          includeBackground: false,
          requireProjectPlacement: true,
        },
        pageSize: 10,
      },
      {
        label: "workspaceId='ws-bg' with includeBackground='workspaces'",
        input: {
          includeArchived: true,
          workspaceId: "ws-bg",
          includeBackground: "workspaces",
          requireProjectPlacement: true,
        },
        pageSize: 17,
      },
      {
        label: "includeUnavailablePersisted=true with hidden-provider filtered out",
        input: {
          includeArchived: true,
          includeUnavailablePersisted: true,
          requireProjectPlacement: true,
        },
        pageSize: 97,
      },
    ];

    for (const c of cases) {
      await verifyFullPaginationParity(c.label, c.input, c.pageSize);
    }
  }, 60_000);

  test("queryAgentHistory matches oracle across sorts and typo-tolerant search without totalCount", async () => {
    const cases: Array<{ label: string; input: QueryAgentHistoryInput; pageSize: number }> = [
      {
        label: "history title asc + typo search='bililng'",
        input: {
          includeArchived: true,
          includeUnavailablePersisted: true,
          requireProjectPlacement: true,
          sort: [{ key: "title", direction: "asc" }],
          historySearch: "bililng",
        },
        pageSize: 19,
      },
      {
        label: "history status_priority + updated_at desc",
        input: {
          includeArchived: true,
          includeUnavailablePersisted: true,
          requireProjectPlacement: true,
          sort: [
            { key: "status_priority", direction: "asc" },
            { key: "updated_at", direction: "desc" },
          ],
        },
        pageSize: 67,
      },
      {
        label: "history single workspace ignores workspace name in search",
        input: {
          includeArchived: true,
          includeUnavailablePersisted: true,
          requireProjectPlacement: true,
          workspaceId: "ws-arch-1",
          historySearch: "alpha-archived",
          sort: [{ key: "archived_at", direction: "desc" }],
        },
        pageSize: 15,
      },
      {
        label: "history single workspace matches title typo",
        input: {
          includeArchived: true,
          includeUnavailablePersisted: true,
          requireProjectPlacement: true,
          workspaceId: "ws-arch-1",
          historySearch: "Relai",
          sort: [{ key: "archived_at", direction: "desc" }],
        },
        pageSize: 15,
      },
    ];

    for (const c of cases) {
      const expected = fixture.oracleQuery(c.input);
      const collected: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        fixture.queries.length = 0;
        const page = await fixture.directory.queryAgentHistory({
          ...c.input,
          limit: c.pageSize,
          ...(cursor ? { cursor } : {}),
        });
        assertBoundedAgentsQueries(fixture.queries, c.pageSize, c.label);
        expect("totalCount" in page).toBe(false);
        collected.push(...page.entries.map((e) => e.agent.id));
        if (!page.hasMore) {
          expect(page.nextCursor).toBeNull();
          break;
        }
        cursor = page.nextCursor!;
      }
      expect(collected, c.label).toEqual(expected.ids);
    }
  }, 60_000);

  test("busy non-live active agents sort into status_priority=2 via overlay without reading archived records", async () => {
    const busyIds = Array.from(fixture.busyMeta.keys());
    expect(busyIds.length).toBeGreaterThanOrEqual(2);

    fixture.queries.length = 0;
    const page = await fixture.directory.queryAgents({
      includeArchived: false,
      requireProjectPlacement: true,
      sort: [
        { key: "status_priority", direction: "asc" },
        { key: "updated_at", direction: "desc" },
      ],
      limit: 50,
    });
    assertBoundedAgentsQueries(fixture.queries, 50, "busy overlay status_priority");

    // Busy active agents have priority 2 and must appear before any non-busy idle/closed (priority 4)
    const firstPriority4Index = page.entries.findIndex(
      (e) =>
        e.agent.status !== "running" &&
        e.agent.status !== "initializing" &&
        !e.agent.requiresAttention &&
        !e.agent.backgroundWork &&
        !(e.agent.waitingOn && e.agent.waitingOn > 0),
    );
    expect(firstPriority4Index).toBeGreaterThan(0);
    for (const busyId of busyIds) {
      const idx = page.entries.findIndex((e) => e.agent.id === busyId);
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(idx).toBeLessThan(firstPriority4Index);
    }
  });

  test("drops rows deleted between slim scan and getMany hydration and refills before finalizing hasMore/nextCursor", async () => {
    // 1. Sorted / attention bounded page refill
    const allSorted = fixture.oracleQuery({
      includeArchived: true,
      workspaceId: "ws-arch-1",
      sort: [{ key: "updated_at", direction: "desc" }],
      requireProjectPlacement: true,
    });
    expect(allSorted.ids.length).toBeGreaterThan(10);
    const toDeleteDuringSortedHydration = new Set([allSorted.ids[1]!, allSorted.ids[2]!]);

    const origGetMany = fixture.storage.getMany.bind(fixture.storage);
    let injectedSortedDeletion = false;
    fixture.storage.getMany = async (ids) => {
      if (!injectedSortedDeletion && ids.some((id) => toDeleteDuringSortedHydration.has(id))) {
        injectedSortedDeletion = true;
        for (const id of toDeleteDuringSortedHydration) {
          await fixture.storage.remove(id);
        }
      }
      return origGetMany(ids);
    };

    const page1 = await fixture.directory.queryAgents({
      includeArchived: true,
      workspaceId: "ws-arch-1",
      sort: [{ key: "updated_at", direction: "desc" }],
      requireProjectPlacement: true,
      limit: 4,
    });
    expect(injectedSortedDeletion).toBe(true);
    expect(page1.entries.map((e) => e.agent.id)).toEqual([
      allSorted.ids[0]!,
      allSorted.ids[3]!,
      allSorted.ids[4]!,
      allSorted.ids[5]!,
    ]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTypeOf("string");

    const page2 = await fixture.directory.queryAgents({
      includeArchived: true,
      workspaceId: "ws-arch-1",
      sort: [{ key: "updated_at", direction: "desc" }],
      requireProjectPlacement: true,
      limit: 4,
      cursor: page1.nextCursor!,
    });
    expect(page2.entries.map((e) => e.agent.id)).toEqual([
      allSorted.ids[6]!,
      allSorted.ids[7]!,
      allSorted.ids[8]!,
      allSorted.ids[9]!,
    ]);

    // 2. Ranked query mid-scan deletion exhausting the bucket cap triggers refill cleanly
    fixture.storage.getMany = origGetMany;
    const allRanked = fixture.oracleQuery({
      includeArchived: true,
      workspaceId: "ws-arch-2",
      query: "relay",
      requireProjectPlacement: true,
    });
    expect(allRanked.ids.length).toBeGreaterThan(6);
    const rankedDeletes = new Set([allRanked.ids[0]!, allRanked.ids[1]!, allRanked.ids[2]!]);
    let injectedRankedDeletion = false;
    fixture.storage.getMany = async (ids) => {
      if (!injectedRankedDeletion && ids.some((id) => rankedDeletes.has(id))) {
        injectedRankedDeletion = true;
        for (const id of rankedDeletes) {
          await fixture.storage.remove(id);
        }
      }
      return origGetMany(ids);
    };

    const rankedPage1 = await fixture.directory.queryAgents({
      includeArchived: true,
      workspaceId: "ws-arch-2",
      query: "relay",
      requireProjectPlacement: true,
      limit: 2,
    });
    expect(injectedRankedDeletion).toBe(true);
    expect(rankedPage1.entries.map((e) => e.agent.id)).toEqual([
      allRanked.ids[3]!,
      allRanked.ids[4]!,
    ]);
    expect(rankedPage1.hasMore).toBe(true);
    expect(rankedPage1.totalCount).toBe(allRanked.totalCount - rankedDeletes.size);

    const rankedPage2 = await fixture.directory.queryAgents({
      includeArchived: true,
      workspaceId: "ws-arch-2",
      query: "relay",
      requireProjectPlacement: true,
      limit: 2,
      cursor: rankedPage1.nextCursor!,
    });
    expect(rankedPage2.entries.map((e) => e.agent.id)).toEqual([
      allRanked.ids[5]!,
      allRanked.ids[6]!,
    ]);

    // 3. Partial concurrent deletion during ranked refill (A survives, B & C deleted) must not decode A twice.
    fixture.storage.getMany = origGetMany;
    const survivor = allRanked.ids[5]!;
    const partialDeletes = new Set([allRanked.ids[6]!, allRanked.ids[7]!]);
    let injectedPartialDeletion = false;
    const getManyRequestedIds: string[] = [];
    fixture.storage.getMany = async (ids) => {
      getManyRequestedIds.push(...ids);
      if (!injectedPartialDeletion && ids.includes(survivor)) {
        injectedPartialDeletion = true;
        for (const id of partialDeletes) {
          await fixture.storage.remove(id);
        }
      }
      return origGetMany(ids);
    };

    const partialRefillPage = await fixture.directory.queryAgents({
      includeArchived: true,
      workspaceId: "ws-arch-2",
      query: "relay",
      requireProjectPlacement: true,
      limit: 2,
      cursor: rankedPage1.nextCursor!,
    });
    expect(injectedPartialDeletion).toBe(true);
    expect(partialRefillPage.entries.map((e) => e.agent.id)).toEqual([survivor, allRanked.ids[8]!]);
    expect(getManyRequestedIds.filter((id) => id === survivor)).toHaveLength(1);
  });

  test("rejects malformed, mismatched, and wrong-scalar-type cursors with CursorError", async () => {
    const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");

    const invalidCases: Array<{ label: string; input: QueryAgentsInput }> = [
      {
        label: "non-base64 garbage",
        input: { cursor: "!!!not-json!!!" },
      },
      {
        label: "wrong sort value type (string for updated_at)",
        input: {
          sort: [{ key: "updated_at", direction: "desc" }],
          cursor: b64({
            sort: [{ key: "updated_at", direction: "desc" }],
            values: { updated_at: "not-a-number" },
            id: "ag-1",
          }),
        },
      },
      {
        label: "wrong sort value type (number for title)",
        input: {
          sort: [{ key: "title", direction: "asc" }],
          cursor: b64({
            sort: [{ key: "title", direction: "asc" }],
            values: { title: 42 },
            id: "ag-1",
          }),
        },
      },
      {
        label: "null numeric sort value",
        input: {
          sort: [{ key: "created_at", direction: "desc" }],
          cursor: b64({
            sort: [{ key: "created_at", direction: "desc" }],
            values: { created_at: null },
            id: "ag-1",
          }),
        },
      },
      {
        label: "mismatched sort direction",
        input: {
          sort: [{ key: "updated_at", direction: "asc" }],
          cursor: b64({
            sort: [{ key: "updated_at", direction: "desc" }],
            values: { updated_at: 1000 },
            id: "ag-1",
          }),
        },
      },
      {
        label: "mismatched query string in agent_query cursor",
        input: {
          query: "relay",
          cursor: b64({
            mode: "agent_query",
            query: "other",
            matchClassRank: 0,
            recencyMs: 1000,
            id: "ag-1",
          }),
        },
      },
      {
        label: "out-of-range matchClassRank in agent_query cursor",
        input: {
          query: "relay",
          cursor: b64({
            mode: "agent_query",
            query: "relay",
            matchClassRank: 9,
            recencyMs: 1000,
            id: "ag-1",
          }),
        },
      },
      {
        label: "wrong cursor mode for attention order",
        input: {
          order: "attention",
          cursor: b64({
            sort: [{ key: "updated_at", direction: "desc" }],
            values: { updated_at: 1000 },
            id: "ag-1",
          }),
        },
      },
    ];

    for (const c of invalidCases) {
      await expect(fixture.directory.queryAgents(c.input), c.label).rejects.toThrow(CursorError);
    }
  });

  test("unqueried listing validates archived workspaces without reading workspaces.record_json for non-page workspaces", async () => {
    fixture.queries.length = 0;
    const page = await fixture.directory.queryAgents({
      includeArchived: true,
      requireProjectPlacement: true,
      limit: 5,
    });
    expect(page.entries).toHaveLength(5);
    assertBoundedAgentsQueries(fixture.queries, 5, "column-only workspace validation");
    const pageWorkspaceIds = new Set(page.entries.map((e) => e.agent.workspaceId));
    for (const q of fixture.queries) {
      if (!/\bFROM\s+workspaces\b/i.test(q.sql)) continue;
      if (selectsRawRecordJsonColumn(q.sql)) {
        // Only single-workspace placement lookups for winning page workspaces may read workspaces.record_json.
        expect(q.sql).toMatch(/\bWHERE\s+workspace_id\s*=\s*\?/i);
        expect(pageWorkspaceIds.has(String(q.params[0]))).toBe(true);
      }
    }
  });

  test("totalCount never compares mismatched overlay and SQLite sort domains", async () => {
    const cases: Array<{ label: string; input: QueryAgentsInput }> = [
      {
        label: "title asc + query + hasMore=true",
        input: {
          includeArchived: true,
          sort: [{ key: "title", direction: "asc" }],
          query: "relay",
          requireProjectPlacement: true,
          limit: 5,
        },
      },
      {
        label: "multi-key status_priority + title + query + hasMore=true",
        input: {
          includeArchived: true,
          sort: [
            { key: "status_priority", direction: "asc" },
            { key: "title", direction: "asc" },
          ],
          query: "relay",
          requireProjectPlacement: true,
          limit: 5,
        },
      },
      {
        label: "title asc + includeUnavailablePersisted=true + hasMore=true",
        input: {
          includeArchived: true,
          includeUnavailablePersisted: true,
          sort: [{ key: "title", direction: "asc" }],
          requireProjectPlacement: true,
          limit: 5,
        },
      },
      {
        label: "status_priority + title + includeUnavailablePersisted=true + hasMore=true",
        input: {
          includeArchived: true,
          includeUnavailablePersisted: true,
          sort: [
            { key: "status_priority", direction: "asc" },
            { key: "title", direction: "asc" },
          ],
          requireProjectPlacement: true,
          limit: 5,
        },
      },
    ];

    for (const c of cases) {
      fixture.queries.length = 0;
      const expected = fixture.oracleQuery(c.input);
      const page = await fixture.directory.queryAgents(c.input);
      expect(page.hasMore, c.label).toBe(true);
      expect(page.totalCount, c.label).toBe(expected.totalCount);
      const actualIds = page.entries.map((entry) => entry.agent.id);
      expect(actualIds, c.label).toEqual(expected.ids.slice(0, c.input.limit));
      assertBoundedAgentsQueries(fixture.queries, c.input.limit!, c.label);
    }
  });
});
