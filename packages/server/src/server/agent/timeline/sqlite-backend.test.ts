import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  sliceProjectedRowsAfter,
  sliceProjectedRowsBefore,
  type ProjectedTimelineRow,
} from "../timeline-projection.js";
import type { AgentTimelineItem } from "../agent-sdk-types.js";
import type { AgentTimelineFetchOptions } from "../agent-timeline-store-types.js";
import type { ProviderSubagentDescriptor } from "../provider-subagents/store.js";
import type { DaemonDatabase, ReadSql, WriteSql } from "../../database/index.js";
import type { PromptRowsPage } from "./internal/backend.js";
import { MemoryTimelineBackend } from "./internal/memory-backend.js";
import {
  FIND_DELIVERED_PROMPTS_SQL,
  FIND_DELIVERED_TOOL_CALLS_SQL,
  FIND_LAST_PROMPT_SQL,
  FIND_SUBMITTED_PROMPT_RECORD_SQL,
  ROWS_AFTER_SQL,
  ROWS_AFTER_UNBOUNDED_SQL,
  ROWS_BEFORE_SQL,
  ROWS_BEFORE_UNBOUNDED_SQL,
  SqliteTimelineBackend,
} from "./internal/sqlite-backend.js";
import { interceptDatabase, queryPlan, type RecordedQuery } from "../../test-utils/database.js";
import { nextTestDatabasePath } from "../../test-utils/test-database-path.js";
import {
  DeferredTimelineBackend,
  openTestTimelineDatabase,
  readAllBackendRows,
  readAllTimelineRows,
} from "./testing.js";
import {
  AgentTimeline,
  TimelineClosedError,
  createStoredAgentTimeline,
  type TimelineEntry,
  type TimelineScope,
} from "./index.js";

const scope: TimelineScope = { agentId: "agent" };
const TIMESTAMP = "2026-11-25T10:00:00.000Z";

function entry(item: AgentTimelineItem, fields: Omit<TimelineEntry, "item"> = {}): TimelineEntry {
  return { item, timestamp: TIMESTAMP, ...fields };
}

function tool(callId: string, status: "running" | "completed", label = callId): AgentTimelineItem {
  return {
    type: "tool_call",
    callId,
    name: "shell",
    status,
    error: null,
    detail: { type: "plain_text", label },
  };
}

function descriptor(id: string, toolCallId: string | null): ProviderSubagentDescriptor {
  return {
    id,
    parentAgentId: "agent",
    parentSubagentId: null,
    provider: "claude",
    title: null,
    description: null,
    status: "running",
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    toolCallId,
    cwd: null,
    subtitle: null,
  };
}

function seededRandom(seed: number): (bound: number) => number {
  let state = seed;
  return (bound) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 0x1_0000_0000) * bound);
  };
}

/** Every row of every timeline table, to compare stored state before and after a failed write. */
function dumpTables(database: DaemonDatabase): Record<string, unknown[]> {
  return database.read((sql) => {
    const tables = sql
      .all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'timeline_%' ORDER BY name",
      )
      .map((table) => table.name);
    return Object.fromEntries(tables.map((table) => [table, sql.all(`SELECT * FROM ${table}`)]));
  });
}

type ReadQueryObserver = (
  query: string,
  params: readonly unknown[],
  rows: readonly unknown[],
) => void;

/** Counts the rows the backend's queries return, to prove a read touches a bounded slice. */
class CountingDatabase implements DaemonDatabase {
  rowsRead = 0;

  constructor(
    private readonly inner: DaemonDatabase,
    private readonly onRead?: ReadQueryObserver,
  ) {}

  write<T>(fn: (sql: WriteSql) => T): T {
    return this.inner.write((sql) => fn({ ...this.counting(sql), run: sql.run, exec: sql.exec }));
  }

  read<T>(fn: (sql: ReadSql) => T): T {
    return this.inner.read((sql) => fn(this.counting(sql)));
  }

  close(): void {
    this.inner.close();
  }

  private counting(sql: ReadSql): ReadSql {
    const record = (query: string, params: readonly unknown[], rows: readonly unknown[]) => {
      this.rowsRead += rows.length;
      this.onRead?.(query, params, rows);
    };
    return {
      get: (query, ...params) => {
        const row = sql.get(query, ...params);
        if (row !== undefined) record(query, params, [row]);
        return row as never;
      },
      all: (query, ...params) => {
        const rows = sql.all(query, ...params);
        record(query, params, rows);
        return rows as never;
      },
      iterate: <T>(query: string, ...params: Parameters<ReadSql["get"]>[1][]) => {
        const rows = sql.iterate<T>(query, ...params);
        return {
          *[Symbol.iterator]() {
            for (const row of rows) {
              record(query, params, [row]);
              yield row;
            }
          },
        };
      },
    };
  }
}

describe("SQLite timeline backend against the memory backend", () => {
  it("stores the same history and serves the same pages on seeded randomized timelines", () => {
    const random = seededRandom(0x5eed_0001);
    const memory = new MemoryTimelineBackend();
    // Use an in-memory SQLite DB so 4,800 differential transactions do not contend on NTFS fsync;
    // file durability is covered separately in "SQLite timeline durability" below.
    const sqlite = new SqliteTimelineBackend(openTestTimelineDatabase(":memory:"));
    const backends = [memory, sqlite] as const;
    for (let scenario = 0; scenario < 40; scenario++) {
      const scenarioScope: TimelineScope = { agentId: `agent-${scenario}` };
      const seededScope: TimelineScope = { agentId: `seeded-${scenario}` };
      for (const backend of backends) backend.create(scenarioScope, { epoch: "e" });
      let turn = 0;
      for (let step = 0; step < 120; step++) {
        const roll = random(20);
        const identity = String(random(6));
        const text = `${scenario}-${step}`;
        if (roll === 0) {
          const prompts = memory.promptRows(scenarioScope);
          if (prompts.length > 0) {
            const retireFromSeq = prompts[random(prompts.length)].seqStart;
            const results = backends.map((backend) =>
              backend.retire(scenarioScope, { retireFromSeq, selectChildren: () => [] }),
            );
            expect(results[1]).toEqual(results[0]);
          }
          continue;
        }
        if (roll === 1) {
          const turnId = random(2) === 0 ? String(turn) : undefined;
          const metrics = [{ name: "tokens", value: step }] as never;
          const results = backends.map((backend) =>
            backend.stampTurnMetrics(
              scenarioScope,
              metrics,
              turnId === undefined ? {} : { turnId },
            ),
          );
          expect(results[1]).toEqual(results[0]);
          continue;
        }
        if (roll === 2) {
          const clientMessageId = `client-${random(step + 1)}`;
          const results = backends.map((backend) =>
            backend.attachProviderMessageId(scenarioScope, clientMessageId, `provider-${step}`),
          );
          expect(results[1]).toEqual(results[0]);
          continue;
        }
        if (step === 60 && scenario % 4 === 0) {
          const marker = entry({
            type: "provider_switch",
            fromProvider: "claude",
            toProvider: "codex",
            fromSessionId: null,
            toSessionId: null,
            context: { includedItems: 1, truncated: false, charCount: 1, budgetChars: 100 },
          });
          const results = backends.map((backend) => backend.append(scenarioScope, [marker]));
          expect(results[1]).toEqual(results[0]);
          continue;
        }
        if (random(8) === 0) turn += 1;
        const subagentStatuses = ["running", "completed", "failed", "canceled"] as const;
        const subagentStatus = subagentStatuses[random(subagentStatuses.length)]!;
        const items: AgentTimelineItem[] = [
          { type: "user_message", text, messageId: `m-${step}`, clientMessageId: `client-${step}` },
          { type: "user_message", text, messageId: `m-${step}` },
          { type: "assistant_message", text },
          { type: "assistant_message", text, messageId: identity },
          { type: "reasoning", text },
          { type: "notification", level: "info", message: text },
          tool(identity, random(2) === 0 ? "running" : "completed", text),
          {
            type: "tool_call",
            callId: `sub-${identity}`,
            name: "Sub-agent",
            status: subagentStatus,
            error: subagentStatus === "failed" ? { message: text } : null,
            detail: { type: "sub_agent", subAgentType: "Sub-agent", log: text, actions: [] },
          },
          {
            type: "plugin",
            id: identity,
            pluginId: "test",
            kind: "state",
            version: 1,
            data: { text },
          },
        ];
        const next = entry(items[random(items.length)], { turnId: String(turn) });
        const retired = backends.map((backend) => backend.isRetired(scenarioScope, next));
        expect(retired[1]).toBe(retired[0]);
        const results = backends.map((backend) => backend.append(scenarioScope, [next]));
        expect(results[1]).toEqual(results[0]);
      }
      expectSameHistory(memory, sqlite, scenarioScope);
      // Seeding from projected rows, as an import does, keeps both in step too.
      const rows = readAllBackendRows(memory, scenarioScope);
      for (const backend of backends) backend.create(seededScope, { rows, epoch: "e" });
      expectSameHistory(memory, sqlite, seededScope);
      // Every 5th scenario also exercises an all-retired tail on both backends.
      if (scenario % 5 === 0) {
        for (const backend of backends) {
          backend.retire(scenarioScope, { retireFromSeq: 1, selectChildren: () => [] });
        }
        expectSameHistory(memory, sqlite, scenarioScope);
      }
    }
  }, 15_000);
});

