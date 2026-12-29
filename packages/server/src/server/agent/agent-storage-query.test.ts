import path from "node:path";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { createTempDirSync, removeTempDirSync } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import { interceptDatabase, queryPlan, type RecordedQuery } from "../test-utils/database.js";
import { TestAgentStorage as AgentStorage } from "../test-utils/agent-storage.js";
import {
  agentStorageSchema,
  type AgentQueryFilter,
  type AgentQueryPosition,
  type AgentQueryRow,
  type AgentRowOrder,
  type StoredAgentRecord,
} from "./agent-storage.js";

/** Returns the SELECT column projection (before the top-level FROM) of a SQL query. */
function selectColumnList(sql: string): string {
  const upper = sql.toUpperCase();
  const selectIndex = upper.indexOf("SELECT ");
  const fromIndex = upper.indexOf(" FROM ");
  if (selectIndex === -1 || fromIndex === -1 || fromIndex <= selectIndex) return sql;
  return sql.slice(selectIndex + "SELECT ".length, fromIndex);
}

/**
 * Verifies `record_json` is never selected as a raw output column (scalar `json_extract(record_json, ...)`
 * expressions are allowed; bare `record_json` or `agents.record_json` output columns are forbidden).
 */
function selectsRawRecordJsonColumn(sql: string): boolean {
  const stripped = selectColumnList(sql)
    .replace(/json_extract\s*\([^)]*\)/gi, "")
    .replace(/json_type\s*\([^)]*\)/gi, "");
  return /\brecord_json\b/i.test(stripped);
}

/** Steps that scan the `agents` table without using an index. */
function unindexedAgentsScans(steps: string[]): string[] {
  return steps.filter((step) => /^SCAN agents(?! USING )/.test(step));
}

