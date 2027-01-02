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

  function assertBoundedPageQueries(
    pageQueries: readonly RecordedQuery[],
    after: AgentQueryPosition | undefined,
    label?: string,
    maxQueries = after ? after.values.length + 1 : 1,
  ): void {
    expect(pageQueries.length, label).toBeGreaterThanOrEqual(1);
    expect(pageQueries.length, label).toBeLessThanOrEqual(maxQueries);
    for (const query of pageQueries) {
      expect(query.sql, label).toMatch(/\bLIMIT\s+\?/i);
      expect(selectsRawRecordJsonColumn(query.sql), label).toBe(false);
    }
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

    // Non-finite numbers and scalar type mismatches in `after.values` must reject instead of
    // binding NULL / silently truncating pagination.
    for (const badNum of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      await expect(
        storage.queryRows({
          ...base,
          after: { values: [badNum], id: "a" },
          limit: 10,
        }),
      ).rejects.toThrow(RangeError);
      await expect(
        storage.queryRows({
          filter: { archived: "include" },
          order: { kind: "attention" },
          after: { values: [1, 0, badNum], id: "a" },
          limit: 10,
        }),
      ).rejects.toThrow(RangeError);
    }

    await expect(
      storage.queryRows({
        ...base,
        after: { values: ["not-a-number"], id: "a" },
        limit: 10,
      }),
    ).rejects.toThrow(RangeError);

    await expect(
      storage.queryRows({
        filter: { archived: "include" },
        order: { kind: "sort", specs: [{ key: "title", direction: "asc" }] },
        after: { values: [123], id: "a" },
        limit: 10,
      }),
    ).rejects.toThrow(RangeError);

    await expect(
      storage.queryRows({
        filter: { archived: "include" },
        order: { kind: "attention" },
        after: { values: ["1", 0, 1000], id: "a" },
        limit: 10,
      }),
    ).rejects.toThrow(RangeError);

    await expect(
      storage.queryRows({
        filter: { archived: "include" },
        order: { kind: "activity" },
        after: { values: [Number.NaN], id: "a" },
        limit: 10,
      }),
    ).rejects.toThrow(RangeError);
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

    // activity order: max(updatedAt/lastActivityAt, lastUserMessageAt, active attentionTimestamp, archivedAt, createdAt) DESC
    // c-run has requiresAttention=false, so its stale attentionTimestamp (03-20) is ignored;
    // its activity time comes from lastUserMessageAt (03-12).
    // a-perm: 03-11, b-err: 03-09, e-done: 03-07, d-init: 03-04
    const activityRows = await ids({ kind: "activity" });
    expect(activityRows.map((r) => r.id)).toEqual(["c-run", "a-perm", "b-err", "e-done", "d-init"]);
    expect(activityRows[0]?.sortValues).toEqual([Date.parse("2026-03-12T00:00:00.000Z")]);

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

  test("ignores stale attentionTimestamp when requiresAttention is false in both activity and attention orders", async () => {
    const { storage } = openObserved();

    await storage.upsert(
      makeRecord("stale-attn", {
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-05T00:00:00.000Z",
        lastUserMessageAt: "2026-03-06T00:00:00.000Z",
        lastStatus: "idle",
        requiresAttention: false,
        attentionReason: "finished",
        attentionTimestamp: "2026-12-31T23:59:59.000Z",
      }),
    );
    await storage.upsert(
      makeRecord("newer-real", {
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-10T00:00:00.000Z",
        lastStatus: "idle",
        requiresAttention: false,
      }),
    );

    const activity = await storage.queryRows({
      filter: { archived: "include" },
      order: { kind: "activity" },
      limit: 10,
    });
    expect(activity.rows.map((r) => r.id)).toEqual(["newer-real", "stale-attn"]);
    expect(activity.rows[1]?.sortValues).toEqual([Date.parse("2026-03-06T00:00:00.000Z")]);

    const attention = await storage.queryRows({
      filter: { archived: "include" },
      order: { kind: "attention" },
      limit: 10,
    });
    expect(attention.rows.map((r) => r.id)).toEqual(["newer-real", "stale-attn"]);
    expect(attention.rows[1]?.sortValues).toEqual([0, 2, Date.parse("2026-03-06T00:00:00.000Z")]);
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
        assertBoundedPageQueries(queries, after);
        expect(batch.rows.length).toBeLessThanOrEqual(2);
        collected.push(...batch.rows.map((row) => row.id));
        if (!batch.endPosition) break;
        after = batch.endPosition;
      }

      expect(collected).toEqual(tiedIds);
      expect(pages).toBe(4); // 2 + 2 + 2 + 1
    }
  });

  test("strict tuple keyset pagination handles mixed sort values where the next page ID decreases across boundaries", async () => {
    const { storage, queries } = openObserved();

    // IDs are intentionally ordered opposite to sort keys so an ID-only cursor would fail.
    await storage.upsert(
      makeRecord("z-01", {
        title: "alpha",
        createdAt: "2026-03-05T00:00:00.000Z",
        updatedAt: "2026-03-05T00:00:00.000Z",
        archivedAt: "2026-03-05T00:00:00.000Z",
        lastStatus: "idle",
        requiresAttention: true,
        attentionReason: "permission",
        attentionTimestamp: "2026-03-05T00:00:00.000Z",
      }),
    );
    await storage.upsert(
      makeRecord("a-02", {
        title: "beta",
        createdAt: "2026-03-04T00:00:00.000Z",
        updatedAt: "2026-03-04T00:00:00.000Z",
        archivedAt: "2026-03-04T00:00:00.000Z",
        lastStatus: "error",
        requiresAttention: true,
        attentionReason: "error",
        attentionTimestamp: "2026-03-04T00:00:00.000Z",
      }),
    );
    await storage.upsert(
      makeRecord("b-02", {
        title: "beta",
        createdAt: "2026-03-04T00:00:00.000Z",
        updatedAt: "2026-03-04T00:00:00.000Z",
        archivedAt: "2026-03-04T00:00:00.000Z",
        lastStatus: "error",
        requiresAttention: true,
        attentionReason: "error",
        attentionTimestamp: "2026-03-04T00:00:00.000Z",
      }),
    );
    await storage.upsert(
      makeRecord("m-03", {
        title: "gamma",
        createdAt: "2026-03-03T00:00:00.000Z",
        updatedAt: "2026-03-03T00:00:00.000Z",
        archivedAt: "2026-03-03T00:00:00.000Z",
        lastStatus: "running",
      }),
    );
    await storage.upsert(
      makeRecord("c-04", {
        title: "delta",
        createdAt: "2026-03-02T00:00:00.000Z",
        updatedAt: "2026-03-02T00:00:00.000Z",
        archivedAt: "2026-03-02T00:00:00.000Z",
        lastStatus: "idle",
      }),
    );

    const cases: Array<{ name: string; order: AgentRowOrder; expected: string[] }> = [
      {
        name: "updated_at DESC",
        order: { kind: "sort", specs: [{ key: "updated_at", direction: "desc" }] },
        expected: ["z-01", "a-02", "b-02", "m-03", "c-04"],
      },
      {
        name: "status_priority ASC + updated_at DESC",
        order: {
          kind: "sort",
          specs: [
            { key: "status_priority", direction: "asc" },
            { key: "updated_at", direction: "desc" },
          ],
        },
        expected: ["z-01", "a-02", "b-02", "m-03", "c-04"],
      },
      {
        name: "title ASC + created_at DESC",
        order: {
          kind: "sort",
          specs: [
            { key: "title", direction: "asc" },
            { key: "created_at", direction: "desc" },
          ],
        },
        expected: ["z-01", "a-02", "b-02", "c-04", "m-03"],
      },
      {
        name: "attention order",
        order: { kind: "attention" },
        expected: ["z-01", "a-02", "b-02", "m-03", "c-04"],
      },
    ];

    for (const testCase of cases) {
      const collected: string[] = [];
      let after: AgentQueryPosition | undefined;
      for (;;) {
        queries.length = 0;
        const batch = await storage.queryRows({
          filter: { archived: "only" },
          order: testCase.order,
          after,
          limit: 2,
        });
        assertBoundedPageQueries(queries, after, testCase.name);
        collected.push(...batch.rows.map((r) => r.id));
        if (!batch.endPosition) break;
        after = batch.endPosition;
      }
      expect(collected, testCase.name).toEqual(testCase.expected);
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
    await storage.upsert(
      makeRecord("r-win-unicode-exact", {
        workspaceId: "ws-4",
        provider: "codex",
        cwd: "C:\\École",
        lastStatus: "closed",
      }),
    );
    await storage.upsert(
      makeRecord("r-win-unicode-child", {
        workspaceId: "ws-4",
        provider: "codex",
        cwd: "C:\\ÉCOLE\\Sub\\Dir",
        lastStatus: "closed",
      }),
    );
    await storage.upsert(
      makeRecord("r-win-unicode-sibling", {
        workspaceId: "ws-4",
        provider: "codex",
        cwd: "C:\\Écoles",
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
      "r-win-unicode-child",
      "r-win-unicode-exact",
      "r-win-unicode-sibling",
    ]);
    expect(await queryIds({ archived: "only" })).toEqual(["r-posix-sibling", "r-win-child"]);

    // excludeBackgroundAgents
    expect(await queryIds({ archived: "exclude", excludeBackgroundAgents: true })).toEqual([
      "r-posix-root",
      "r-win-root",
      "r-win-sibling",
      "r-win-unicode-child",
      "r-win-unicode-exact",
      "r-win-unicode-sibling",
    ]);

    // statuses
    expect(await queryIds({ archived: "include", statuses: ["running", "error"] })).toEqual([
      "r-posix-root",
      "r-win-root",
    ]);
    expect(await queryIds({ archived: "include", statuses: [] })).toHaveLength(9);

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
      "r-win-unicode-child",
      "r-win-unicode-exact",
      "r-win-unicode-sibling",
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

    // cwd Windows (slash-normalized, Unicode case-insensitive, boundary respected)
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
    expect(
      await queryIds({
        archived: "include",
        cwd: { normalizedBase: "C:\\École", platform: "win32" },
      }),
    ).toEqual(["r-win-unicode-child", "r-win-unicode-exact"]);
    expect(
      await queryIds({
        archived: "include",
        cwd: { normalizedBase: "c:\\école\\", platform: "win32" },
      }),
    ).toEqual(["r-win-unicode-child", "r-win-unicode-exact"]);
    expect(
      await storage.countByWorkspace({
        archived: "include",
        cwd: { normalizedBase: "C:\\École", platform: "win32" },
      }),
    ).toEqual(new Map([["ws-4", 2]]));
    // Windows drive-relative rooted stored cwds mirror `expandUserPath` via `drivePrefix`.
    expect(
      await queryIds({
        archived: "include",
        cwd: { normalizedBase: "D:\\repo\\app", platform: "win32", drivePrefix: "d:" },
      }),
    ).toEqual(["r-posix-child", "r-posix-root"]);
    expect(
      await queryIds({
        archived: "include",
        cwd: { normalizedBase: "C:\\repo\\app", platform: "win32", drivePrefix: "d:" },
      }),
    ).toEqual([]);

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
      "r-win-unicode-child",
      "r-win-unicode-exact",
      "r-win-unicode-sibling",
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
      "r-win-unicode-child",
      "r-win-unicode-exact",
      "r-win-unicode-sibling",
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

    // Seed 6 rows with 4 requiring attention and mixed IDs (some decreasing across page boundaries).
    const fixtures: Array<Parameters<typeof makeRecord>[1] & { id: string }> = [
      {
        id: "z-06",
        title: "Title 01",
        createdAt: "2026-03-06T00:00:00.000Z",
        updatedAt: "2026-03-06T00:00:00.000Z",
        archivedAt: "2026-03-06T01:00:00.000Z",
        lastStatus: "running",
        requiresAttention: true,
        attentionReason: "permission",
        attentionTimestamp: "2026-03-06T02:00:00.000Z",
      },
      {
        id: "a-05",
        title: "Title 02",
        createdAt: "2026-03-05T00:00:00.000Z",
        updatedAt: "2026-03-05T00:00:00.000Z",
        archivedAt: "2026-03-05T01:00:00.000Z",
        lastStatus: "initializing",
        requiresAttention: true,
        attentionReason: "error",
        attentionTimestamp: "2026-03-05T02:00:00.000Z",
      },
      {
        id: "m-04",
        title: "Title 03",
        createdAt: "2026-03-04T00:00:00.000Z",
        updatedAt: "2026-03-04T00:00:00.000Z",
        archivedAt: "2026-03-04T01:00:00.000Z",
        lastStatus: "idle",
        requiresAttention: true,
        attentionReason: "finished",
        attentionTimestamp: "2026-03-04T02:00:00.000Z",
      },
      {
        id: "b-03",
        title: "Title 04",
        createdAt: "2026-03-03T00:00:00.000Z",
        updatedAt: "2026-03-03T00:00:00.000Z",
        archivedAt: "2026-03-03T01:00:00.000Z",
        lastStatus: "error",
        requiresAttention: true,
        attentionReason: "error",
        attentionTimestamp: "2026-03-03T02:00:00.000Z",
      },
      {
        id: "y-02",
        title: "Title 05",
        createdAt: "2026-03-02T00:00:00.000Z",
        updatedAt: "2026-03-02T00:00:00.000Z",
        archivedAt: "2026-03-02T01:00:00.000Z",
        lastStatus: "running",
      },
      {
        id: "c-01",
        title: "Title 06",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
        archivedAt: "2026-03-01T01:00:00.000Z",
        lastStatus: "idle",
      },
    ];
    for (const fixture of fixtures) {
      const { id, ...rest } = fixture;
      await storage.upsert(makeRecord(id, rest));
    }

    const cases: Array<{
      name: string;
      filter: AgentQueryFilter;
      order: AgentRowOrder;
      expectedIndex: string;
      expectedPage1: string[];
      expectedPage2: string[];
    }> = [
      {
        name: "created_at DESC",
        filter: { archived: "include" },
        order: { kind: "sort", specs: [{ key: "created_at", direction: "desc" }] },
        expectedIndex: "idx_agents_created",
        expectedPage1: ["z-06", "a-05"],
        expectedPage2: ["m-04", "b-03"],
      },
      {
        name: "updated_at DESC",
        filter: { archived: "include" },
        order: { kind: "sort", specs: [{ key: "updated_at", direction: "desc" }] },
        expectedIndex: "idx_agents_updated",
        expectedPage1: ["z-06", "a-05"],
        expectedPage2: ["m-04", "b-03"],
      },
      {
        name: "archived_at DESC (archived: only)",
        filter: { archived: "only" },
        order: { kind: "sort", specs: [{ key: "archived_at", direction: "desc" }] },
        expectedIndex: "idx_agents_archived",
        expectedPage1: ["z-06", "a-05"],
        expectedPage2: ["m-04", "b-03"],
      },
      {
        name: "title ASC",
        filter: { archived: "include" },
        order: { kind: "sort", specs: [{ key: "title", direction: "asc" }] },
        expectedIndex: "idx_agents_title_lower",
        expectedPage1: ["z-06", "a-05"],
        expectedPage2: ["m-04", "b-03"],
      },
      {
        name: "status_priority ASC",
        filter: { archived: "include" },
        order: { kind: "sort", specs: [{ key: "status_priority", direction: "asc" }] },
        expectedIndex: "idx_agents_status_priority",
        // perm (0): z-06; error (1): a-05, b-03; running (2): y-02
        expectedPage1: ["z-06", "a-05"],
        expectedPage2: ["b-03", "y-02"],
      },
      {
        name: "attention order",
        filter: { archived: "include" },
        order: { kind: "attention" },
        expectedIndex: "idx_agents_attention",
        // requiresAttention=true: running (z-06), init (a-05), idle (m-04), error (b-03)
        expectedPage1: ["z-06", "a-05"],
        expectedPage2: ["m-04", "b-03"],
      },
      {
        name: "attention order with requiresAttention=true",
        filter: { archived: "include", requiresAttention: true },
        order: { kind: "attention" },
        expectedIndex: "idx_agents_attention",
        expectedPage1: ["z-06", "a-05"],
        expectedPage2: ["m-04", "b-03"],
      },
      {
        name: "activity order",
        filter: { archived: "include" },
        order: { kind: "activity" },
        expectedIndex: "idx_agents_activity",
        expectedPage1: ["z-06", "a-05"],
        expectedPage2: ["m-04", "b-03"],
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
      expect(
        first.rows.map((r) => r.id),
        `${testCase.name} page 1 ids`,
      ).toEqual(testCase.expectedPage1);
      expect(first.endPosition, `${testCase.name} page 1 cursor`).not.toBeNull();
      expect(queries, `${testCase.name} page 1`).toHaveLength(1);
      for (const query of queries) {
        const plan = queryPlan(database, query).join("; ");
        expect(plan, `${testCase.name} page 1`).toContain(`USING INDEX ${testCase.expectedIndex}`);
        expect(plan, `${testCase.name} page 1`).not.toContain("TEMP B-TREE");
        expect(unindexedAgentsScans(queryPlan(database, query)), `${testCase.name} page 1`).toEqual(
          [],
        );
      }

      // Page 2 (keyset cursor seek — mandatory for every case)
      queries.length = 0;
      const second = await storage.queryRows({
        filter: testCase.filter,
        order: testCase.order,
        after: first.endPosition!,
        limit: 2,
      });
      expect(
        second.rows.map((r) => r.id),
        `${testCase.name} page 2 ids`,
      ).toEqual(testCase.expectedPage2);
      expect(queries.length, `${testCase.name} page 2 query count`).toBeGreaterThanOrEqual(1);
      for (const query of queries) {
        expect(query.sql).toMatch(/\bLIMIT\s+\?/i);
        expect(selectsRawRecordJsonColumn(query.sql)).toBe(false);
        const plan = queryPlan(database, query).join("; ");
        expect(plan, `${testCase.name} page 2`).toContain(`USING INDEX ${testCase.expectedIndex}`);
        expect(plan, `${testCase.name} page 2`).not.toContain("TEMP B-TREE");
        expect(unindexedAgentsScans(queryPlan(database, query)), `${testCase.name} page 2`).toEqual(
          [],
        );
      }
    }
  });

  test.each(["exclude", "only"] as const)(
    "keeps a single descending priority query for sparse archived=%s after ANALYZE",
    async (archived) => {
      const { database, storage, queries } = openObserved();
      const order: AgentRowOrder = {
        kind: "sort",
        specs: [{ key: "status_priority", direction: "desc" }],
      };
      for (let i = 0; i < 128; i++) {
        const isArchived = archived === "only" ? i < 2 : i >= 2;
        await storage.upsert(
          makeRecord(String(i), isArchived ? { archivedAt: "2026-03-10T00:00:00.000Z" } : {}),
        );
      }
      database.write((sql) => sql.exec("ANALYZE"));
      queries.length = 0;
      const page = await storage.queryRows({ filter: { archived }, order, limit: 20 });
      expect(page.rows.map((row) => row.id)).toEqual(["0", "1"]);
      expect(page.endPosition).toBeNull();
      assertBoundedPageQueries(queries, undefined);
    },
  );

  test("descending priority seeks visit at most five groups and reset the ID at each boundary", async () => {
    const { database, storage, queries } = openObserved();
    await storage.upsert(makeRecord("z"));
    await storage.upsert(makeRecord("y", { lastStatus: "initializing" }));
    await storage.upsert(makeRecord("x", { lastStatus: "running" }));
    await storage.upsert(makeRecord("b", { requiresAttention: true, attentionReason: "error" }));
    await storage.upsert(
      makeRecord("a", { requiresAttention: true, attentionReason: "permission" }),
    );

    const order: AgentRowOrder = {
      kind: "sort",
      specs: [{ key: "status_priority", direction: "desc" }],
    };
    const filter = { archived: "include" } as const;
    queries.length = 0;
    const page = await storage.queryRows({ filter, order, limit: 5 });
    expect(page.rows.map((row) => row.id)).toEqual(["z", "y", "x", "b", "a"]);
    expect(page.endPosition).toEqual({ values: [0], id: "a" });
    assertBoundedPageQueries(queries, undefined, "descending first page", 5);
    for (const query of queries) {
      expect(query.sql).toMatch(/\bORDER BY id ASC\b/i);
      expect(queryPlan(database, query).join("; ")).toContain(
        "USING INDEX idx_agents_status_priority",
      );
    }

    for (const [priority, expected] of [
      [5, ["z", "y"]],
      [4, ["y", "x"]],
      [2.5, ["x", "b"]],
      [0, []],
      [-1, []],
    ] as const) {
      queries.length = 0;
      const after = { values: [priority], id: "z" };
      const batch = await storage.queryRows({ filter, order, after, limit: 2 });
      expect(batch.rows.map((row) => row.id)).toEqual(expected);
      if (priority < 0) {
        expect(queries).toHaveLength(0);
      } else {
        assertBoundedPageQueries(queries, after, `descending after priority ${priority}`, 5);
      }
      for (const query of queries) {
        expect(queryPlan(database, query).join("; ")).not.toContain("TEMP B-TREE");
      }
    }

    for (const [requiresAttention, expected] of [
      [true, ["b", "a"]],
      [false, ["z", "y", "x"]],
    ] as const) {
      queries.length = 0;
      const batch = await storage.queryRows({
        filter: { ...filter, requiresAttention },
        order,
        limit: 6,
      });
      expect(batch.rows.map((row) => row.id)).toEqual(expected);
      expect(batch.endPosition).toBeNull();
      assertBoundedPageQueries(queries, undefined, `requiresAttention=${requiresAttention}`, 1);
      expect(queryPlan(database, queries[0]!).join("; ")).toContain(
        "USING INDEX idx_agents_attention",
      );
    }

    for (const [criteria, expected, maxQueries] of [
      [{ workspaceIds: ["ws-1"] }, ["z", "y", "x", "b", "a"], 1],
      [{ statuses: ["running"] }, ["x"], 5],
      [{ excludeIds: ["x"], statuses: ["running"] }, [], 5],
      [{ workspaceIds: [] }, [], 0],
    ] as const) {
      queries.length = 0;
      const batch = await storage.queryRows({
        filter: { ...filter, ...criteria },
        order,
        limit: 6,
      });
      expect(batch.rows.map((row) => row.id)).toEqual(expected);
      expect(batch.endPosition).toBeNull();
      if (maxQueries === 0) {
        expect(queries).toHaveLength(0);
      } else {
        assertBoundedPageQueries(queries, undefined, JSON.stringify(criteria), maxQueries);
      }
    }
  });

  test("deep keyset pages inside a large equal-priority or equal-attention group seek directly on all indexed keys without rescanning earlier rows", async () => {
    const dbFile = path.join(tmpDir, "deep-seek.db");
    const database = openDatabase(dbFile);
    const queries: RecordedQuery[] = [];
    const observed = new AgentStorage(storagePath, logger, {
      database: interceptDatabase(database, { onQuery: (query) => queries.push(query) }),
    });
    await observed.initialize();

    // Seed 2,000 idle agents sharing the exact same status_priority (4) and attention tuple (0, 2, ts).
    const timestamp = "2026-03-01T00:00:00.000Z";
    const totalRows = 2_000;
    database.write((sql) => {
      for (let i = 0; i < totalRows; i++) {
        const id = String(i).padStart(5, "0");
        const rec = makeRecord(id, {
          title: "Same",
          createdAt: timestamp,
          updatedAt: timestamp,
          lastStatus: "idle",
        });
        sql.run(
          "INSERT INTO agents (id, provider, cwd, workspace_id, title, last_status, internal, " +
            "background, owner_daemon_id, owner_execution_id, created_at, updated_at, " +
            "last_activity_at, last_user_message_at, archived_at, record_json) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          rec.id,
          rec.provider,
          rec.cwd,
          rec.workspaceId!,
          rec.title!,
          rec.lastStatus,
          0,
          0,
          null,
          null,
          rec.createdAt,
          rec.updatedAt,
          null,
          null,
          null,
          JSON.stringify(rec),
        );
      }
    });

    const expectedDeepIds = Array.from({ length: 20 }, (_, idx) =>
      String(1_901 + idx).padStart(5, "0"),
    );
    const timestampMs = Date.parse(timestamp);

    // 1. status_priority deep seek after ID 01900
    queries.length = 0;
    const spPage = await observed.queryRows({
      filter: { archived: "include" },
      order: { kind: "sort", specs: [{ key: "status_priority", direction: "asc" }] },
      after: { values: [4], id: "01900" },
      limit: 20,
    });
    expect(spPage.rows.map((r) => r.id)).toEqual(expectedDeepIds);
    expect(queries).toHaveLength(1);
    expect(queryPlan(database, queries[0]!).join("; ")).toContain(
      "SEARCH agents USING INDEX idx_agents_status_priority (<expr>=? AND id>?)",
    );

    // 2. attention deep seek after ID 01900
    queries.length = 0;
    const attnPage = await observed.queryRows({
      filter: { archived: "include" },
      order: { kind: "attention" },
      after: { values: [0, 2, timestampMs], id: "01900" },
      limit: 20,
    });
    expect(attnPage.rows.map((r) => r.id)).toEqual(expectedDeepIds);
    expect(queries).toHaveLength(1);
    expect(queryPlan(database, queries[0]!).join("; ")).toContain(
      "SEARCH agents USING INDEX idx_agents_attention (<expr>=? AND <expr>=? AND <expr>=? AND id>?)",
    );

    // 3. Measure actual SQLite row evaluations by replaying the recorded SQL statements on an
    // instrumented connection to prove work stays O(limit), not O(offset).
    const sqlite = process.getBuiltinModule("node:sqlite");
    const probeDb = new sqlite.DatabaseSync(dbFile);
    try {
      let visited = 0;
      probeDb.function("count_row", () => {
        visited++;
        return 1;
      });
      const descending: AgentRowOrder = {
        kind: "sort",
        specs: [{ key: "status_priority", direction: "desc" }],
      };
      for (const recorded of [
        {
          label: "status_priority DESC first page",
          order: descending,
          after: undefined,
          expected: Array.from({ length: 20 }, (_, idx) => String(idx).padStart(5, "0")),
        },
        {
          label: "status_priority DESC deep page",
          order: descending,
          after: { values: [4], id: "01900" },
        },
        {
          label: "status_priority",
          after: { values: [4], id: "01900" },
          order: {
            kind: "sort",
            specs: [{ key: "status_priority", direction: "asc" }],
          } as AgentRowOrder,
        },
        {
          label: "attention",
          after: { values: [0, 2, timestampMs], id: "01900" },
          order: { kind: "attention" } as AgentRowOrder,
        },
      ]) {
        queries.length = 0;
        await observed.queryRows({
          filter: { archived: "include" },
          order: recorded.order,
          after: recorded.after,
          limit: 20,
        });
        expect(queries).toHaveLength(1);
        const query = queries[0]!;
        expect(queryPlan(database, query).join("; ")).not.toContain("TEMP B-TREE");
        const instrumentedSql = query.sql.replace(" ORDER BY ", " AND count_row() = 1 ORDER BY ");
        visited = 0;
        const probeRows = probeDb.prepare(instrumentedSql).all(...query.params) as Array<{
          id: string;
        }>;
        expect(
          probeRows.map((r) => r.id),
          recorded.label,
        ).toEqual(recorded.expected ?? expectedDeepIds);
        expect(visited, `${recorded.label} SQLite row visits`).toBe(20);
      }
    } finally {
      probeDb.close();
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
      const indexNames = dbV3
        .read((sql) =>
          sql.all<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agents'",
          ),
        )
        .map((row) => row.name);
      expect(indexNames).not.toContain("idx_agents_history");
      expect(indexNames).toContain("idx_agents_updated");
      expect(indexNames).toContain("idx_agents_activity");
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
      expect(await idsBy({ kind: "activity" })).toEqual(["v1-row", "older-inserted"]);
    }
  });
});