function expectSameHistory(
  memory: MemoryTimelineBackend,
  sqlite: SqliteTimelineBackend,
  target: TimelineScope = scope,
): void {
  expect(sqlite.head(target)).toEqual(memory.head(target));
  const memoryRows = readAllBackendRows(memory, target);
  expect(readAllBackendRows(sqlite, target)).toEqual(memoryRows);
  expect(sqlite.retiredRows(target)).toEqual(memory.retiredRows(target));
  expect(sqlite.promptRows(target)).toEqual(memory.promptRows(target));
  expect(sqlite.lastItem(target)).toEqual(memory.lastItem(target));
  expect(sqlite.lastAssistantMessage(target)).toEqual(memory.lastAssistantMessage(target));
  for (const turnId of new Set(memoryRows.map((row) => row.turnId))) {
    expect(sqlite.lastAssistantMessage(target, turnId)).toEqual(
      memory.lastAssistantMessage(target, turnId),
    );
  }
  const maxSeq = memory.head(target)!.seq;
  for (const cursorSeq of [undefined, Math.floor(maxSeq / 2)]) {
    expect(sqlite.rowsBefore(target, { beforeSeq: cursorSeq, limit: 5 })).toEqual(
      memory.rowsBefore(target, { beforeSeq: cursorSeq, limit: 5 }),
    );
    expect(sqlite.rowsAfter(target, { afterSeq: cursorSeq, limit: 5 })).toEqual(
      memory.rowsAfter(target, { afterSeq: cursorSeq, limit: 5 }),
    );
  }
  const cursors = [
    { epoch: "e", seq: 0 },
    { epoch: "e", seq: 1 },
    { epoch: "e", seq: Math.floor(maxSeq / 2) },
    { epoch: "e", seq: maxSeq },
    { epoch: "e", seq: maxSeq + 5 },
    { epoch: "stale", seq: maxSeq },
  ];
  const modes: AgentTimelineFetchOptions[] = [
    { direction: "tail", wholeTurns: false },
    { direction: "tail", wholeTurns: true },
    { direction: "before", wholeTurns: false },
    { direction: "before", wholeTurns: true },
    { direction: "before", wholeTurns: true, mergeWindow: true },
    { direction: "after", wholeTurns: false },
    { direction: "after", wholeTurns: true },
  ];
  for (const mode of modes) {
    for (const limit of [0, 1, 3, 10]) {
      for (const cursor of cursors) {
        expectSamePage({ ...mode, limit, cursor });
      }
    }
  }
  // Only backward legacy pages read a store differently: they look up the span a page start is in.
  for (const limit of [1, 3]) {
    expectSamePage({ direction: "tail", limit, legacyPages: true });
    expectSamePage({ direction: "tail", limit, wholeTurns: true, legacyPages: true });
    for (const seq of [Math.floor(maxSeq / 2), maxSeq]) {
      const cursor = { epoch: "e", seq };
      expectSamePage({ direction: "before", cursor, limit, wholeTurns: true, legacyPages: true });
    }
  }

  function expectSamePage(options: AgentTimelineFetchOptions): void {
    expect({ options, page: sqlite.fetch(target, options) }).toEqual({
      options,
      page: memory.fetch(target, options),
    });
  }
}

describe("SQLite timeline durability", () => {
  it("keeps rows, turns, metrics, provider ids, rewinds, and children across a restart", async () => {
    const file = nextTestDatabasePath();
    let database = openTestTimelineDatabase(file);
    let timeline = new AgentTimeline(new SqliteTimelineBackend(database));
    await timeline.create(scope, { epoch: "e" });
    await timeline.ingest(
      scope,
      entry(
        { type: "user_message", text: "first", messageId: "m1", clientMessageId: "c1" },
        { turnId: "t1" },
      ),
    );
    await timeline.attachProviderMessageId(scope, "c1", "p1");
    await timeline.append(scope, [
      entry({ type: "assistant_message", text: "Hel" }, { turnId: "t1" }),
      entry({ type: "assistant_message", text: "lo" }, { turnId: "t1" }),
      entry(tool("spawn", "running"), { turnId: "t1" }),
    ]);
    await timeline.stampTurnMetrics(scope, [{ name: "tokens", value: 3 }] as never, {
      turnId: "t1",
    });
    await timeline.append(scope, [
      entry({ type: "user_message", text: "second", messageId: "m2" }, { turnId: "t2" }),
      entry({ type: "assistant_message", text: "Done" }, { turnId: "t2" }),
    ]);
    const child: TimelineScope = { agentId: "agent", subagentId: "child" };
    await timeline.recordChild(child, () => descriptor("child", "spawn"));
    await timeline.recordChildEntries(child, [entry({ type: "assistant_message", text: "kid" })]);
    const intent = await timeline.beginRewind(scope, "m1");
    await timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });
    const rowsBefore = await readAllTimelineRows(timeline, scope);
    const headBefore = await timeline.describe(scope);
    await timeline.close();
    database.close();

    database = openTestTimelineDatabase(file);
    timeline = new AgentTimeline(new SqliteTimelineBackend(database));
    expect(await timeline.describe(scope)).toEqual(headBefore);
    expect(headBefore?.rewind).toMatchObject({ id: intent.id, cut: { kind: "at_target" } });
    const rowsAfter = await readAllTimelineRows(timeline, scope);
    expect(rowsAfter).toEqual(rowsBefore);
    expect(rowsAfter.map((row) => row.turnId)).toEqual(["t1", "t1", "t1", "t2", "t2"]);
    expect(rowsAfter[0].providerMessageId).toBe("p1");
    expect(rowsAfter[1]).toMatchObject({
      item: { text: "Hello" },
      turnMetrics: [{ name: "tokens", value: 3 }],
    });
    // Turn ids survive, so a whole-turns tail still stops at the last turn (#10030).
    const lastTurn = await timeline.fetch(scope, { direction: "tail", limit: 1, wholeTurns: true });
    expect(lastTurn.rows.map((row) => row.turnId)).toEqual(["t2", "t2"]);
    expect(await timeline.listChildren("agent")).toEqual([
      { subagentId: "child", descriptor: descriptor("child", "spawn"), retired: false },
    ]);
    expect((await readAllTimelineRows(timeline, child)).map((row) => row.item)).toEqual([
      { type: "assistant_message", text: "kid" },
    ]);

    // The rewind opened before the restart completes after it.
    const completion = await timeline.completeRewind(scope, intent.id);
    expect(completion).toMatchObject({ kind: "retired", retiredChildIds: ["child"] });
    await timeline.close();
    database.close();

    database = openTestTimelineDatabase(file);
    const backend = new SqliteTimelineBackend(database);
    timeline = new AgentTimeline(backend);
    expect(await readAllTimelineRows(timeline, scope)).toEqual([]);
    expect(backend.retiredRows(scope)).toEqual(rowsBefore);
    expect(await timeline.describe(scope)).toMatchObject({ retirementCount: 1, rewind: null });
    expect(await timeline.listChildren("agent")).toMatchObject([
      { subagentId: "child", retired: true },
    ]);
    // Late output of a retired tool call is still dropped.
    expect(await timeline.ingest(scope, entry(tool("spawn", "completed")))).toEqual({
      kind: "dropped",
    });
    const tail = await timeline.fetch(scope, { direction: "tail" });
    expect(tail.retirements).toEqual([{ seq: 7, retireFromSeq: 1 }]);
    await timeline.close();
    database.close();
  });

  it("opens with no child running, since the runtimes that ran them ended with the last daemon", async () => {
    const file = nextTestDatabasePath();
    let database = openTestTimelineDatabase(file);
    let timeline = createStoredAgentTimeline(database);
    const children = [
      { agentId: "agent", subagentId: "cut-off", status: "running" },
      { agentId: "agent", subagentId: "finished", status: "completed" },
      { agentId: "other", subagentId: "cut-off", status: "running" },
    ] as const;
    const [cutOff, finished, otherCutOff] = children;
    const stored = ({ agentId, subagentId, status }: (typeof children)[number]) => ({
      ...descriptor(subagentId, null),
      parentAgentId: agentId,
      status,
    });
    for (const child of children) await timeline.recordChild(child, () => stored(child));
    // The daemon crashes here: nothing ends the children before the database is opened again.
    await timeline.close();
    database.close();

    database = openTestTimelineDatabase(file);
    timeline = createStoredAgentTimeline(database);
    const read = async ({ agentId, subagentId }: TimelineScope & { subagentId: string }) =>
      (await timeline.listChildren(agentId, new Set([subagentId])))[0]?.descriptor;
    expect(await read(cutOff)).toEqual({ ...stored(cutOff), status: "canceled" });
    expect(await read(finished)).toEqual(stored(finished));
    expect(await read(otherCutOff)).toEqual({ ...stored(otherCutOff), status: "canceled" });

    // A child its provider reports again is running again.
    await timeline.recordChild(cutOff, (previous) => ({ ...previous!, status: "running" }));
    expect((await read(cutOff))?.status).toBe("running");
    await timeline.close();
    database.close();
  });

  it("finishes queued writes on close, then refuses new ones", async () => {
    const file = nextTestDatabasePath();
    let database = openTestTimelineDatabase(file);
    const timeline = new AgentTimeline(
      new DeferredTimelineBackend(new SqliteTimelineBackend(database)),
    );
    await timeline.create(scope, { epoch: "e" });
    const writes = ["a", "b", "c"].map((text) =>
      timeline.append(scope, [entry({ type: "user_message", text })]),
    );
    await timeline.close();
    await expect(
      timeline.append(scope, [entry({ type: "user_message", text: "late" })]),
    ).rejects.toBeInstanceOf(TimelineClosedError);
    // Nothing is left to wait for, so code that orders itself behind the timeline still runs.
    await expect(timeline.settled(scope)).resolves.toBeUndefined();
    await Promise.all(writes);
    database.close();

    database = openTestTimelineDatabase(file);
    const rows = readAllBackendRows(new SqliteTimelineBackend(database), scope);
    expect(rows.map((row) => row.item)).toMatchObject([
      { text: "a" },
      { text: "b" },
      { text: "c" },
    ]);
    database.close();
  });
});