describe("AgentStorage bounded SQLite queries & SCHEMA_V3", () => {
  let tmpDir: string;
  let storagePath: string;
  const logger = createTestLogger();
  const opened: DaemonDatabase[] = [];

  function openDatabase(dbPath = ":memory:"): DaemonDatabase {
    const database = openDaemonDatabase({
      path: dbPath,
      modules: [agentStorageSchema],
      logger,
    });
    opened.push(database);
    return database;
  }

  function openObserved(database = openDatabase()) {
    const queries: RecordedQuery[] = [];
    const observed = new AgentStorage(storagePath, logger, {
      database: interceptDatabase(database, { onQuery: (query) => queries.push(query) }),
    });
    return { database, queries, storage: observed };
  }

  function makeRecord(id: string, overrides: Partial<StoredAgentRecord> = {}): StoredAgentRecord {
    return {
      id,
      provider: "codex",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      labels: {},
      metadata: {},
      lastStatus: "idle",
      ...overrides,
    };
  }

  beforeEach(() => {
    tmpDir = createTempDirSync("agent-storage-query-");
    storagePath = path.join(tmpDir, "agents");
  });

  afterEach(() => {
    for (const database of opened.splice(0)) database.close();
    removeTempDirSync(tmpDir);
  });

  test("enforces 1 <= limit <= 500 and validates sort specs and cursor arity", async () => {
    const { storage } = openObserved();
    await storage.initialize();

    const base = {
      filter: { archived: "include" as const },
      order: {
        kind: "sort" as const,
        specs: [{ key: "updated_at" as const, direction: "desc" as const }],
      },
    };

    for (const badLimit of [
      0,
      -1,
      -100,
      501,
      1000,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      await expect(storage.queryRows({ ...base, limit: badLimit })).rejects.toThrow(/limit/i);
    }

    await expect(
      storage.queryRows({
        filter: { archived: "include" },
        order: { kind: "sort", specs: [] },
        limit: 10,
      }),
    ).rejects.toThrow(/sort/i);

    await expect(
      storage.queryRows({
        filter: { archived: "include" },
        order: {
          kind: "sort",
          specs: [
            { key: "title", direction: "asc" },
            { key: "title", direction: "desc" },
          ],
        },
        limit: 10,
      }),
    ).rejects.toThrow(/duplicate/i);

    await expect(
      storage.queryRows({
        ...base,
        after: { values: [1, 2], id: "a" },
        limit: 10,
      }),
    ).rejects.toThrow(/cursor|after/i);

    await expect(
      storage.queryRows({
        filter: { archived: "include" },
        order: { kind: "attention" },
        after: { values: [1], id: "a" },
        limit: 10,
      }),
    ).rejects.toThrow(/cursor|after/i);
  });

  test("orders by all 5 single sort keys, multi-key sorts, attention order, and activity order", async () => {
    const { storage, queries } = openObserved();

    await storage.upsert(
      makeRecord("a-perm", {
        title: "zebra",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
        archivedAt: "2026-03-10T00:00:00.000Z",
        lastStatus: "idle",
        requiresAttention: true,
        attentionReason: "permission",
        attentionTimestamp: "2026-03-11T00:00:00.000Z",
        config: { model: "gpt-5" },
      }),
    );
    await storage.upsert(
      makeRecord("b-err", {
        title: "Alpha",
        createdAt: "2026-03-04T00:00:00.000Z",
        updatedAt: "2026-03-02T00:00:00.000Z",
        lastActivityAt: "2026-03-08T00:00:00.000Z",
        archivedAt: "2026-03-05T00:00:00.000Z",
        lastStatus: "error",
        requiresAttention: true,
        attentionReason: "error",
        attentionTimestamp: "2026-03-09T00:00:00.000Z",
        runtimeInfo: { provider: "codex", sessionId: "s-1", model: "gpt-5-mini" },
        config: { model: "gpt-4" },
      }),
    );
    await storage.upsert(
      makeRecord("c-run", {
        title: null,
        createdAt: "2026-03-03T00:00:00.000Z",
        updatedAt: "2026-03-06T00:00:00.000Z",
        lastUserMessageAt: "2026-03-12T00:00:00.000Z",
        lastStatus: "running",
        requiresAttention: false,
        attentionReason: "error",
        attentionTimestamp: "2026-03-20T00:00:00.000Z",
      }),
    );
    await storage.upsert(
      makeRecord("d-init", {
        title: "beta",
        createdAt: "2026-03-02T00:00:00.000Z",
        updatedAt: "2026-03-04T00:00:00.000Z",
        lastStatus: "initializing",
      }),
    );
    await storage.upsert(
      makeRecord("e-done", {
        title: "alpha",
        createdAt: "2026-03-05T00:00:00.000Z",
        updatedAt: "2026-03-07T00:00:00.000Z",
        lastStatus: "closed",
        requiresAttention: true,
        attentionReason: "finished",
        attentionTimestamp: "2026-03-07T00:00:00.000Z",
      }),
    );
    // Internal and workspace-less records must never appear in queryRows.
    await storage.upsert(makeRecord("z-internal", { internal: true }));
    await storage.upsert(makeRecord("z-no-ws", { workspaceId: undefined }));

    async function ids(order: AgentRowOrder, archived: AgentQueryFilter["archived"] = "include") {
      queries.length = 0;
      const batch = await storage.queryRows({ filter: { archived }, order, limit: 20 });
      expect(queries).toHaveLength(1);
      expect(queries[0]!.sql).toMatch(/\bLIMIT\s+\?/i);
      expect(selectsRawRecordJsonColumn(queries[0]!.sql)).toBe(false);
      return batch.rows;
    }

    // created_at DESC / ASC
    expect(
      (await ids({ kind: "sort", specs: [{ key: "created_at", direction: "desc" }] })).map(
        (r) => r.id,
      ),
    ).toEqual(["e-done", "b-err", "c-run", "d-init", "a-perm"]);
    expect(
      (await ids({ kind: "sort", specs: [{ key: "created_at", direction: "asc" }] })).map(
        (r) => r.id,
      ),
    ).toEqual(["a-perm", "d-init", "c-run", "b-err", "e-done"]);

    // updated_at DESC (max(updated_at, last_activity_at): b-err uses lastActivityAt 03-08)
    expect(
      (await ids({ kind: "sort", specs: [{ key: "updated_at", direction: "desc" }] })).map(
        (r) => r.id,
      ),
    ).toEqual(["b-err", "e-done", "c-run", "d-init", "a-perm"]);

    // archived_at DESC (archived: "only")
    expect(
      (await ids({ kind: "sort", specs: [{ key: "archived_at", direction: "desc" }] }, "only")).map(
        (r) => r.id,
      ),
    ).toEqual(["a-perm", "b-err"]);

    // title ASC (ASCII case-insensitive LOWER(COALESCE(title, '')), id ASC tie-break)
    // "" (c-run) < "alpha" (b-err < e-done) < "beta" (d-init) < "zebra" (a-perm)
    expect(
      (await ids({ kind: "sort", specs: [{ key: "title", direction: "asc" }] })).map((r) => r.id),
    ).toEqual(["c-run", "b-err", "e-done", "d-init", "a-perm"]);
    expect(
      (await ids({ kind: "sort", specs: [{ key: "title", direction: "desc" }] })).map((r) => r.id),
    ).toEqual(["a-perm", "d-init", "b-err", "e-done", "c-run"]);

    // status_priority ASC: 0 perm (a-perm), 1 unread error (b-err), 2 running (c-run), 3 init (d-init), 4 finished/closed (e-done)
    expect(
      (await ids({ kind: "sort", specs: [{ key: "status_priority", direction: "asc" }] })).map(
        (r) => r.id,
      ),
    ).toEqual(["a-perm", "b-err", "c-run", "d-init", "e-done"]);

    // Multi-key sort: title ASC, created_at DESC (b-err and e-done both have title "alpha"; e-done is newer)
    expect(
      (
        await ids({
          kind: "sort",
          specs: [
            { key: "title", direction: "asc" },
            { key: "created_at", direction: "desc" },
          ],
        })
      ).map((r) => r.id),
    ).toEqual(["c-run", "e-done", "b-err", "d-init", "a-perm"]);

    // attention order: requiresAttention DESC, statusRank ASC (running=0, init=1, idle=2, error=3, closed=4), activityAt DESC, id ASC
    // requiresAttention=true: a-perm (idle=2), b-err (error=3), e-done (closed=4)
    // requiresAttention=false: c-run (running=0), d-init (init=1)
    expect((await ids({ kind: "attention" })).map((r) => r.id)).toEqual([
      "a-perm",
      "b-err",
      "e-done",
      "c-run",
      "d-init",
    ]);

    // activity order: max(updatedAt/lastActivityAt, lastUserMessageAt, attentionTimestamp, archivedAt, createdAt) DESC
    // c-run has attentionTimestamp 03-20 (raw in record_json) and lastUserMessageAt 03-12 -> 03-20
    // a-perm: 03-11, b-err: 03-09, e-done: 03-07, d-init: 03-04
    const activityRows = await ids({ kind: "activity" });
    expect(activityRows.map((r) => r.id)).toEqual(["c-run", "a-perm", "b-err", "e-done", "d-init"]);

    // Verify slim row projection fields: model precedence & normalized attention fields
    const byId = new Map<string, AgentQueryRow>(activityRows.map((row) => [row.id, row]));
    expect(byId.get("a-perm")?.model).toBe("gpt-5");
    expect(byId.get("b-err")?.model).toBe("gpt-5-mini");
    expect(byId.get("c-run")?.model).toBeNull();
    expect(byId.get("c-run")?.requiresAttention).toBe(false);
    expect(byId.get("c-run")?.attentionReason).toBeNull();
    expect(byId.get("c-run")?.attentionTimestamp).toBeNull();
    expect(byId.get("a-perm")?.requiresAttention).toBe(true);
    expect(byId.get("a-perm")?.attentionReason).toBe("permission");
    expect(byId.get("a-perm")?.attentionTimestamp).toBe("2026-03-11T00:00:00.000Z");
  });

  test("strict tuple keyset pagination across equal-value ties never skips, duplicates, or tie-expands", async () => {
    const { storage, queries } = openObserved();

    // 7 records with IDENTICAL createdAt, updatedAt, archivedAt, title, status_priority, and attention tuple
    const tiedIds = ["id-01", "id-02", "id-03", "id-04", "id-05", "id-06", "id-07"];
    for (const id of tiedIds) {
      await storage.upsert(
        makeRecord(id, {
          title: "Same Title",
          createdAt: "2026-03-01T12:00:00.000Z",
          updatedAt: "2026-03-01T12:00:00.000Z",
          archivedAt: "2026-03-02T12:00:00.000Z",
          lastStatus: "idle",
        }),
      );
    }

    const orders: AgentRowOrder[] = [
      { kind: "sort", specs: [{ key: "created_at", direction: "desc" }] },
      { kind: "sort", specs: [{ key: "updated_at", direction: "desc" }] },
      { kind: "sort", specs: [{ key: "archived_at", direction: "desc" }] },
      { kind: "sort", specs: [{ key: "title", direction: "asc" }] },
      { kind: "sort", specs: [{ key: "status_priority", direction: "asc" }] },
      {
        kind: "sort",
        specs: [
          { key: "status_priority", direction: "asc" },
          { key: "updated_at", direction: "desc" },
        ],
      },
      { kind: "attention" },
      { kind: "activity" },
    ];

    for (const order of orders) {
      const collected: string[] = [];
      let after: AgentQueryPosition | undefined;
      let pages = 0;

      for (;;) {
        queries.length = 0;
        const batch = await storage.queryRows({
          filter: { archived: "only" },
          order,
          after,
          limit: 2,
        });
        pages++;
        // Hard invariant: strictly 1 bounded SQL query per batch (zero tie-expansion queries!)
        expect(queries).toHaveLength(1);
        expect(queries[0]!.sql).toMatch(/\bLIMIT\s+\?/i);
        expect(batch.rows.length).toBeLessThanOrEqual(2);
        collected.push(...batch.rows.map((row) => row.id));
        if (!batch.endPosition) break;
        after = batch.endPosition;
      }

      expect(collected).toEqual(tiedIds);
      expect(pages).toBe(4); // 2 + 2 + 2 + 1
    }
  });

  test("filters every predicate accurately including POSIX/Windows cwd boundaries and thinkingOptionId precedence", async () => {
    const { storage } = openObserved();

    await storage.upsert(
      makeRecord("r-posix-root", {
        workspaceId: "ws-1",
        provider: "codex",
        cwd: "/repo/app",
        lastStatus: "running",
        labels: { env: "prod", team: "core" },
        requiresAttention: true,
        attentionReason: "permission",
        runtimeInfo: { provider: "codex", sessionId: "s1", thinkingOptionId: "high" },
        config: { thinkingOptionId: "low" },
      }),
    );
    await storage.upsert(
      makeRecord("r-posix-child", {
        workspaceId: "ws-1",
        provider: "claude",
        cwd: "/repo/app/packages/server/",
        lastStatus: "idle",
        background: true,
        labels: { env: "prod" },
        // runtimeInfo explicitly sets thinkingOptionId: null -> must NOT fall back to config.thinkingOptionId!
        runtimeInfo: { provider: "claude", sessionId: "s2", thinkingOptionId: null },
        config: { thinkingOptionId: "high" },
      }),
    );
    await storage.upsert(
      makeRecord("r-posix-sibling", {
        workspaceId: "ws-2",
        provider: "codex",
        cwd: "/repo/app-other",
        lastStatus: "idle",
        archivedAt: "2026-03-02T00:00:00.000Z",
        labels: { [PARENT_AGENT_ID_LABEL]: "r-posix-root", env: "prod" },
        // runtimeInfo omits thinkingOptionId key -> falls back to config.thinkingOptionId ("medium")
        runtimeInfo: { provider: "codex", sessionId: "s3" },
        config: { thinkingOptionId: "  medium  " },
      }),
    );
    await storage.upsert(
      makeRecord("r-win-root", {
        workspaceId: "ws-2",
        provider: "opencode",
        cwd: "C:\\Users\\Mo\\Repo",
        lastStatus: "error",
        labels: { [PARENT_AGENT_ID_LABEL]: "   " },
        // runtimeInfo sets whitespace-only thinkingOptionId -> normalizes to null, must NOT fall back to config!
        runtimeInfo: { provider: "opencode", sessionId: "s4", thinkingOptionId: "   " },
        config: { thinkingOptionId: "high" },
      }),
    );
    await storage.upsert(
      makeRecord("r-win-child", {
        workspaceId: "ws-3",
        provider: "codex",
        cwd: "c:/users/mo/repo/sub\\dir/",
        lastStatus: "closed",
        archivedAt: "2026-03-03T00:00:00.000Z",
        config: { thinkingOptionId: null },
      }),
    );
    await storage.upsert(
      makeRecord("r-win-sibling", {
        workspaceId: "ws-3",
        provider: "codex",
        cwd: "C:\\Users\\Mo\\Repo2",
        lastStatus: "closed",
      }),
    );

    const queryIds = async (filter: AgentQueryFilter) => {
      const batch = await storage.queryRows({
        filter,
        order: { kind: "sort", specs: [{ key: "created_at", direction: "desc" }] },
        limit: 50,
      });
      return batch.rows.map((row) => row.id);
    };

    // workspaceIds & excludeWorkspaceIds
    expect(await queryIds({ archived: "include", workspaceIds: [] })).toEqual([]);
    expect(await queryIds({ archived: "include", workspaceIds: ["ws-1"] })).toEqual([
      "r-posix-child",
      "r-posix-root",
    ]);
    expect(
      await queryIds({
        archived: "include",
        workspaceIds: ["ws-1", "ws-2"],
        excludeWorkspaceIds: ["ws-1"],
      }),
    ).toEqual(["r-posix-sibling", "r-win-root"]);

    // archived
    expect(await queryIds({ archived: "exclude" })).toEqual([
      "r-posix-child",
      "r-posix-root",
      "r-win-root",
      "r-win-sibling",
    ]);
    expect(await queryIds({ archived: "only" })).toEqual(["r-posix-sibling", "r-win-child"]);

    // excludeBackgroundAgents
    expect(await queryIds({ archived: "exclude", excludeBackgroundAgents: true })).toEqual([
      "r-posix-root",
      "r-win-root",
      "r-win-sibling",
    ]);

    // statuses
    expect(await queryIds({ archived: "include", statuses: ["running", "error"] })).toEqual([
      "r-posix-root",
      "r-win-root",
    ]);
    expect(await queryIds({ archived: "include", statuses: [] })).toHaveLength(6);

    // labels
    expect(await queryIds({ archived: "include", labels: { env: "prod" } })).toEqual([
      "r-posix-child",
      "r-posix-root",
      "r-posix-sibling",
    ]);
    expect(await queryIds({ archived: "include", labels: { env: "prod", team: "core" } })).toEqual([
      "r-posix-root",
    ]);

    // excludeSubagents (whitespace-only parent label is NOT a subagent)
    expect(await queryIds({ archived: "include", excludeSubagents: true })).toEqual([
      "r-posix-child",
      "r-posix-root",
      "r-win-child",
      "r-win-root",
      "r-win-sibling",
    ]);

    // cwd POSIX (boundary respected, trailing slash normalized, case-sensitive)
    expect(
      await queryIds({
        archived: "include",
        cwd: { normalizedBase: "/repo/app", platform: "linux" },
      }),
    ).toEqual(["r-posix-child", "r-posix-root"]);
    expect(
      await queryIds({
        archived: "include",
        cwd: { normalizedBase: "/repo/app/", platform: "darwin" },
      }),
    ).toEqual(["r-posix-child", "r-posix-root"]);
    expect(
      await queryIds({
        archived: "include",
        cwd: { normalizedBase: "/Repo/App", platform: "linux" },
      }),
    ).toEqual([]);
    expect(
      await queryIds({ archived: "include", cwd: { normalizedBase: "/", platform: "linux" } }),
    ).toEqual(["r-posix-child", "r-posix-root", "r-posix-sibling"]);

    // cwd Windows (slash-normalized, case-insensitive, boundary respected)
    expect(
      await queryIds({
        archived: "include",
        cwd: { normalizedBase: "C:\\Users\\Mo\\Repo", platform: "win32" },
      }),
    ).toEqual(["r-win-child", "r-win-root"]);
    expect(
      await queryIds({
        archived: "include",
        cwd: { normalizedBase: "c:/users/mo/repo/", platform: "win32" },
      }),
    ).toEqual(["r-win-child", "r-win-root"]);

    // requiresAttention
    expect(await queryIds({ archived: "include", requiresAttention: true })).toEqual([
      "r-posix-root",
    ]);
    expect(await queryIds({ archived: "include", requiresAttention: false })).toEqual([
      "r-posix-child",
      "r-posix-sibling",
      "r-win-child",
      "r-win-root",
      "r-win-sibling",
    ]);

    // thinkingOptionId with runtimeInfo vs config precedence + explicit null
    expect(await queryIds({ archived: "include", thinkingOptionId: "high" })).toEqual([
      "r-posix-root",
    ]);
    expect(await queryIds({ archived: "include", thinkingOptionId: "  medium  " })).toEqual([
      "r-posix-sibling",
    ]);
    expect(await queryIds({ archived: "include", thinkingOptionId: "low" })).toEqual([]);
    expect(await queryIds({ archived: "include", thinkingOptionId: null })).toEqual([
      "r-posix-child",
      "r-win-child",
      "r-win-root",
      "r-win-sibling",
    ]);

    // allowedProviders, excludedProviders, excludeIds
    expect(await queryIds({ archived: "include", allowedProviders: [] })).toEqual([]);
    expect(
      await queryIds({ archived: "include", allowedProviders: ["claude", "opencode"] }),
    ).toEqual(["r-posix-child", "r-win-root"]);
    expect(await queryIds({ archived: "include", excludedProviders: ["codex"] })).toEqual([
      "r-posix-child",
      "r-win-root",
    ]);
    expect(
      await queryIds({ archived: "include", workspaceIds: ["ws-1"], excludeIds: ["r-posix-root"] }),
    ).toEqual(["r-posix-child"]);
  });

  test("countByWorkspace matches filtered row counts without selecting record_json", async () => {
    const { storage, queries } = openObserved();

    await storage.upsert(makeRecord("a1", { workspaceId: "ws-1" }));
    await storage.upsert(
      makeRecord("a2", { workspaceId: "ws-1", archivedAt: "2026-03-02T00:00:00.000Z" }),
    );
    await storage.upsert(makeRecord("a3", { workspaceId: "ws-2", background: true }));
    await storage.upsert(makeRecord("a4", { workspaceId: "ws-2", requiresAttention: true }));
    await storage.upsert(makeRecord("a5", { workspaceId: "ws-2", internal: true }));

    queries.length = 0;
    expect(await storage.countByWorkspace({ archived: "include" })).toEqual(
      new Map([
        ["ws-1", 2],
        ["ws-2", 2],
      ]),
    );
    expect(queries).toHaveLength(1);
    expect(selectsRawRecordJsonColumn(queries[0]!.sql)).toBe(false);

    expect(
      await storage.countByWorkspace({ archived: "exclude", excludeBackgroundAgents: true }),
    ).toEqual(
      new Map([
        ["ws-1", 1],
        ["ws-2", 1],
      ]),
    );

    expect(await storage.countByWorkspace({ archived: "include", workspaceIds: [] })).toEqual(
      new Map(),
    );
    expect(await storage.countByWorkspace({ archived: "include", allowedProviders: [] })).toEqual(
      new Map(),
    );
  });

  test("getMany hydrates active and archived records in one bounded query, omits missing IDs, and skips SQL on empty input", async () => {
    const { database, storage, queries } = openObserved();

    await storage.upsert(makeRecord("active-1", { title: "Active" }));
    await storage.upsert(
      makeRecord("archived-1", { title: "Archived 1", archivedAt: "2026-03-02T00:00:00.000Z" }),
    );
    await storage.upsert(
      makeRecord("archived-2", { title: "Archived 2", archivedAt: "2026-03-03T00:00:00.000Z" }),
    );

    // Empty input does zero SQL queries
    queries.length = 0;
    expect(await storage.getMany([])).toEqual(new Map());
    expect(queries).toHaveLength(0);

    // Active-only IDs served from cache with zero SQL queries
    queries.length = 0;
    const cachedOnly = await storage.getMany(["active-1", "active-1"]);
    expect(Array.from(cachedOnly.keys())).toEqual(["active-1"]);
    expect(cachedOnly.get("active-1")?.title).toBe("Active");
    expect(queries).toHaveLength(0);

    // Mixed active + archived + missing + duplicate IDs: 1 indexed SQL query for uncached IDs
    queries.length = 0;
    const hydrated = await storage.getMany([
      "active-1",
      "archived-1",
      "archived-2",
      "archived-1",
      "missing-id",
    ]);
    expect(queries).toHaveLength(1);
    expect(unindexedAgentsScans(queryPlan(database, queries[0]!))).toEqual([]);
    expect(Array.from(hydrated.keys()).sort()).toEqual(["active-1", "archived-1", "archived-2"]);
    expect(hydrated.get("archived-1")?.title).toBe("Archived 1");
    expect(hydrated.get("archived-2")?.title).toBe("Archived 2");
    expect(hydrated.has("missing-id")).toBe(false);
  });

  test("EXPLAIN QUERY PLAN uses SCHEMA_V3 indexes with zero TEMP B-TREE on all 5 single-key sorts and attention order", async () => {
    const { database, storage, queries } = openObserved();

    for (let i = 0; i < 6; i++) {
      const day = String(i + 1).padStart(2, "0");
      await storage.upsert(
        makeRecord(`agent-${day}`, {
          title: `Title ${day}`,
          createdAt: `2026-03-${day}T00:00:00.000Z`,
          updatedAt: `2026-03-${day}T00:00:00.000Z`,
          archivedAt: `2026-03-${day}T01:00:00.000Z`,
          lastStatus: i % 2 === 0 ? "running" : "idle",
          requiresAttention: i === 0,
          attentionReason: i === 0 ? "permission" : null,
          attentionTimestamp: i === 0 ? `2026-03-${day}T02:00:00.000Z` : null,
        }),
      );
    }

    const cases: Array<{
      name: string;
      filter: AgentQueryFilter;
      order: AgentRowOrder;
      expectedIndex: string;
    }> = [
      {
        name: "created_at DESC",
        filter: { archived: "include" },
        order: { kind: "sort", specs: [{ key: "created_at", direction: "desc" }] },
        expectedIndex: "idx_agents_created",
      },
      {
        name: "updated_at DESC",
        filter: { archived: "include" },
        order: { kind: "sort", specs: [{ key: "updated_at", direction: "desc" }] },
        expectedIndex: "idx_agents_updated",
      },
      {
        name: "archived_at DESC (archived: only)",
        filter: { archived: "only" },
        order: { kind: "sort", specs: [{ key: "archived_at", direction: "desc" }] },
        expectedIndex: "idx_agents_archived",
      },
      {
        name: "title ASC",
        filter: { archived: "include" },
        order: { kind: "sort", specs: [{ key: "title", direction: "asc" }] },
        expectedIndex: "idx_agents_title_lower",
      },
      {
        name: "status_priority ASC",
        filter: { archived: "include" },
        order: { kind: "sort", specs: [{ key: "status_priority", direction: "asc" }] },
        expectedIndex: "idx_agents_status_priority",
      },
      {
        name: "attention order",
        filter: { archived: "include" },
        order: { kind: "attention" },
        expectedIndex: "idx_agents_attention",
      },
      {
        name: "attention order with requiresAttention=true",
        filter: { archived: "include", requiresAttention: true },
        order: { kind: "attention" },
        expectedIndex: "idx_agents_attention",
      },
    ];

    for (const testCase of cases) {
      // Page 1 (initial)
      queries.length = 0;
      const first = await storage.queryRows({
        filter: testCase.filter,
        order: testCase.order,
        limit: 2,
      });
      expect(queries, `${testCase.name} page 1`).toHaveLength(1);
      const firstPlan = queryPlan(database, queries[0]!).join("; ");
      expect(firstPlan, `${testCase.name} page 1`).toContain(
        `USING INDEX ${testCase.expectedIndex}`,
      );
      expect(firstPlan, `${testCase.name} page 1`).not.toContain("TEMP B-TREE");
      expect(
        unindexedAgentsScans(queryPlan(database, queries[0]!)),
        `${testCase.name} page 1`,
      ).toEqual([]);

      // Page 2 (keyset cursor seek)
      if (first.endPosition) {
        queries.length = 0;
        await storage.queryRows({
          filter: testCase.filter,
          order: testCase.order,
          after: first.endPosition,
          limit: 2,
        });
        expect(queries, `${testCase.name} page 2`).toHaveLength(1);
        const secondPlan = queryPlan(database, queries[0]!).join("; ");
        expect(secondPlan, `${testCase.name} page 2`).toContain(
          `USING INDEX ${testCase.expectedIndex}`,
        );
        expect(secondPlan, `${testCase.name} page 2`).not.toContain("TEMP B-TREE");
        expect(
          unindexedAgentsScans(queryPlan(database, queries[0]!)),
          `${testCase.name} page 2`,
        ).toEqual([]);
      }
    }
  });

  test("migrates V1/V2 -> V3 and stays downgrade-safe when an older daemon inserts and updates with only the 16 original columns", async () => {
    const dbFile = path.join(tmpDir, "paseo.db");
    const schemaV1 = { name: "agents", migrations: agentStorageSchema.migrations.slice(0, 1) };
    const schemaV2 = { name: "agents", migrations: agentStorageSchema.migrations.slice(0, 2) };

    // 1. Seed a V1 database
    {
      const db = openDaemonDatabase({ path: dbFile, modules: [schemaV1], logger });
      const s = new AgentStorage(storagePath, logger, { database: db });
      await s.upsert(
        makeRecord("v1-row", {
          title: "Zulu",
          createdAt: "2026-03-01T00:00:00.000Z",
          updatedAt: "2026-03-01T00:00:00.000Z",
          archivedAt: "2026-03-01T01:00:00.000Z",
          lastStatus: "idle",
        }),
      );
      db.close();
    }

    // 2. Upgrade V1 -> V2 -> V3 and verify min_reader_version stays 1 (non-breaking)
    {
      const dbV2 = openDaemonDatabase({ path: dbFile, modules: [schemaV2], logger });
      dbV2.close();

      const dbV3 = openDaemonDatabase({ path: dbFile, modules: [agentStorageSchema], logger });
      const versionRow = dbV3.read((sql) =>
        sql.get<{ version: number; min_reader_version: number }>(
          "SELECT version, min_reader_version FROM schema_versions WHERE module = 'agents'",
        ),
      );
      expect(versionRow).toEqual({ version: 3, min_reader_version: 1 });
      dbV3.close();
    }

    // 3. Reopen with V1/V2 older daemon schema and insert + update using ONLY the 16 original columns
    {
      const olderDb = openDaemonDatabase({ path: dbFile, modules: [schemaV2], logger });
      const olderInsertRecord = makeRecord("older-inserted", {
        title: "Alpha",
        createdAt: "2026-03-05T00:00:00.000Z",
        updatedAt: "2026-03-05T00:00:00.000Z",
        archivedAt: "2026-03-05T01:00:00.000Z",
        lastStatus: "error",
        requiresAttention: true,
        attentionReason: "error",
        attentionTimestamp: "2026-03-06T00:00:00.000Z",
      });
      const olderUpdatedRecord = makeRecord("v1-row", {
        title: "Bravo",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-10T00:00:00.000Z",
        archivedAt: "2026-03-10T01:00:00.000Z",
        lastStatus: "idle",
        requiresAttention: true,
        attentionReason: "permission",
        attentionTimestamp: "2026-03-11T00:00:00.000Z",
      });

      olderDb.write((sql) => {
        for (const rec of [olderInsertRecord, olderUpdatedRecord]) {
          sql.run(
            "INSERT INTO agents (id, provider, cwd, workspace_id, title, last_status, internal, " +
              "background, owner_daemon_id, owner_execution_id, created_at, updated_at, " +
              "last_activity_at, last_user_message_at, archived_at, record_json) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
              "ON CONFLICT (id) DO UPDATE SET provider = excluded.provider, cwd = excluded.cwd, " +
              "workspace_id = excluded.workspace_id, title = excluded.title, " +
              "last_status = excluded.last_status, internal = excluded.internal, " +
              "background = excluded.background, owner_daemon_id = excluded.owner_daemon_id, " +
              "owner_execution_id = excluded.owner_execution_id, created_at = excluded.created_at, " +
              "updated_at = excluded.updated_at, last_activity_at = excluded.last_activity_at, " +
              "last_user_message_at = excluded.last_user_message_at, " +
              "archived_at = excluded.archived_at, record_json = excluded.record_json",
            rec.id,
            rec.provider,
            rec.cwd,
            rec.workspaceId ?? null,
            rec.title ?? null,
            rec.lastStatus,
            rec.internal ? 1 : 0,
            rec.background ? 1 : 0,
            null,
            null,
            rec.createdAt,
            rec.updatedAt,
            rec.lastActivityAt ?? null,
            rec.lastUserMessageAt ?? null,
            rec.archivedAt ?? null,
            JSON.stringify(rec),
          );
        }
      });
      olderDb.close();
    }

    // 4. Reopen with V3 and verify integrity_check + every expression index reflects the older daemon's writes
    {
      const db = openDatabase(dbFile);
      const integrity = db.read((sql) =>
        sql.all<{ integrity_check: string }>("PRAGMA integrity_check"),
      );
      expect(integrity).toEqual([{ integrity_check: "ok" }]);

      const s = new AgentStorage(storagePath, logger, { database: db });
      const idsBy = async (
        order: AgentRowOrder,
        archived: AgentQueryFilter["archived"] = "include",
      ) => (await s.queryRows({ filter: { archived }, order, limit: 10 })).rows.map((r) => r.id);

      expect(
        await idsBy({ kind: "sort", specs: [{ key: "created_at", direction: "desc" }] }),
      ).toEqual(["older-inserted", "v1-row"]);
      expect(
        await idsBy({ kind: "sort", specs: [{ key: "updated_at", direction: "desc" }] }),
      ).toEqual(["v1-row", "older-inserted"]);
      expect(
        await idsBy({ kind: "sort", specs: [{ key: "archived_at", direction: "desc" }] }, "only"),
      ).toEqual(["v1-row", "older-inserted"]);
      expect(await idsBy({ kind: "sort", specs: [{ key: "title", direction: "asc" }] })).toEqual([
        "older-inserted",
        "v1-row",
      ]);
      expect(
        await idsBy({ kind: "sort", specs: [{ key: "status_priority", direction: "asc" }] }),
      ).toEqual(["v1-row", "older-inserted"]);
      expect(await idsBy({ kind: "attention" })).toEqual(["v1-row", "older-inserted"]);
    }
  });
});
