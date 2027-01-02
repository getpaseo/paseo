import { describe, expect, test } from "vitest";
import type { AgentTimelineItem } from "../agent-sdk-types.js";
import { nextTestDatabasePath } from "../../test-utils/test-database-path.js";
import { AgentTimeline } from "../timeline/index.js";
import { SqliteTimelineBackend } from "../timeline/internal/sqlite-backend.js";
import { openTestTimelineDatabase } from "../timeline/testing.js";
import { ProviderSubagentStore } from "./store.js";

function spawningCall(callId: string): AgentTimelineItem {
  return {
    type: "tool_call",
    callId,
    name: "Task",
    status: "completed",
    error: null,
    detail: { type: "unknown", input: null, output: null },
  };
}

describe("ProviderSubagentStore", () => {
  test("keeps provider children and their timelines scoped to the parent agent", async () => {
    const subagents = new ProviderSubagentStore(new AgentTimeline());

    await subagents.apply("parent-a", "codex", {
      type: "upsert",
      id: "child-1",
      title: "Explore",
      cwd: "/workspace/child",
      status: "running",
      timestamp: "2026-07-12T10:00:00.000Z",
    });
    await subagents.apply("parent-a", "codex", {
      type: "timeline",
      id: "child-1",
      item: { type: "assistant_message", text: "Found it." },
      timestamp: "2026-07-12T10:00:01.000Z",
    });
    await subagents.apply("parent-a", "codex", {
      type: "upsert",
      id: "child-1",
      status: "completed",
      timestamp: "2026-07-12T10:00:02.000Z",
    });
    await subagents.apply("parent-b", "claude", {
      type: "upsert",
      id: "child-1",
      title: "Review",
      status: "running",
      timestamp: "2026-07-12T10:00:03.000Z",
    });

    expect(await subagents.list("parent-a")).toEqual([
      expect.objectContaining({
        id: "child-1",
        parentAgentId: "parent-a",
        provider: "codex",
        title: "Explore",
        cwd: "/workspace/child",
        status: "completed",
        createdAt: "2026-07-12T10:00:00.000Z",
        updatedAt: "2026-07-12T10:00:02.000Z",
      }),
    ]);
    expect((await subagents.fetchTimeline("parent-a", "child-1")).rows).toMatchObject([
      {
        seq: 1,
        timestamp: "2026-07-12T10:00:01.000Z",
        item: { type: "assistant_message", text: "Found it." },
      },
    ]);
    expect((await subagents.list("parent-b"))[0]).toMatchObject({
      provider: "claude",
      title: "Review",
    });
    expect(await subagents.deleteParent("parent-a")).toEqual([
      { type: "remove", parentAgentId: "parent-a", subagentId: "child-1" },
    ]);
    expect(await subagents.list("parent-a")).toEqual([]);
    expect(await subagents.list("parent-b")).toHaveLength(1);
  });

  test("limits oversized provider child tool output before storage", async () => {
    const subagents = new ProviderSubagentStore(new AgentTimeline());
    const output = "x".repeat(70 * 1024);
    const update = await subagents.apply("parent-a", "opencode", {
      type: "timeline",
      id: "child-1",
      item: {
        type: "tool_call",
        callId: "call-1",
        name: "shell",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "print", output },
      },
    });

    expect(update?.type).toBe("timeline");
    const [row] = (await subagents.fetchTimeline("parent-a", "child-1")).rows;
    expect(row?.item).toMatchObject({
      type: "tool_call",
      detail: { type: "shell", output: expect.stringMatching(/^x+…\[truncated \d+\.\d KB\]$/) },
    });
  });

  test("retires the children of rewound tool calls and drops their late events", async () => {
    const timeline = new AgentTimeline();
    const subagents = new ProviderSubagentStore(timeline);
    const parent = { agentId: "parent-a" };
    await timeline.create(parent, {});
    await timeline.append(parent, [
      { item: { type: "user_message", text: "A", messageId: "a" }, turnId: "t1" },
      { item: spawningCall("call-a"), turnId: "t1" },
      { item: { type: "user_message", text: "B", messageId: "b" }, turnId: "t2" },
      { item: spawningCall("call-b"), turnId: "t2" },
    ]);
    const upsert = (id: string, fields: { toolCallId?: string; parentSubagentId?: string }) =>
      subagents.apply("parent-a", "claude", {
        type: "upsert",
        id,
        status: "running",
        timestamp: "2026-07-12T10:00:00.000Z",
        ...fields,
      });
    await upsert("kept", { toolCallId: "call-a" });
    await upsert("rewound", { toolCallId: "call-b" });
    await upsert("grandchild", { parentSubagentId: "rewound" });
    await subagents.apply("parent-a", "claude", {
      type: "timeline",
      id: "rewound",
      item: { type: "assistant_message", text: "Working on B." },
    });

    const intent = await timeline.beginRewind(parent, "b");
    await timeline.recordRewindCut(parent, intent.id, { kind: "at_target" });
    expect(await timeline.completeRewind(parent, intent.id)).toMatchObject({
      kind: "retired",
      retiredChildIds: ["rewound", "grandchild"],
    });
    expect((await subagents.list("parent-a")).map((subagent) => subagent.id)).toEqual(["kept"]);

    // The retired child's history stays stored; a late event neither revives nor extends it.
    expect(
      await subagents.apply("parent-a", "claude", {
        type: "timeline",
        id: "rewound",
        item: { type: "assistant_message", text: "Late output." },
      }),
    ).toBeNull();
    expect(await upsert("rewound", { toolCallId: "call-b" })).toBeNull();
    expect(
      await subagents.apply("parent-a", "claude", { type: "remove", id: "rewound" }),
    ).toBeNull();
    expect((await subagents.list("parent-a")).map((subagent) => subagent.id)).toEqual(["kept"]);
    expect(
      (await subagents.fetchTimeline("parent-a", "rewound")).rows.map((row) => row.item),
    ).toEqual([{ type: "assistant_message", text: "Working on B." }]);
  });

  test("pages provider history on projected item boundaries", async () => {
    const subagents = new ProviderSubagentStore(new AgentTimeline());
    for (let index = 0; index < 101; index += 1) {
      await subagents.apply("parent-a", "opencode", {
        type: "timeline",
        id: "child-1",
        item: { type: "assistant_message", text: String(index) },
      });
    }

    const page = await subagents.fetchTimeline("parent-a", "child-1", {
      direction: "tail",
      limit: 1,
    });
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]?.seqStart).toBe(1);
    expect(page.rows[0]?.item).toMatchObject({
      text: Array.from({ length: 101 }, (_, i) => String(i)).join(""),
    });
    expect(page.rows.at(-1)?.seq).toBe(101);
    expect(page.hasOlder).toBe(false);
  });

  test("applyBatch commits consecutive timeline entries for a child in one recordChildEntries call", async () => {
    const timeline = new AgentTimeline();
    let recordCalls = 0;
    const origRecord = timeline.recordChildEntries.bind(timeline);
    timeline.recordChildEntries = ((scope, entries) => {
      recordCalls += 1;
      return origRecord(scope, entries);
    }) as typeof timeline.recordChildEntries;

    const subagents = new ProviderSubagentStore(timeline);
    const updates = await subagents.applyBatch("parent-a", [
      {
        provider: "opencode",
        event: {
          type: "upsert",
          id: "child-1",
          title: "Worker",
          status: "running",
          timestamp: "2026-07-12T10:00:00.000Z",
        },
      },
      ...Array.from({ length: 50 }, (_, index) => ({
        provider: "opencode" as const,
        event: {
          type: "timeline" as const,
          id: "child-1",
          item: {
            type: "assistant_message" as const,
            text: `chunk-${index}`,
            messageId: `m-${index}`,
          },
          timestamp: "2026-07-12T10:00:01.000Z",
        },
      })),
      {
        provider: "opencode",
        event: {
          type: "upsert",
          id: "child-1",
          status: "completed",
          timestamp: "2026-07-12T10:00:02.000Z",
        },
      },
    ]);

    expect(recordCalls).toBe(1);
    expect(updates).toHaveLength(52);
    expect(updates[0]?.type).toBe("upsert");
    expect(updates.at(-1)?.type).toBe("upsert");
    expect((await subagents.fetchTimeline("parent-a", "child-1")).rows).toHaveLength(50);
  });

  test("archives finished children in one SQLite batch, persists across reopen, skips running, and clears archivedAt on running resume", async () => {
    const dbPath = nextTestDatabasePath();
    let database = openTestTimelineDatabase(dbPath);
    let timeline = new AgentTimeline(new SqliteTimelineBackend(database));
    let subagents = new ProviderSubagentStore(timeline);

    await subagents.apply("parent-1", "claude", {
      type: "upsert",
      id: "done-1",
      title: "Done 1",
      status: "completed",
      timestamp: "2026-12-16T01:00:00.000Z",
    });
    await subagents.apply("parent-1", "claude", {
      type: "upsert",
      id: "failed-1",
      title: "Failed 1",
      status: "failed",
      timestamp: "2026-12-16T01:00:01.000Z",
    });
    await subagents.apply("parent-1", "claude", {
      type: "upsert",
      id: "nested-done",
      title: "Nested",
      parentSubagentId: "done-1",
      status: "completed",
      timestamp: "2026-12-16T01:00:02.000Z",
    });
    await subagents.apply("parent-1", "claude", {
      type: "upsert",
      id: "running-1",
      title: "Still running",
      status: "running",
      timestamp: "2026-12-16T01:00:03.000Z",
    });

    let writeBatches = 0;
    const origWrite = database.write.bind(database);
    database.write = ((fn) => {
      writeBatches += 1;
      return origWrite(fn);
    }) as typeof database.write;

    const archivedAt = "2026-12-16T02:00:00.000Z";
    const result = await subagents.archiveFinished("parent-1", {
      parentSubagentId: null,
      archivedAt,
    });

    expect(writeBatches).toBe(1);
    expect(result.archived).toEqual([
      { subagentId: "done-1", archivedAt },
      { subagentId: "failed-1", archivedAt },
    ]);
    expect(result.skippedIds).toEqual(["running-1"]);
    expect(result.events).toHaveLength(2);

    // Reload SQLite from disk and verify durability.
    await timeline.close();
    database.close();
    database = openTestTimelineDatabase(dbPath);
    timeline = new AgentTimeline(new SqliteTimelineBackend(database));
    subagents = new ProviderSubagentStore(timeline);

    expect(
      (
        await subagents.list("parent-1", {
          ids: new Set(["done-1", "running-1"]),
        })
      ).map((c) => c.id),
    ).toEqual(["running-1"]);
    expect((await subagents.list("parent-1")).map((c) => c.id)).toEqual([
      "nested-done",
      "running-1",
    ]);
    expect((await subagents.list("parent-1", { includeArchived: true })).map((c) => c.id)).toEqual([
      "done-1",
      "failed-1",
      "nested-done",
      "running-1",
    ]);
    expect(await subagents.get("parent-1", "done-1")).toMatchObject({
      id: "done-1",
      archivedAt,
    });

    // Late or terminal upserts preserve archivedAt.
    const lateUpsert = await subagents.apply("parent-1", "claude", {
      type: "upsert",
      id: "done-1",
      subtitle: "late metadata",
      status: "completed",
      timestamp: "2026-12-16T02:01:00.000Z",
    });
    expect(lateUpsert).toMatchObject({
      type: "upsert",
      subagent: { id: "done-1", subtitle: "late metadata", archivedAt },
    });

    // Resuming the child as running clears archivedAt.
    const resumedUpsert = await subagents.apply("parent-1", "claude", {
      type: "upsert",
      id: "done-1",
      status: "running",
      timestamp: "2026-12-16T02:02:00.000Z",
    });
    expect(resumedUpsert).toMatchObject({
      type: "upsert",
      subagent: { id: "done-1", status: "running", archivedAt: null },
    });
    expect((await subagents.list("parent-1")).map((c) => c.id)).toEqual([
      "done-1",
      "nested-done",
      "running-1",
    ]);

    await timeline.close();
    database.close();
  });

  test("archiveFinished supports subagentIds filtering, non-null parentSubagentId scoping, and deleteParent cleans up archived children", async () => {
    const dbPath = nextTestDatabasePath();
    const database = openTestTimelineDatabase(dbPath);
    const timeline = new AgentTimeline(new SqliteTimelineBackend(database));
    const subagents = new ProviderSubagentStore(timeline);

    await subagents.apply("parent-1", "claude", {
      type: "upsert",
      id: "root-done",
      title: "Root Done",
      status: "completed",
      timestamp: "2026-12-16T01:00:00.000Z",
    });
    await subagents.apply("parent-1", "claude", {
      type: "upsert",
      id: "child-done-1",
      title: "Nested Done 1",
      parentSubagentId: "root-done",
      status: "completed",
      timestamp: "2026-12-16T01:00:01.000Z",
    });
    await subagents.apply("parent-1", "claude", {
      type: "upsert",
      id: "child-done-2",
      title: "Nested Done 2",
      parentSubagentId: "root-done",
      status: "completed",
      timestamp: "2026-12-16T01:00:02.000Z",
    });
    await subagents.apply("parent-1", "claude", {
      type: "upsert",
      id: "child-running",
      title: "Nested Running",
      parentSubagentId: "root-done",
      status: "running",
      timestamp: "2026-12-16T01:00:03.000Z",
    });

    // Scope by both parentSubagentId and subagentIds.
    const targeted = await subagents.archiveFinished("parent-1", {
      parentSubagentId: "root-done",
      subagentIds: ["child-done-1", "child-running"],
      archivedAt: "2026-12-16T02:00:00.000Z",
    });
    expect(targeted.archived).toEqual([
      { subagentId: "child-done-1", archivedAt: "2026-12-16T02:00:00.000Z" },
    ]);
    expect(targeted.skippedIds).toEqual(["child-running"]);
    expect((await subagents.list("parent-1")).map((c) => c.id)).toEqual([
      "root-done",
      "child-done-2",
      "child-running",
    ]);

    // deleteParent removes both active and archived children and emits remove for each.
    const removals = await subagents.deleteParent("parent-1");
    expect(removals.map((event) => event.subagentId)).toEqual([
      "root-done",
      "child-done-1",
      "child-done-2",
      "child-running",
    ]);
    expect(await subagents.list("parent-1", { includeArchived: true })).toEqual([]);

    await timeline.close();
    database.close();
  });

  test("createHistoryIngestor streams chunked child timelines without retaining updates when collectUpdates is false", async () => {
    const dbPath = nextTestDatabasePath();
    const database = openTestTimelineDatabase(dbPath);
    const timeline = new AgentTimeline(new SqliteTimelineBackend(database));
    const subagents = new ProviderSubagentStore(timeline);

    await subagents.apply("parent-1", "claude", {
      type: "upsert",
      id: "held-running",
      title: "Held",
      status: "running",
      timestamp: "2026-12-16T01:00:00.000Z",
    });

    const ingestor = await subagents.createHistoryIngestor("parent-1", {
      settleRunning: true,
      collectUpdates: false,
    });
    await ingestor.push({
      provider: "claude",
      event: {
        type: "upsert",
        id: "held-running",
        status: "completed",
        subtitle: "Finished",
      },
    });
    await ingestor.push({
      provider: "claude",
      event: {
        type: "upsert",
        id: "large-child",
        title: "Worker",
        status: "running",
        timestamp: "2026-12-16T01:00:01.000Z",
      },
    });
    for (let i = 0; i < 64; i += 1) {
      await ingestor.push({
        provider: "claude",
        event: {
          type: "timeline",
          id: "large-child",
          item: { type: "assistant_message", messageId: `m-${i}`, text: `chunk-${i}` },
          timestamp: "2026-12-16T01:00:02.000Z",
        },
      });
    }
    // Prove bounded chunk writes commit incrementally while the stream is still open.
    const midStream = await subagents.fetchTimeline("parent-1", "large-child", { limit: 5 });
    expect(midStream.rows.at(-1)?.item).toEqual({
      type: "assistant_message",
      messageId: "m-63",
      text: "chunk-63",
    });
    for (let i = 64; i < 150; i += 1) {
      await ingestor.push({
        provider: "claude",
        event: {
          type: "timeline",
          id: "large-child",
          item: { type: "assistant_message", messageId: `m-${i}`, text: `chunk-${i}` },
          timestamp: "2026-12-16T01:00:02.000Z",
        },
      });
    }
    await ingestor.push({
      provider: "claude",
      event: {
        type: "upsert",
        id: "large-child",
        status: "completed",
        timestamp: "2026-12-16T01:00:03.000Z",
      },
    });

    expect(await ingestor.flush()).toEqual([]);

    const descriptors = await subagents.list("parent-1");
    expect(descriptors).toMatchObject([
      { id: "held-running", status: "completed", subtitle: "Finished" },
      { id: "large-child", title: "Worker", status: "completed" },
    ]);

    const newest = await subagents.fetchTimeline("parent-1", "large-child", { limit: 3 });
    expect(newest.hasOlder).toBe(true);
    expect(newest.rows.map((row) => row.item)).toEqual([
      { type: "assistant_message", messageId: "m-147", text: "chunk-147" },
      { type: "assistant_message", messageId: "m-148", text: "chunk-148" },
      { type: "assistant_message", messageId: "m-149", text: "chunk-149" },
    ]);

    await timeline.close();
    database.close();
  });
});