describe("SQLite timeline write failures", () => {
  function failOn(database: DaemonDatabase, table: string): void {
    database.write((sql) =>
      sql.exec(
        `CREATE TRIGGER fail_${table} BEFORE INSERT ON ${table} ` +
          "BEGIN SELECT RAISE(ABORT, 'disk full'); END",
      ),
    );
  }

  it("leaves no part of a failed append", () => {
    const database = openTestTimelineDatabase();
    const backend = new SqliteTimelineBackend(database);
    backend.create(scope, { epoch: "e" });
    backend.append(scope, [entry({ type: "user_message", text: "kept" })]);
    const before = dumpTables(database);
    failOn(database, "timeline_text");
    // The prompt is written before the reply's text fails.
    expect(() =>
      backend.append(scope, [
        entry({ type: "user_message", text: "lost" }),
        entry({ type: "assistant_message", text: "lost" }),
      ]),
    ).toThrow(/disk full/);
    expect(dumpTables(database)).toEqual(before);
    expect(backend.head(scope)).toMatchObject({ seq: 1, size: 1 });
    database.close();
  });

  it("leaves no part of a failed retirement", () => {
    const database = openTestTimelineDatabase();
    const backend = new SqliteTimelineBackend(database);
    backend.create(scope, { epoch: "e" });
    backend.append(scope, [
      entry({ type: "user_message", text: "one", messageId: "m1" }, { turnId: "t1" }),
      entry(tool("call", "running"), { turnId: "t1" }),
    ]);
    backend.setChild({ agentId: "agent", subagentId: "child" }, descriptor("child", "call"));
    backend.setRewind(scope, { id: "r", messageId: "m1", targetSeq: 1 });
    const before = dumpTables(database);
    failOn(database, "timeline_retirements");
    // Rows, keys, ranges, and the child are written before the retirement fails.
    expect(() =>
      backend.retire(scope, { retireFromSeq: 1, selectChildren: () => ["child"] }),
    ).toThrow(/disk full/);
    expect(dumpTables(database)).toEqual(before);
    expect(backend.isRetired(scope, entry(tool("call", "completed")))).toBe(false);
    database.close();
  });
});

describe("SQLite timeline reads", () => {
  function longHistory(): { database: CountingDatabase; backend: SqliteTimelineBackend } {
    const database = new CountingDatabase(openTestTimelineDatabase());
    const backend = new SqliteTimelineBackend(database);
    backend.create(scope, { epoch: "e" });
    for (let batch = 0; batch < 50; batch++) {
      const entries: TimelineEntry[] = [];
      for (let index = 0; index < 10; index++) {
        const turnId = `t${batch * 10 + index}`;
        entries.push(
          entry({ type: "user_message", text: turnId, messageId: turnId }, { turnId }),
          entry(tool(`${turnId}-call`, "completed"), { turnId }),
          entry({ type: "assistant_message", text: "a" }, { turnId }),
          entry({ type: "assistant_message", text: "b" }, { turnId }),
        );
      }
      backend.append(scope, entries);
    }
    return { database, backend };
  }

  it("reads a bounded slice of a long history for a page", () => {
    const { database, backend } = longHistory();
    expect(backend.head(scope)).toMatchObject({ seq: 2000, size: 1500 });
    const pages: AgentTimelineFetchOptions[] = [
      { direction: "tail", limit: 20 },
      { direction: "tail", limit: 20, wholeTurns: true },
      { direction: "before", limit: 20, cursor: { epoch: "e", seq: 1000 } },
      { direction: "before", limit: 20, cursor: { epoch: "e", seq: 1000 }, wholeTurns: true },
      { direction: "after", limit: 20, cursor: { epoch: "e", seq: 1000 } },
    ];
    for (const options of pages) {
      database.rowsRead = 0;
      expect(backend.fetch(scope, options).rows.length).toBeGreaterThanOrEqual(20);
      expect(database.rowsRead, JSON.stringify(options)).toBeLessThan(150);
    }
    // The chat outline lists every prompt; it reads none of the 1,000 other rows.
    database.rowsRead = 0;
    expect(backend.promptRows(scope)).toHaveLength(500);
    expect(database.rowsRead).toBeLessThanOrEqual(501);
    for (const read of [
      () => backend.head(scope),
      () => backend.lastItem(scope),
      () => backend.lastAssistantMessage(scope),
      () => backend.isRetired(scope, entry(tool("t3-call", "completed"))),
      () => backend.findSubmittedPrompt(scope, "absent"),
      () => backend.stampTurnMetrics(scope, [], { turnId: "t499" }),
    ]) {
      database.rowsRead = 0;
      read();
      expect(database.rowsRead).toBeLessThan(20);
    }
    database.close();
  });

  it("reads only the delivery rows asked for and the newest prompt", () => {
    const { database, backend } = longHistory();
    database.rowsRead = 0;

    const evidence = backend.findDeliveryEvidence(scope, {
      messageIds: ["t3"],
      callIds: ["t400-call"],
    });

    expect(evidence.matches).toHaveLength(2);
    expect(evidence.lastPrompt).toMatchObject({ messageId: "t499" });
    // One scope record, two matches and one prompt reach JavaScript, out of 1,500 rows. The count
    // does not include the rows SQLite visits to find them.
    expect(database.rowsRead).toBeLessThan(5);
    database.close();
  });

  it.each([
    ["prompts", FIND_DELIVERED_PROMPTS_SQL],
    ["tool calls", FIND_DELIVERED_TOOL_CALLS_SQL],
    ["the newest prompt", FIND_LAST_PROMPT_SQL],
  ])("looks up %s by row type", (_, statement) => {
    const database = openTestTimelineDatabase();
    void new SqliteTimelineBackend(database);
    const parameters = statement.match(/\?/g)!.map(() => "[]");

    const plan = database.read((sql) =>
      sql.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${statement}`, ...parameters),
    );

    // The search itself has to be narrowed by row type; naming an index does not show that it is.
    const searches = plan.map((row) => row.detail).filter((step) => /\btimeline_rows\b/.test(step));
    expect(searches).toEqual([expect.stringContaining("(scope_id=? AND item_type=?")]);
    database.close();
  });

  it("looks for a turn's reply only between that turn's own rows", () => {
    const database = openTestTimelineDatabase();
    const queries: RecordedQuery[] = [];
    const backend = new SqliteTimelineBackend(
      interceptDatabase(database, { onQuery: (query) => queries.push(query) }),
    );
    backend.create(scope, { epoch: "e" });
    backend.append(scope, [
      entry({ type: "assistant_message", text: "Earlier reply" }, { turnId: "earlier" }),
      entry(tool("call", "completed"), { turnId: "silent" }),
    ]);
    queries.length = 0;

    expect(backend.lastAssistantMessage(scope, "silent")).toBeNull();

    // Without the lower bound, a turn that has no reply visits every reply in the chat.
    const plan = queries
      .filter(({ params }) => params.includes("silent"))
      .flatMap((query) => queryPlan(database, query))
      .filter((step) => /\btimeline_rows\b/.test(step));
    expect(plan).toEqual([
      expect.stringContaining("(scope_id=? AND item_type=? AND seq_start>? AND seq_start<?)"),
      expect.stringContaining("(scope_id=? AND turn_id=?)"),
      expect.stringContaining("(scope_id=? AND turn_id=?)"),
    ]);
    database.close();
  });

  it("finds a turn's newest active reply among overlapping and retired turns", () => {
    const database = openTestTimelineDatabase();
    const memory = new MemoryTimelineBackend();
    const sqlite = new SqliteTimelineBackend(database);
    for (const backend of [memory, sqlite]) {
      backend.create(scope, { epoch: "e" });
      backend.append(scope, [
        entry({ type: "assistant_message", text: "a1" }, { turnId: "a" }),
        entry(tool("b1", "completed"), { turnId: "b" }),
        entry({ type: "assistant_message", text: "a2" }, { turnId: "a" }),
        entry(tool("a3", "completed"), { turnId: "a" }),
        entry({ type: "assistant_message", text: "c1" }, { turnId: "c" }),
        entry(tool("b2", "completed"), { turnId: "b" }),
        entry({ type: "user_message", text: "again", messageId: "m" }, { turnId: "d" }),
        entry({ type: "assistant_message", text: "d1" }, { turnId: "d" }),
      ]);
      const replies = () =>
        ["a", "b", "c", "d", "absent"].map((turn) => backend.lastAssistantMessage(scope, turn));
      expect(replies()).toEqual(["a2", null, "c1", "d1", null]);
      backend.retire(scope, { retireFromSeq: 7, selectChildren: () => [] });
      expect(replies()).toEqual(["a2", null, "c1", null, null]);
    }
    database.close();
  });

  it("writes a streamed chunk without rewriting the message's earlier text", () => {
    const database = openTestTimelineDatabase();
    const backend = new SqliteTimelineBackend(database);
    backend.create(scope, { epoch: "e" });
    const storedRowSize = () =>
      database.read(
        (sql) => sql.get<{ size: number }>("SELECT length(row) AS size FROM timeline_rows")!.size,
      );
    for (let chunk = 0; chunk < 100; chunk++) {
      backend.append(scope, [entry({ type: "assistant_message", text: "x".repeat(1000) })]);
    }
    // The row holds only its metadata; the 100,000 characters of text are chunks beside it.
    expect(storedRowSize()).toBeLessThan(300);
    expect(backend.lastAssistantMessage(scope)).toHaveLength(100_000);
    database.close();
  });

  it("reads back streamed text exactly, including a NUL and a pair split across chunks", () => {
    const file = nextTestDatabasePath();
    const chunks = ["before\0after ", "\ud83d", "\ude00 end"];
    const writer = openTestTimelineDatabase(file);
    const written = new SqliteTimelineBackend(writer);
    written.create(scope, { epoch: "e" });
    for (const text of chunks) {
      written.append(scope, [entry({ type: "assistant_message", text })]);
    }
    writer.close();

    const reopened = new SqliteTimelineBackend(openTestTimelineDatabase(file));
    expect(readAllBackendRows(reopened, scope).map((row) => row.item)).toEqual([
      { type: "assistant_message", text: chunks.join("") },
    ]);
  });

  it("reads the chat outline's prompts and cursor without a tool's interleaved rows", async () => {
    const database = new CountingDatabase(openTestTimelineDatabase());
    const timeline = new AgentTimeline(new SqliteTimelineBackend(database));
    await timeline.create(scope, { epoch: "e" });
    // The tool row spans everything between its start and its update, so a one-row tail page
    // covers all 200 tool rows in between.
    const entries: TimelineEntry[] = [
      entry({ type: "user_message", text: "run it", messageId: "p1" }),
      entry(tool("long", "running")),
    ];
    for (let index = 0; index < 200; index++) entries.push(entry(tool(`t${index}`, "completed")));
    entries.push(entry(tool("long", "completed")));
    await timeline.append(scope, entries);

    database.rowsRead = 0;
    const outline = await timeline.readPrompts(scope);
    expect(outline.head).toMatchObject({ epoch: "e", retirementCount: 0 });
    expect(outline.rows.map((row) => row.item)).toEqual([entries[0]!.item]);
    expect(database.rowsRead).toBeLessThan(5);
    await timeline.close();
    database.close();
  });

  it("answers another chat between two batches of a long chat's prompts", async () => {
    const steps: Array<
      { kind: "read"; count: number } | "other chat" | { kind: "list"; count: number }
    > = [];
    class RecordingBackend extends SqliteTimelineBackend {
      override promptRows(target: TimelineScope, page?: PromptRowsPage) {
        const rows = super.promptRows(target, page);
        steps.push({ kind: "read", count: rows.length });
        return rows;
      }
    }
    const timeline = new AgentTimeline(new RecordingBackend(openTestTimelineDatabase()));
    const other: TimelineScope = { agentId: "other" };
    await timeline.create(scope, { epoch: "e" });
    await timeline.create(other, { epoch: "e" });
    await timeline.append(
      scope,
      Array.from({ length: 150 }, (_, index) =>
        entry({ type: "user_message", text: `Prompt ${index}`, messageId: `m${index}` }),
      ),
    );

    const listed = timeline
      .readPrompts(scope)
      .then(({ rows }) => steps.push({ kind: "list", count: rows.length }));
    await setImmediate();
    await timeline.describe(other);
    steps.push("other chat");
    await listed;

    const otherIndex = steps.indexOf("other chat");
    expect(otherIndex).toBeGreaterThan(0);
    const countsOf = (entries: typeof steps) =>
      entries.map((step) => {
        expect(typeof step === "object" && step.kind === "read").toBe(true);
        return typeof step === "object" ? step.count : -1;
      });
    const beforeCounts = countsOf(steps.slice(0, otherIndex));
    const afterCounts = countsOf(steps.slice(otherIndex + 1, -1));
    const allCounts = [...beforeCounts, ...afterCounts];
    expect(beforeCounts.some((count) => count > 0)).toBe(true);
    expect(afterCounts.some((count) => count > 0)).toBe(true);
    expect(allCounts.slice(0, -1).every((count) => count > 0 && count < 150)).toBe(true);
    expect(allCounts.at(-1)).toBeGreaterThanOrEqual(0);
    expect(allCounts.at(-1)).toBeLessThan(150);
    expect(allCounts.reduce((sum, count) => sum + count, 0)).toBe(150);
    expect(steps.at(-1)).toEqual({ kind: "list", count: 150 });
    await timeline.close();
  });

  it("uses timeline_rows_client_message in EXPLAIN QUERY PLAN for FIND_SUBMITTED_PROMPT_RECORD_SQL", () => {
    const database = openTestTimelineDatabase();
    void new SqliteTimelineBackend(database);
    const plan = database.read((sql) =>
      sql.all<{ detail: string }>(
        `EXPLAIN QUERY PLAN ${FIND_SUBMITTED_PROMPT_RECORD_SQL}`,
        1,
        "m1",
      ),
    );
    const details = plan.map((row) => row.detail).join("\n");
    expect(details).toContain("timeline_rows_client_message");
    expect(details).not.toContain("timeline_rows_active");
    database.close();
  });

  it("finds active submitted prompt records by client_message_id, ignores retired rows, and isolates scopes", () => {
    const database = openTestTimelineDatabase();
    const backend = new SqliteTimelineBackend(database);
    const otherScope: TimelineScope = { agentId: "other-agent" };
    backend.create(scope, { epoch: "e" });
    backend.create(otherScope, { epoch: "e" });

    // No match yet.
    expect(backend.findSubmittedPrompt(scope, "c1")).toBeNull();

    backend.append(scope, [
      entry({ type: "user_message", text: "first", messageId: "m1", clientMessageId: "c1" }),
      entry({ type: "user_message", text: "second", messageId: "m2", clientMessageId: "c1" }),
    ]);
    backend.append(otherScope, [
      entry({ type: "user_message", text: "other", messageId: "m-other", clientMessageId: "c1" }),
    ]);

    // Earliest active row in scope is matched.
    const matched = backend.findSubmittedPrompt(scope, "c1");
    expect(matched?.item).toEqual({
      type: "user_message",
      text: "first",
      messageId: "m1",
      clientMessageId: "c1",
    });

    // Other scope is unaffected.
    const otherMatched = backend.findSubmittedPrompt(otherScope, "c1");
    expect(otherMatched?.item).toEqual({
      type: "user_message",
      text: "other",
      messageId: "m-other",
      clientMessageId: "c1",
    });

    // Retire all rows in scope, then verify no active match exists.
    database.write((sql) => sql.run("UPDATE timeline_rows SET retired_by = 1"));
    expect(backend.findSubmittedPrompt(scope, "c1")).toBeNull();

    database.close();
  });
});

describe("timeline write byte bounds", () => {
  it("bounds 5 MB providerPromptText on ingest and attachProviderMessageId in SQLite and Memory", async () => {
    const database = openTestTimelineDatabase();
    const sqlite = new SqliteTimelineBackend(database);
    const memory = new MemoryTimelineBackend();
    const hugePrompt = "p".repeat(5 * 1024 * 1024);

    for (const backend of [memory, sqlite]) {
      const timeline = new AgentTimeline(backend);
      await timeline.create(scope, { epoch: "e" });
      await timeline.ingest(
        scope,
        entry(
          { type: "user_message", text: "short", messageId: "m1" },
          { providerPromptText: hugePrompt },
        ),
      );
      await timeline.ingest(
        scope,
        entry({ type: "user_message", text: "short", messageId: "m2", clientMessageId: "c2" }),
      );
      await timeline.attachProviderMessageId(scope, "c2", "p2", {
        providerPromptText: hugePrompt,
      });

      const rows = await readAllTimelineRows(timeline, scope);
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(
          Buffer.byteLength(JSON.stringify(row.providerPromptText), "utf8"),
        ).toBeLessThanOrEqual(256 * 1024);
        expect(row.providerPromptText?.startsWith("p")).toBe(true);
      }
      await timeline.close();
    }

    const storedRows = database.read((sql) =>
      sql.all<{ bytes: number }>("SELECT octet_length(row) AS bytes FROM timeline_rows"),
    );
    expect(storedRows).toHaveLength(2);
    for (const stored of storedRows) {
      expect(stored.bytes).toBeLessThanOrEqual(256 * 1024 + 1024);
    }
    database.close();
  });

  it.each(["assistant_message", "reasoning"] as const)(
    "bounds 10,000 x 1 KB streamed %s chunks at write time in SQLite and Memory",
    async (itemType) => {
      const database = openTestTimelineDatabase();
      const sqlite = new SqliteTimelineBackend(database);
      const memory = new MemoryTimelineBackend();
      const chunk = "a".repeat(1024);
      const totalChunks = 10_000;

      for (const backend of [memory, sqlite]) {
        const timeline = new AgentTimeline(backend);
        await timeline.create(scope, { epoch: "e" });
        const entries = Array.from({ length: totalChunks }, () =>
          entry({ type: itemType, text: chunk }),
        );
        await timeline.append(scope, entries);
        await timeline.close();
      }

      const stored = database.read((sql) =>
        sql.get<{ count: number; contentBytes: number }>(
          "SELECT COUNT(*) AS count, COALESCE(SUM(octet_length(text_json) - 2), 0) AS contentBytes FROM timeline_text",
        ),
      )!;
      expect(stored.contentBytes).toBeLessThanOrEqual(256 * 1024);
      expect(stored.count).toBeLessThan(1_000);

      const sqliteRows = readAllBackendRows(sqlite, scope);
      const memoryRows = readAllBackendRows(memory, scope);
      expect(sqliteRows).toEqual(memoryRows);
      expect(sqliteRows).toHaveLength(1);
      expect(sqliteRows[0]!.seqEnd).toBe(totalChunks);
      expect(Buffer.byteLength(JSON.stringify(sqliteRows[0]!.item), "utf8")).toBeLessThanOrEqual(
        256 * 1024,
      );
      const text = sqliteRows[0]!.item.type === itemType ? sqliteRows[0]!.item.text : "";
      expect(text.startsWith(chunk)).toBe(true);
      expect(text.endsWith("…[truncated]")).toBe(true);
      database.close();
    },
  );

  it("bounds streamed CJK, control-char, and notification-interrupted assistant chunks", async () => {
    const database = openTestTimelineDatabase();
    const sqlite = new SqliteTimelineBackend(database);
    const memory = new MemoryTimelineBackend();

    for (const backend of [memory, sqlite]) {
      const timeline = new AgentTimeline(backend);
      await timeline.create(scope, { epoch: "e" });
      for (let i = 0; i < 400; i += 1) {
        await timeline.append(scope, [
          entry({ type: "assistant_message", messageId: "m-cjk", text: "中".repeat(500) }),
          entry({ type: "notification", level: "info", message: "note" }),
        ]);
      }
      await timeline.append(scope, [
        entry({ type: "user_message", text: "next", messageId: "u2" }),
      ]);
      for (let i = 0; i < 200; i += 1) {
        await timeline.append(scope, [entry({ type: "reasoning", text: "\u0000".repeat(500) })]);
      }
      await timeline.close();
    }

    const stored = database.read((sql) =>
      sql.all<{ seq_start: number; contentBytes: number }>(
        "SELECT seq_start, SUM(octet_length(text_json) - 2) AS contentBytes FROM timeline_text GROUP BY seq_start ORDER BY seq_start",
      ),
    );
    expect(stored).toHaveLength(2);
    for (const row of stored) {
      expect(row.contentBytes).toBeLessThanOrEqual(256 * 1024);
    }

    const sqliteRows = readAllBackendRows(sqlite, scope);
    const memoryRows = readAllBackendRows(memory, scope);
    expect(sqliteRows).toEqual(memoryRows);
    const assistant = sqliteRows.find((row) => row.item.type === "assistant_message");
    const reasoning = sqliteRows.find((row) => row.item.type === "reasoning");
    expect(
      assistant?.item.type === "assistant_message" &&
        assistant.item.text.startsWith("中".repeat(500)),
    ).toBe(true);
    expect(
      assistant?.item.type === "assistant_message" && assistant.item.text.endsWith("…[truncated]"),
    ).toBe(true);
    expect(
      reasoning?.item.type === "reasoning" && reasoning.item.text.startsWith("\u0000".repeat(500)),
    ).toBe(true);
    expect(
      reasoning?.item.type === "reasoning" && reasoning.item.text.endsWith("…[truncated]"),
    ).toBe(true);
    database.close();
  });

  it("reconciles identical 5 MiB prompts through a later turn", async () => {
    const database = openTestTimelineDatabase();
    const sqlite = new SqliteTimelineBackend(database);
    const memory = new MemoryTimelineBackend();
    const hugePrompt = "p".repeat(5 * 1024 * 1024);

    for (const backend of [memory, sqlite]) {
      const timeline = new AgentTimeline(backend);
      await timeline.create(scope, { epoch: "e" });
      await timeline.ingest(
        scope,
        entry({ type: "user_message", text: hugePrompt, messageId: "c1", clientMessageId: "c1" }),
      );
      await timeline.attachProviderMessageId(scope, "c1", "p1", {
        providerPromptText: hugePrompt,
      });
      await timeline.append(scope, [entry({ type: "assistant_message", text: "Done" })]);

      const reconciled = await timeline.reconcileProviderHistory(scope, [
        entry({ type: "user_message", text: hugePrompt, messageId: "p1" }),
        entry({ type: "assistant_message", text: "Done" }),
        entry({ type: "user_message", text: "follow-up", messageId: "p2" }),
        entry({ type: "assistant_message", text: "Next" }),
      ]);
      expect(reconciled.kind).toBe("appended");
      const rows = await readAllTimelineRows(timeline, scope);
      expect(rows.at(-1)?.item).toEqual({ type: "assistant_message", text: "Next" });
      await timeline.close();
    }
    database.close();
  });

  it("bounds merged tool-call updates in both Memory and SQLite", async () => {
    const database = openTestTimelineDatabase();
    const sqlite = new SqliteTimelineBackend(database);
    const memory = new MemoryTimelineBackend();

    for (const backend of [memory, sqlite]) {
      const timeline = new AgentTimeline(backend);
      await timeline.create(scope, { epoch: "e" });
      await timeline.append(scope, [
        entry({
          type: "tool_call",
          callId: "call-1",
          name: "shell",
          status: "running",
          error: null,
          detail: { type: "shell", command: "ls", output: "" },
          metadata: { first: "a".repeat(40_000) },
        }),
        entry({
          type: "tool_call",
          callId: "call-1",
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "shell", command: "ls", output: "" },
          metadata: { second: "b".repeat(40_000) },
        }),
      ]);
      const rows = await readAllTimelineRows(timeline, scope);
      expect(rows).toHaveLength(1);
      const item = rows[0]!.item;
      expect(Buffer.byteLength(JSON.stringify(item), "utf8")).toBeLessThanOrEqual(64 * 1024);
      expect(item.type).toBe("tool_call");
      if (item.type === "tool_call") {
        expect(
          typeof item.metadata?.first === "string" && item.metadata.first.startsWith("a"),
        ).toBe(true);
        expect(
          typeof item.metadata?.second === "string" && item.metadata.second.startsWith("b"),
        ).toBe(true);
      }
      await timeline.close();
    }

    const stored = database.read((sql) =>
      sql.get<{ bytes: number }>("SELECT octet_length(row) AS bytes FROM timeline_rows"),
    )!;
    expect(stored.bytes).toBeLessThanOrEqual(64 * 1024 + 1024);
    database.close();
  });

  it("truncates split surrogate pairs identically in SQLite and Memory", async () => {
    const database = openTestTimelineDatabase();
    const sqlite = new SqliteTimelineBackend(database);
    const memory = new MemoryTimelineBackend();
    const chunks = ["\ud83d", "\ude00", "a".repeat(262_100)];

    for (const backend of [memory, sqlite]) {
      const timeline = new AgentTimeline(backend);
      await timeline.create(scope, { epoch: "e" });
      for (const text of chunks) {
        await timeline.append(scope, [entry({ type: "assistant_message", text })]);
      }
      await timeline.close();
    }

    const sqliteRows = readAllBackendRows(sqlite, scope);
    const memoryRows = readAllBackendRows(memory, scope);
    expect(sqliteRows).toEqual(memoryRows);
    expect(
      sqliteRows[0]!.item.type === "assistant_message" &&
        sqliteRows[0]!.item.text.endsWith("…[truncated]"),
    ).toBe(true);
    database.close();
  });

  it("preserves a visible truncation marker when a full stream overflows", async () => {
    const database = openTestTimelineDatabase();
    const sqlite = new SqliteTimelineBackend(database);
    const memory = new MemoryTimelineBackend();

    for (const backend of [memory, sqlite]) {
      const timeline = new AgentTimeline(backend);
      await timeline.create(scope, { epoch: "e" });
      await timeline.append(scope, [
        entry({ type: "assistant_message", text: "a".repeat(262_104) }),
        entry({ type: "assistant_message", text: "last paragraph" }),
      ]);
      await timeline.close();
    }

    const sqliteRows = readAllBackendRows(sqlite, scope);
    const memoryRows = readAllBackendRows(memory, scope);
    expect(sqliteRows).toEqual(memoryRows);
    expect(sqliteRows[0]!.item.type).toBe("assistant_message");
    if (sqliteRows[0]!.item.type === "assistant_message") {
      expect(sqliteRows[0]!.item.text.endsWith("…[truncated]")).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(sqliteRows[0]!.item), "utf8")).toBeLessThanOrEqual(
        256 * 1024,
      );
    }
    database.close();
  });

  it("tracks streamed byte counts incrementally without re-reading timeline_text per chunk", async () => {
    const raw = openTestTimelineDatabase();
    let textReads = 0;
    const countTextRead = (query: string): void => {
      if (/\bfrom\s+timeline_text\b/i.test(query)) textReads += 1;
    };
    const instrumented: DaemonDatabase = {
      write: (fn) =>
        raw.write((sql) =>
          fn({
            ...sql,
            get: (query, ...params) => {
              countTextRead(query);
              return sql.get(query, ...params);
            },
            all: (query, ...params) => {
              countTextRead(query);
              return sql.all(query, ...params);
            },
            iterate: (query, ...params) => {
              countTextRead(query);
              return sql.iterate(query, ...params);
            },
          }),
        ),
      read: (fn) => raw.read(fn),
      close: () => raw.close(),
    };
    const sqlite = new SqliteTimelineBackend(instrumented);
    const timeline = new AgentTimeline(sqlite);
    await timeline.create(scope, { epoch: "e" });

    for (let i = 0; i < 1_000; i += 1) {
      await timeline.append(scope, [entry({ type: "assistant_message", text: "x".repeat(16) })]);
    }
    expect(textReads).toBe(0);
    await timeline.close();

    // A reopened backend reads timeline_text to recover once, then caches the count for later chunks.
    const reopened = new AgentTimeline(new SqliteTimelineBackend(instrumented));
    await reopened.append(scope, [entry({ type: "assistant_message", text: "y".repeat(16) })]);
    expect(textReads).toBeGreaterThan(0);
    const afterReopen = textReads;
    for (let i = 0; i < 10; i += 1) {
      await reopened.append(scope, [entry({ type: "assistant_message", text: "z".repeat(16) })]);
    }
    expect(textReads).toBe(afterReopen);
    await reopened.close();
    raw.close();
  });

  it("keeps appending after a chunk that literally ends with the truncation marker", async () => {
    const database = openTestTimelineDatabase();
    const sqlite = new SqliteTimelineBackend(database);
    const memory = new MemoryTimelineBackend();

    for (const backend of [memory, sqlite]) {
      const timeline = new AgentTimeline(backend);
      await timeline.create(scope, { epoch: "e" });
      await timeline.append(scope, [
        entry({ type: "assistant_message", text: "hello …[truncated]" }),
        entry({ type: "assistant_message", text: " world" }),
      ]);
      await timeline.close();
    }

    expect(readAllBackendRows(sqlite, scope)[0]!.item).toEqual({
      type: "assistant_message",
      text: "hello …[truncated] world",
    });
    expect(readAllBackendRows(memory, scope)[0]!.item).toEqual({
      type: "assistant_message",
      text: "hello …[truncated] world",
    });
    database.close();
  });

  it("uses the timeline_rows_active index and reads bounded slices for rowsBefore and rowsAfter", async () => {
    const raw = openTestTimelineDatabase();
    const counting = new CountingDatabase(raw);
    const sqlite = new SqliteTimelineBackend(counting);
    const memory = new MemoryTimelineBackend();

    for (const backend of [memory, sqlite]) {
      backend.create(scope, { epoch: "e-walk" });
      for (let i = 1; i <= 50; i += 1) {
        backend.append(scope, [entry({ type: "user_message", text: `msg-${i}` })]);
      }
    }

    expect(sqlite.rowsBefore(scope, { limit: 5 })).toEqual(memory.rowsBefore(scope, { limit: 5 }));
    expect(sqlite.rowsBefore(scope, { beforeSeq: 20, limit: 5 })).toEqual(
      memory.rowsBefore(scope, { beforeSeq: 20, limit: 5 }),
    );
    expect(sqlite.rowsAfter(scope, { limit: 5 })).toEqual(memory.rowsAfter(scope, { limit: 5 }));
    expect(sqlite.rowsAfter(scope, { afterSeq: 20, limit: 5 })).toEqual(
      memory.rowsAfter(scope, { afterSeq: 20, limit: 5 }),
    );
    expect(sqlite.rowsBefore(scope, { limit: 0 })).toEqual([]);
    expect(memory.rowsBefore(scope, { limit: 0 })).toEqual([]);

    counting.rowsRead = 0;
    const beforeSlice = sqlite.rowsBefore(scope, { beforeSeq: 40, limit: 3 });
    expect(beforeSlice.map((row) => row.seqStart)).toEqual([39, 38, 37]);
    // 1 scope lookup + 3 active rows.
    expect(counting.rowsRead).toBeLessThanOrEqual(4);

    counting.rowsRead = 0;
    const afterSlice = sqlite.rowsAfter(scope, { afterSeq: 40, limit: 3 });
    expect(afterSlice.map((row) => row.seqStart)).toEqual([41, 42, 43]);
    expect(counting.rowsRead).toBeLessThanOrEqual(4);

    const beforePlan = raw.read((sql) =>
      sql.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${ROWS_BEFORE_SQL}`, 1, 40, 3),
    );
    const beforeDetail = beforePlan.map((row) => row.detail).join("\n");
    expect(beforeDetail).toContain("timeline_rows_active");
    expect(beforeDetail).toContain("INTEGER PRIMARY KEY (rowid=?)");

    const beforeUnboundedPlan = raw.read((sql) =>
      sql.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${ROWS_BEFORE_UNBOUNDED_SQL}`, 1, 3),
    );
    const beforeUnboundedDetail = beforeUnboundedPlan.map((row) => row.detail).join("\n");
    expect(beforeUnboundedDetail).toContain("timeline_rows_active");
    expect(beforeUnboundedDetail).toContain("INTEGER PRIMARY KEY (rowid=?)");

    const afterPlan = raw.read((sql) =>
      sql.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${ROWS_AFTER_SQL}`, 1, 40, 3),
    );
    expect(afterPlan.map((row) => row.detail).join("\n")).toContain("timeline_rows_active");

    const afterUnboundedPlan = raw.read((sql) =>
      sql.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${ROWS_AFTER_UNBOUNDED_SQL}`, 1, 3),
    );
    expect(afterUnboundedPlan.map((row) => row.detail).join("\n")).toContain(
      "timeline_rows_active",
    );

    raw.close();
  });

  it("hydrates streamed text rows in a single timeline_text scan for rowsBefore, rowsAfter, and fetch", () => {
    const raw = openTestTimelineDatabase();
    let textQueries = 0;
    const isTextHydration = (query: string): boolean =>
      /\bselect\s+(?:seq_start,\s*)?text_json\s+from\s+timeline_text\b/i.test(query);
    const instrumented: DaemonDatabase = {
      write: (fn) => raw.write(fn),
      read: (fn) =>
        raw.read((sql) =>
          fn({
            ...sql,
            get: (query, ...params) => {
              if (isTextHydration(query)) textQueries += 1;
              return sql.get(query, ...params);
            },
            all: (query, ...params) => {
              if (isTextHydration(query)) textQueries += 1;
              return sql.all(query, ...params);
            },
            iterate: (query, ...params) => {
              if (isTextHydration(query)) textQueries += 1;
              return sql.iterate(query, ...params);
            },
          }),
        ),
      close: () => raw.close(),
    };
    const sqlite = new SqliteTimelineBackend(instrumented);
    sqlite.create(scope, { epoch: "e-text" });
    for (let i = 1; i <= 5; i += 1) {
      sqlite.append(scope, [
        entry({ type: "user_message", text: `u-${i}` }),
        entry({ type: "assistant_message", text: `a-${i}-` }),
        entry({ type: "assistant_message", text: "tail" }),
      ]);
    }
    // Retire one turn so retired timeline_text rows sit inside the scanned seq range.
    const rows = readAllBackendRows(sqlite, scope);
    const midAssistant = rows.find(
      (r) => r.item.type === "assistant_message" && r.item.text === "a-3-tail",
    )!;
    sqlite.retire(scope, { retireFromSeq: midAssistant.seqStart, selectChildren: () => [] });
    sqlite.append(scope, [
      entry({ type: "user_message", text: "u-after" }),
      entry({ type: "assistant_message", text: "a-after" }),
    ]);

    textQueries = 0;
    const before = sqlite.rowsBefore(scope, { limit: 10 });
    expect(textQueries).toBe(1);
    expect(
      before
        .filter((r) => r.item.type === "assistant_message")
        .map((r) => (r.item.type === "assistant_message" ? r.item.text : "")),
    ).toEqual(["a-after", "a-2-tail", "a-1-tail"]);

    textQueries = 0;
    const after = sqlite.rowsAfter(scope, { limit: 10 });
    expect(textQueries).toBe(1);
    expect(
      after
        .filter((r) => r.item.type === "assistant_message")
        .map((r) => (r.item.type === "assistant_message" ? r.item.text : "")),
    ).toEqual(["a-1-tail", "a-2-tail", "a-after"]);

    textQueries = 0;
    const all = sqlite.fetch(scope, { direction: "tail", limit: 10 });
    expect(textQueries).toBe(1);
    expect(
      all.rows
        .filter((r) => r.item.type === "assistant_message")
        .map((r) => (r.item.type === "assistant_message" ? r.item.text : "")),
    ).toEqual(["a-1-tail", "a-2-tail", "a-after"]);

    raw.close();
  });

  it("slices directly in the projection without touching or copying the full history", () => {
    const rows: ProjectedTimelineRow[] = Array.from({ length: 1_000 }, (_, index) => {
      const seq = index + 1;
      return {
        seq,
        seqStart: seq,
        seqEnd: seq,
        sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
        collapsed: [],
        timestamp: TIMESTAMP,
        item: { type: "user_message", text: `row-${seq}` },
      };
    });

    let elementReads = 0;
    const instrumented = new Proxy(rows, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          elementReads += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    elementReads = 0;
    const back = sliceProjectedRowsBefore(instrumented, { beforeSeq: 500, limit: 5 });
    expect(back.map((row) => row.seqStart)).toEqual([499, 498, 497, 496, 495]);
    // Binary search (~10 probes) + 5 window reads; a full copy or linear scan would read 1,000.
    expect(elementReads).toBeLessThan(25);

    elementReads = 0;
    const forward = sliceProjectedRowsAfter(instrumented, { afterSeq: 500, limit: 5 });
    expect(forward.map((row) => row.seqStart)).toEqual([501, 502, 503, 504, 505]);
    expect(elementReads).toBeLessThan(25);
  });

  it("partitions consecutive before pages without overlap or gaps across SQLite and Memory", () => {
    const raw = openTestTimelineDatabase();
    const sqlite = new SqliteTimelineBackend(raw);
    const memory = new MemoryTimelineBackend();

    for (const backend of [memory, sqlite]) {
      backend.create(scope, { epoch: "e-part" });
      for (let turn = 0; turn < 5; turn++) {
        const turnId = `t${turn}`;
        backend.append(scope, [
          entry({ type: "user_message", text: `p-${turn}`, messageId: `p-${turn}` }, { turnId }),
          entry(tool(`call-${turn}`, "running"), { turnId }),
          entry(
            { type: "assistant_message", text: `r-${turn}-a`, messageId: `r-${turn}-a` },
            { turnId },
          ),
          entry(
            { type: "assistant_message", text: `r-${turn}-b`, messageId: `r-${turn}-b` },
            { turnId },
          ),
          entry(tool(`call-${turn}`, "completed"), { turnId }),
        ]);
      }

      const allAnchors = readAllBackendRows(backend, scope).map((row) => row.seqStart);
      for (const wholeTurns of [false, true]) {
        for (const limit of [1, 2, 3, 5]) {
          // Start from a mid-turn partial tail (limit 1, wholeTurns: false) so the first before
          // cursor lands inside a turn.
          const tail = backend.fetch(scope, { direction: "tail", limit: 1, wholeTurns: false });
          const collected: number[][] = [tail.rows.map((row) => row.seqStart)];
          let cursorSeq = tail.startSeq;
          let hasOlder = tail.hasOlder;
          while (hasOlder && cursorSeq !== null) {
            const page = backend.fetch(scope, {
              direction: "before",
              cursor: { epoch: "e-part", seq: cursorSeq },
              limit,
              wholeTurns,
            });
            expect(page.endSeq).toBe(cursorSeq - 1);
            expect(page.rows.every((row) => row.seqStart < cursorSeq)).toBe(true);
            collected.unshift(page.rows.map((row) => row.seqStart));
            cursorSeq = page.startSeq;
            hasOlder = page.hasOlder;
          }
          expect(collected.flat()).toEqual(allAnchors);
        }
      }

      // Prompt jump at target.seq + 1 right-extends with mergeWindow: true, and stops strictly
      // at target.seq without it.
      const prompt = backend.promptRows(scope)[2]!;
      const strict = backend.fetch(scope, {
        direction: "before",
        cursor: { epoch: "e-part", seq: prompt.seqStart + 1 },
        limit: 1,
        wholeTurns: true,
      });
      expect(strict.endSeq).toBe(prompt.seqStart);
      expect(strict.rows.map((row) => row.seqStart)).toEqual([prompt.seqStart]);

      const jump = backend.fetch(scope, {
        direction: "before",
        cursor: { epoch: "e-part", seq: prompt.seqStart + 1 },
        limit: 1,
        wholeTurns: true,
        mergeWindow: true,
      });
      expect(jump.endSeq).toBeGreaterThan(prompt.seqStart);
      expect(jump.rows[0]?.seqStart).toBe(prompt.seqStart);
      expect(jump.rows.length).toBeGreaterThan(1);
    }

    raw.close();
  });

  it("hydrates row JSON and timeline_text only for selected rows during SQLite page selection", () => {
    const raw = openTestTimelineDatabase();
    const hydratedRows = new Set<number>();
    const hydratedText = new Set<number>();
    const unrecognizedQueries: string[] = [];
    const database = new CountingDatabase(raw, (query, params, rows) => {
      // Inspect returned records for payload columns (`row`, `text_json`), regardless of SQL
      // table qualifiers or column order. Metadata-only scans (`octet_length(...) AS bytes`) return
      // no payload columns; any unexpected payload read records an extra anchor or unrecognized query.
      for (const row of rows) {
        if (typeof row !== "object" || row === null) continue;
        if (Object.hasOwn(row, "row")) {
          const anchor = (row as { seq_start?: unknown }).seq_start;
          if (typeof anchor === "number") hydratedRows.add(anchor);
          else unrecognizedQueries.push(query);
        }
        if (Object.hasOwn(row, "text_json")) {
          const recordAnchor = (row as { seq_start?: unknown }).seq_start;
          let anchor: number | undefined;
          if (typeof recordAnchor === "number") {
            anchor = recordAnchor;
          } else if (/\bseq_start\s*=\s*\?/i.test(query) && typeof params[1] === "number") {
            anchor = params[1];
          }
          if (anchor !== undefined) hydratedText.add(anchor);
          else unrecognizedQueries.push(query);
        }
      }
    });
    const backend = new SqliteTimelineBackend(database);
    backend.create(scope, { epoch: "e-lazy" });
    for (let turn = 0; turn < 30; turn++) {
      const turnId = `t${turn}`;
      backend.append(scope, [
        entry({ type: "user_message", text: `prompt-${turn}` }, { turnId }),
        entry(tool(`tool-${turn}`, "completed", `label-${turn}`), { turnId }),
        entry({ type: "assistant_message", text: `reply-${turn}-1` }, { turnId }),
        entry({ type: "assistant_message", text: `reply-${turn}-2` }, { turnId }),
      ]);
    }

    for (const options of [
      { direction: "tail", limit: 4, wholeTurns: true },
      { direction: "before", cursor: { epoch: "e-lazy", seq: 60 }, limit: 4, wholeTurns: false },
      { direction: "before", cursor: { epoch: "e-lazy", seq: 60 }, limit: 4, wholeTurns: true },
      {
        direction: "before",
        cursor: { epoch: "e-lazy", seq: 60 },
        limit: 4,
        wholeTurns: true,
        mergeWindow: true,
      },
      { direction: "after", cursor: { epoch: "e-lazy", seq: 50 }, limit: 4 },
    ] satisfies AgentTimelineFetchOptions[]) {
      hydratedRows.clear();
      hydratedText.clear();
      unrecognizedQueries.length = 0;
      const page = backend.fetch(scope, options);
      const selected = new Set(page.rows.map((row) => row.seqStart));
      const selectedText = new Set(
        page.rows
          .filter((row) => row.item.type === "assistant_message" || row.item.type === "reasoning")
          .map((row) => row.seqStart),
      );
      expect(selected.size).toBeGreaterThan(0);
      expect(selectedText.size).toBeGreaterThan(0);
      expect(unrecognizedQueries).toEqual([]);
      expect(hydratedRows).toEqual(selected);
      expect(hydratedText).toEqual(selectedText);
    }
    raw.close();
  });

  it("enforces unified (200 rows, 512 KiB) budget across SQLite and Memory for tail, before, after, mergeWindow, limit: 0, and child scopes", () => {
    const raw = openTestTimelineDatabase();
    const sqlite = new SqliteTimelineBackend(raw);
    const memory = new MemoryTimelineBackend();
    const MAX_ROWS = 200;
    const MAX_BYTES = 512 * 1024;

    // 1. Row-count cap (250 tiny rows in one turn): limit: 0, limit: 500, wholeTurns: true, after, child
    const tinyScope: TimelineScope = { agentId: "budget-tiny" };
    const childScope: TimelineScope = { agentId: "budget-tiny", subagentId: "child-1" };
    const tinyEntries = [
      entry({ type: "user_message", text: "go" }, { turnId: "giant-tiny" }),
      ...Array.from({ length: 249 }, (_, i) =>
        entry(tool(`tiny-${i}`, "completed", `cmd ${i}`), { turnId: "giant-tiny" }),
      ),
    ];
    for (const backend of [memory, sqlite]) {
      backend.create(tinyScope, { epoch: "e-tiny", entries: tinyEntries });
      backend.create(childScope, { epoch: "e-child", entries: tinyEntries });
    }

    for (const options of [
      { direction: "tail", limit: 0 },
      { direction: "tail", limit: 500 },
      { direction: "tail", limit: 40, wholeTurns: true },
      { direction: "after", cursor: { epoch: "e-tiny", seq: 0 }, limit: 0 },
      { direction: "after", cursor: { epoch: "e-tiny", seq: 0 }, limit: 500 },
    ] satisfies AgentTimelineFetchOptions[]) {
      const mPage = memory.fetch(tinyScope, options);
      const sPage = sqlite.fetch(tinyScope, options);
      expect(sPage).toEqual(mPage);
      expect(sPage.rows).toHaveLength(MAX_ROWS);
      expect(sPage.totalCount).toBe(250);
      if (options.direction === "after") {
        expect(sPage.hasNewer).toBe(true);
        expect(sPage.endSeq).toBe(200);
        const page2 = sqlite.fetch(tinyScope, {
          direction: "after",
          cursor: { epoch: "e-tiny", seq: sPage.endSeq! },
          limit: 0,
        });
        expect(page2).toEqual(
          memory.fetch(tinyScope, {
            direction: "after",
            cursor: { epoch: "e-tiny", seq: sPage.endSeq! },
            limit: 0,
          }),
        );
        expect(page2.rows).toHaveLength(50);
        expect(page2.hasNewer).toBe(false);
        expect(page2.endSeq).toBe(250);
      } else {
        expect(sPage.hasOlder).toBe(true);
        expect(sPage.startSeq).toBe(51);
        expect(sPage.endSeq).toBe(250);
      }
    }

    // Child scope enforces the same budget
    const childTail = sqlite.fetch(childScope, { direction: "tail", limit: 0 });
    expect(childTail).toEqual(memory.fetch(childScope, { direction: "tail", limit: 0 }));
    expect(childTail.rows).toHaveLength(MAX_ROWS);
    expect(childTail.hasOlder).toBe(true);

    // 2. Byte cap (512 KiB) with multi-byte UTF-8 streamed text + tool calls:
    // Each tool call is ~54 KiB UTF-8 ("界" = 3 UTF-8 bytes * 18,000 = 54,000 bytes), so 20 rows > 1 MiB.
    const heavyScope: TimelineScope = { agentId: "budget-heavy" };
    const heavyLabel = "界".repeat(18_000);
    const heavyEntries = [
      entry({ type: "user_message", text: "start" }, { turnId: "heavy" }),
      ...Array.from({ length: 20 }, (_, i) =>
        entry(tool(`heavy-${i}`, "completed", heavyLabel), { turnId: "heavy" }),
      ),
      entry(
        { type: "assistant_message", text: "界".repeat(25_000), messageId: "m1" },
        { turnId: "heavy" },
      ),
      entry(
        { type: "assistant_message", text: "界".repeat(25_000), messageId: "m1" },
        { turnId: "heavy" },
      ),
    ];
    for (const backend of [memory, sqlite]) {
      backend.create(heavyScope, { epoch: "e-heavy", entries: heavyEntries });
    }

    // Walk backward from tail with wholeTurns: true — every page <= 512 KiB, parity between SQLite & Memory
    const collectedAnchors: number[] = [];
    let tail = sqlite.fetch(heavyScope, { direction: "tail", limit: 40, wholeTurns: true });
    expect(tail).toEqual(
      memory.fetch(heavyScope, { direction: "tail", limit: 40, wholeTurns: true }),
    );
    expect(tail.hasOlder).toBe(true);
    for (let page = tail; ; ) {
      expect(page.rows.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(JSON.stringify(page.rows), "utf8")).toBeLessThanOrEqual(MAX_BYTES);
      collectedAnchors.unshift(...page.rows.map((r) => r.seqStart));
      if (!page.hasOlder) break;
      const cursor = { epoch: "e-heavy", seq: page.startSeq! };
      const nextSqlite = sqlite.fetch(heavyScope, {
        direction: "before",
        cursor,
        limit: 40,
        wholeTurns: true,
      });
      const nextMemory = memory.fetch(heavyScope, {
        direction: "before",
        cursor,
        limit: 40,
        wholeTurns: true,
      });
      expect(nextSqlite).toEqual(nextMemory);
      expect(nextSqlite.endSeq).toBe(cursor.seq - 1);
      page = nextSqlite;
    }
    expect(collectedAnchors).toEqual(Array.from({ length: 22 }, (_, i) => i + 1));

    // mergeWindow: true prompt jump stays strictly inside (R, B) across left + right
    const jumpSqlite = sqlite.fetch(heavyScope, {
      direction: "before",
      cursor: { epoch: "e-heavy", seq: 2 },
      limit: 40,
      wholeTurns: true,
      mergeWindow: true,
    });
    const jumpMemory = memory.fetch(heavyScope, {
      direction: "before",
      cursor: { epoch: "e-heavy", seq: 2 },
      limit: 40,
      wholeTurns: true,
      mergeWindow: true,
    });
    expect(jumpSqlite).toEqual(jumpMemory);
    expect(Buffer.byteLength(JSON.stringify(jumpSqlite.rows), "utf8")).toBeLessThanOrEqual(
      MAX_BYTES,
    );
    expect(jumpSqlite.hasNewer).toBe(true);
    expect(jumpSqlite.endSeq).toBeLessThan(23);

    // Bounded `after` reconnect catch-up walks every row without drops under byte cap
    const afterAnchors: number[] = [];
    let afterSeq = 0;
    for (;;) {
      const pageSqlite = sqlite.fetch(heavyScope, {
        direction: "after",
        cursor: { epoch: "e-heavy", seq: afterSeq },
        limit: 200,
      });
      const pageMemory = memory.fetch(heavyScope, {
        direction: "after",
        cursor: { epoch: "e-heavy", seq: afterSeq },
        limit: 200,
      });
      expect(pageSqlite).toEqual(pageMemory);
      expect(pageSqlite.rows.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(JSON.stringify(pageSqlite.rows), "utf8")).toBeLessThanOrEqual(
        MAX_BYTES,
      );
      afterAnchors.push(...pageSqlite.rows.map((r) => r.seqStart));
      expect(pageSqlite.endSeq).toBeGreaterThan(afterSeq);
      if (!pageSqlite.hasNewer) break;
      afterSeq = pageSqlite.endSeq!;
    }
    expect(afterAnchors).toEqual(Array.from({ length: 22 }, (_, i) => i + 1));

    raw.close();
  });

  it("drops backward tool-update span chasing (#12909) while keeping forward after catch-up intact", () => {
    const raw = openTestTimelineDatabase();
    const sqlite = new SqliteTimelineBackend(raw);
    const memory = new MemoryTimelineBackend();
    const spanScope: TimelineScope = { agentId: "span-12909" };
    const entries = [
      entry({ type: "user_message", text: "old prompt" }, { turnId: "old" }),
      entry(tool("long-running", "running"), { turnId: "old" }),
      ...Array.from({ length: 15 }, (_, i) => [
        entry({ type: "user_message", text: `p-${i}` }, { turnId: `t-${i}` }),
        entry({ type: "assistant_message", text: `r-${i}` }, { turnId: `t-${i}` }),
      ]).flat(),
      // Old tool finishes much later — seq 33 updates anchor seq 2
      entry(tool("long-running", "completed"), { turnId: "old" }),
    ];
    for (const backend of [memory, sqlite]) {
      backend.create(spanScope, { epoch: "e-span", entries });
    }

    // tail(limit: 2, wholeTurns: true) must NOT chase anchor 2 across history
    const tailSqlite = sqlite.fetch(spanScope, { direction: "tail", limit: 2, wholeTurns: true });
    const tailMemory = memory.fetch(spanScope, { direction: "tail", limit: 2, wholeTurns: true });
    expect(tailSqlite).toEqual(tailMemory);
    expect(tailSqlite.rows.map((r) => r.seqStart)).toEqual([31, 32]);
    expect(tailSqlite.startSeq).toBe(31);
    expect(tailSqlite.endSeq).toBe(33);
    expect(tailSqlite.hasOlder).toBe(true);

    // Forward `after(32)` still delivers the updated tool call anchored at seq 2
    const afterSqlite = sqlite.fetch(spanScope, {
      direction: "after",
      cursor: { epoch: "e-span", seq: 32 },
      limit: 10,
    });
    const afterMemory = memory.fetch(spanScope, {
      direction: "after",
      cursor: { epoch: "e-span", seq: 32 },
      limit: 10,
    });
    expect(afterSqlite).toEqual(afterMemory);
    expect(afterSqlite.rows.map((r) => r.seqStart)).toEqual([2]);
    expect(afterSqlite.endSeq).toBe(33);
    expect(afterSqlite.hasNewer).toBe(false);

    raw.close();
  });

  // COMPAT(boundedTimelinePages): added in v0.23.0, remove after 2027-06-27 with `legacyPages`.
  it("serves complete pages past the row and byte budget when legacy pages are requested", () => {
    const raw = openTestTimelineDatabase();
    const epoch = "e-legacy";
    const label = "x".repeat(4_000);
    // Prompt 1 starts a tool that finishes last (302). Prompt 3 starts a 299-row turn of over 1 MiB.
    const entries = [
      entry({ type: "user_message", text: "old prompt" }, { turnId: "old" }),
      entry(tool("long-running", "running"), { turnId: "old" }),
      entry({ type: "user_message", text: "big prompt" }, { turnId: "big" }),
      ...Array.from({ length: 298 }, (_, i) =>
        entry(tool(`big-${i}`, "completed", label), { turnId: "big" }),
      ),
      entry(tool("long-running", "completed"), { turnId: "old" }),
    ];
    const target: TimelineScope = { agentId: "legacy" };
    const child: TimelineScope = { agentId: "legacy", subagentId: "child" };
    // A page goes back to the tool it updates (2), and to that tool's prompt (1) for whole turns.
    const requests: Array<{ options: AgentTimelineFetchOptions; startSeq: number }> = [
      { options: { direction: "tail", limit: 0 }, startSeq: 1 },
      { options: { direction: "tail", limit: 250 }, startSeq: 2 },
      { options: { direction: "tail", limit: 40 }, startSeq: 2 },
      { options: { direction: "tail", limit: 40, wholeTurns: true }, startSeq: 1 },
      {
        options: {
          direction: "before",
          cursor: { epoch, seq: 4 },
          limit: 1,
          wholeTurns: true,
          mergeWindow: true,
        },
        startSeq: 1,
      },
      { options: { direction: "after", cursor: { epoch, seq: 0 }, limit: 0 }, startSeq: 1 },
    ];

    for (const backend of [new MemoryTimelineBackend(), new SqliteTimelineBackend(raw)]) {
      for (const scoped of [target, child]) {
        backend.create(scoped, { epoch, entries });
        for (const { options, startSeq } of requests) {
          const legacy = backend.fetch(scoped, { ...options, legacyPages: true });
          expect({ options, anchors: legacy.rows.map((row) => row.seqStart) }).toEqual({
            options,
            anchors: Array.from({ length: 302 - startSeq }, (_, i) => startSeq + i),
          });
          expect(legacy).toMatchObject({ startSeq, hasOlder: startSeq > 1, hasNewer: false });

          const bounded = backend.fetch(scoped, options);
          expect({ options, partial: bounded.hasOlder || bounded.hasNewer }).toEqual({
            options,
            partial: true,
          });
          expect(Buffer.byteLength(JSON.stringify(bounded.rows), "utf8")).toBeLessThanOrEqual(
            512 * 1024,
          );
        }
      }
    }

    raw.close();
  });

  it("returns a prompt jump's target turn before spending the page budget on earlier turns", () => {
    const raw = openTestTimelineDatabase();
    const epoch = "e-jump";
    const toolTurn = (turnId: string, calls: number) => [
      entry({ type: "user_message", text: `prompt ${turnId}` }, { turnId }),
      ...Array.from({ length: calls }, (_, i) =>
        entry(tool(`${turnId}-${i}`, "completed", `cmd ${i}`), { turnId }),
      ),
    ];
    const jumpTo = (
      backend: MemoryTimelineBackend | SqliteTimelineBackend,
      agentId: string,
      target: number,
    ) =>
      backend.fetch(
        { agentId },
        {
          direction: "before",
          cursor: { epoch, seq: target + 1 },
          limit: 40,
          wholeTurns: true,
          mergeWindow: true,
        },
      );
    const anchors = (page: { rows: readonly ProjectedTimelineRow[] }) =>
      page.rows.map((row) => row.seqStart);
    const seqs = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => from + i);

    for (const backend of [new MemoryTimelineBackend(), new SqliteTimelineBackend(raw)]) {
      // A 301-row turn sits right before the target prompt (302) and its reply (303-304).
      backend.create(
        { agentId: "short-reply" },
        {
          epoch,
          entries: [...toolTurn("t1", 300), ...toolTurn("t2", 2), ...toolTurn("t3", 5)],
        },
      );
      const shortReply = jumpTo(backend, "short-reply", 302);
      expect(anchors(shortReply)).toEqual(seqs(105, 304));
      expect(shortReply).toMatchObject({
        startSeq: 105,
        endSeq: 304,
        hasOlder: true,
        hasNewer: true,
      });

      // A reply larger than the page leaves no room for earlier turns.
      backend.create(
        { agentId: "long-reply" },
        { epoch, entries: [...toolTurn("t1", 300), ...toolTurn("t2", 300)] },
      );
      const longReply = jumpTo(backend, "long-reply", 302);
      expect(anchors(longReply)).toEqual(seqs(302, 501));
      expect(longReply).toMatchObject({
        startSeq: 302,
        endSeq: 501,
        hasOlder: true,
        hasNewer: true,
      });
    }

    raw.close();
  });

  it("always returns at least one whole row even when a single legacy row exceeds the byte budget", () => {
    const raw = openTestTimelineDatabase();
    const sqlite = new SqliteTimelineBackend(raw);
    const singleScope: TimelineScope = { agentId: "legacy-huge-row" };
    sqlite.create(singleScope, {
      epoch: "e-huge",
      entries: [
        entry({ type: "user_message", text: "first" }, { turnId: "t1" }),
        entry({ type: "assistant_message", text: "second" }, { turnId: "t1" }),
      ],
    });
    // Simulate a pre-T1 oversized legacy row (> 512 KiB) already stored in SQLite
    const hugeRow = JSON.stringify({
      seq: 2,
      seqStart: 2,
      seqEnd: 2,
      timestamp: "2026-12-26T00:00:00.000Z",
      turnId: "t1",
      sourceSeqRanges: [{ startSeq: 2, endSeq: 2 }],
      collapsed: [],
      item: { type: "user_message", text: "x".repeat(600 * 1024) },
    });
    raw.write((sql) =>
      sql.run(
        "UPDATE timeline_rows SET item_type = 'user_message', row = ? WHERE seq_start = 2",
        hugeRow,
      ),
    );

    const tail = sqlite.fetch(singleScope, { direction: "tail", limit: 40, wholeTurns: true });
    expect(tail.rows.map((r) => r.seqStart)).toEqual([2]);
    expect(tail.hasOlder).toBe(true);
    // Served item content is still capped on read by `limitAgentTimelineItemContent` (<= 256 KiB).
    expect(Buffer.byteLength(JSON.stringify(tail.rows[0]!.item), "utf8")).toBeLessThanOrEqual(
      256 * 1024,
    );

    const before = sqlite.fetch(singleScope, {
      direction: "before",
      cursor: { epoch: "e-huge", seq: 2 },
      limit: 40,
    });
    expect(before.rows.map((r) => r.seqStart)).toEqual([1]);
    expect(before.hasOlder).toBe(false);

    const after = sqlite.fetch(singleScope, {
      direction: "after",
      cursor: { epoch: "e-huge", seq: 1 },
      limit: 40,
    });
    expect(after.rows.map((r) => r.seqStart)).toEqual([2]);
    expect(after.hasNewer).toBe(false);

    raw.close();
  });
});
