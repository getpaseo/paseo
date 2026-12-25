import { selectProjectedTimelinePage } from "./test-utils/timeline-page-reference.js";
import { describe, expect, test } from "vitest";

import type { AgentTimelineRow } from "./agent-manager.js";
import {
  TimelineProjection,
  projectTimelineRows,
  selectProjectedEntriesAfter,
  selectTimelineWindowByProjectedLimit,
  type TimelineProjectionEntry,
  type TimelineSeqRange,
} from "./timeline-projection.js";

describe("projectTimelineRows", () => {
  test("merges adjacent assistant chunks in projected mode", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "assistant_message", text: "Hel" },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "assistant_message", text: "lo" },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.200Z",
        item: { type: "user_message", text: "next" },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "projected" });

    expect(projected).toHaveLength(2);
    expect(projected[0]?.item).toEqual({
      type: "assistant_message",
      text: "Hello",
    });
    expect(projected[0]?.seqStart).toBe(1);
    expect(projected[0]?.seqEnd).toBe(2);
    expect(projected[0]?.sourceSeqRanges).toEqual([{ startSeq: 1, endSeq: 2 }]);
    expect(projected[0]?.collapsed).toContain("assistant_merge");
  });

  test("merges adjacent assistant chunks with the same message id in projected mode", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "assistant_message", text: "Hel", messageId: "msg-1" },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "assistant_message", text: "lo", messageId: "msg-1" },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "projected" });

    expect(projected).toHaveLength(1);
    expect(projected[0]?.item).toEqual({
      type: "assistant_message",
      text: "Hello",
      messageId: "msg-1",
    });
  });

  test("keeps assistant chunks separate across a steering user message so reload matches live view", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "assistant_message", text: "with the uncommit", messageId: "msg-1" },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "user_message", text: "keep going" },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.200Z",
        item: { type: "assistant_message", text: "ted changes.", messageId: "msg-1" },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "projected" });

    expect(projected.map((entry) => entry.item)).toEqual([
      { type: "assistant_message", text: "with the uncommit", messageId: "msg-1" },
      { type: "user_message", text: "keep going" },
      { type: "assistant_message", text: "ted changes.", messageId: "msg-1" },
    ]);
  });

  test("keeps text written after a tool call below it when both share a message id", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "assistant_message", text: "Let me check.", messageId: "msg-1" },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: {
          type: "tool_call",
          callId: "c1",
          name: "shell",
          status: "completed",
          detail: { type: "unknown", input: null, output: null },
          error: null,
        },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.200Z",
        item: { type: "assistant_message", text: "Found it.", messageId: "msg-1" },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "projected" });

    expect(projected.map((entry) => entry.item.type)).toEqual([
      "assistant_message",
      "tool_call",
      "assistant_message",
    ]);
  });

  test("keeps adjacent assistant chunks with different message ids separate in projected mode", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "assistant_message", text: "First answer.", messageId: "msg-1" },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "assistant_message", text: "Second answer.", messageId: "msg-2" },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "projected" });

    expect(projected).toHaveLength(2);
    expect(projected[0]?.item).toEqual({
      type: "assistant_message",
      text: "First answer.",
      messageId: "msg-1",
    });
    expect(projected[1]?.item).toEqual({
      type: "assistant_message",
      text: "Second answer.",
      messageId: "msg-2",
    });
  });

  test("merges adjacent reasoning chunks in projected mode", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "reasoning", text: "Step " },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "reasoning", text: "by step" },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.200Z",
        item: { type: "assistant_message", text: "done" },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "projected" });

    expect(projected).toHaveLength(2);
    expect(projected[0]?.item).toEqual({ type: "reasoning", text: "Step by step" });
    expect(projected[0]?.collapsed).toContain("reasoning_merge");
  });

  test("collapses tool lifecycle by callId and reports exact source seq ranges", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: {
          type: "tool_call",
          callId: "call_1",
          name: "shell",
          metadata: { intent: "Inspect files" },
          status: "running",
          error: null,
          detail: {
            type: "unknown",
            input: { cmd: "pwd" },
            output: null,
          },
        },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "assistant_message", text: "working" },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.200Z",
        item: {
          type: "tool_call",
          callId: "call_1",
          name: "shell",
          status: "completed",
          error: null,
          detail: {
            type: "unknown",
            input: { cmd: "pwd" },
            output: { stdout: "/tmp" },
          },
        },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "projected" });

    expect(projected).toHaveLength(2);
    const tool = projected[0];
    expect(tool?.item.type).toBe("tool_call");
    if (tool?.item.type === "tool_call") {
      expect(tool.item.status).toBe("completed");
      expect(tool.item.callId).toBe("call_1");
      expect(tool.item.metadata).toEqual({ intent: "Inspect files" });
    }
    expect(tool?.sourceSeqRanges).toEqual([
      { startSeq: 1, endSeq: 1 },
      { startSeq: 3, endSeq: 3 },
    ]);
    expect(tool?.collapsed).toContain("tool_lifecycle");
  });

  test("replaces plugin rows with the same identity across turns", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        turnId: "turn-1",
        timestamp: "2026-02-13T00:00:00.000Z",
        item: {
          type: "plugin",
          id: "review-1",
          pluginId: "review",
          kind: "review",
          version: 1,
          data: { status: "running" },
        },
      },
      {
        seq: 2,
        turnId: "turn-2",
        timestamp: "2026-02-13T00:00:00.100Z",
        item: {
          type: "plugin",
          id: "review-1",
          pluginId: "review",
          kind: "review",
          version: 1,
          data: { status: "complete" },
        },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "projected" });

    expect(projected).toHaveLength(1);
    expect(projected[0]?.item).toEqual(rows[1]?.item);
    expect(projected[0]?.turnId).toBe("turn-2");
    expect(projected[0]?.sourceSeqRanges).toEqual([{ startSeq: 1, endSeq: 2 }]);
    expect(projected[0]?.collapsed).toContain("identity");
  });

  test("returns canonical rows unchanged in canonical mode", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 10,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "assistant_message", text: "A" },
      },
      {
        seq: 11,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "assistant_message", text: "B" },
      },
    ];

    const projected = projectTimelineRows({ rows, mode: "canonical" });

    expect(projected).toHaveLength(2);
    expect(projected[0]?.item).toEqual(rows[0]?.item);
    expect(projected[1]?.item).toEqual(rows[1]?.item);
    expect(projected[0]?.collapsed).toEqual([]);
    expect(projected[1]?.collapsed).toEqual([]);
  });
});

describe("selectTimelineWindowByProjectedLimit", () => {
  test("tail limit selects canonical rows for the latest projected entries", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "assistant_message", text: "Hel" },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.010Z",
        item: { type: "assistant_message", text: "lo" },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.020Z",
        item: { type: "user_message", text: "next" },
      },
      {
        seq: 4,
        timestamp: "2026-02-13T00:00:00.030Z",
        item: { type: "assistant_message", text: "Wor" },
      },
      {
        seq: 5,
        timestamp: "2026-02-13T00:00:00.040Z",
        item: { type: "assistant_message", text: "ld" },
      },
    ];

    const selected = selectTimelineWindowByProjectedLimit({
      rows,
      direction: "tail",
      limit: 1,
    });

    expect(selected.minSeq).toBe(4);
    expect(selected.maxSeq).toBe(5);
    expect(selected.selectedRows.map((row) => row.seq)).toEqual([4, 5]);
    expect(selected.projectedEntries).toHaveLength(1);
    expect(selected.projectedEntries[0]?.item).toEqual({
      type: "assistant_message",
      text: "World",
    });
  });

  test("after limit selects canonical rows for the earliest projected entries", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 10,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "assistant_message", text: "A" },
      },
      {
        seq: 11,
        timestamp: "2026-02-13T00:00:00.010Z",
        item: { type: "assistant_message", text: "B" },
      },
      {
        seq: 12,
        timestamp: "2026-02-13T00:00:00.020Z",
        item: { type: "user_message", text: "u1" },
      },
      {
        seq: 13,
        timestamp: "2026-02-13T00:00:00.030Z",
        item: { type: "user_message", text: "u2" },
      },
    ];

    const selected = selectTimelineWindowByProjectedLimit({
      rows,
      direction: "after",
      limit: 2,
    });

    expect(selected.minSeq).toBe(10);
    expect(selected.maxSeq).toBe(12);
    expect(selected.selectedRows.map((row) => row.seq)).toEqual([10, 11, 12]);
    expect(selected.projectedEntries).toHaveLength(2);
  });

  test("uses max seqEnd across selected projected entries when tool lifecycle seqEnd is non-monotonic", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: {
          type: "tool_call",
          callId: "call_1",
          name: "shell",
          status: "running",
          error: null,
          detail: {
            type: "unknown",
            input: { cmd: "pwd" },
            output: null,
          },
        },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "assistant_message", text: "working" },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.200Z",
        item: {
          type: "tool_call",
          callId: "call_1",
          name: "shell",
          status: "completed",
          error: null,
          detail: {
            type: "unknown",
            input: { cmd: "pwd" },
            output: { stdout: "/tmp" },
          },
        },
      },
    ];

    const selected = selectTimelineWindowByProjectedLimit({
      rows,
      direction: "tail",
      limit: 2,
    });

    expect(selected.projectedEntries).toHaveLength(2);
    expect(selected.minSeq).toBe(1);
    expect(selected.maxSeq).toBe(3);
    expect(selected.selectedRows.map((row) => row.seq)).toEqual([1, 2, 3]);
  });

  test("expands projected entries for overlapping seq ranges", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: {
          type: "tool_call",
          callId: "call_1",
          name: "shell",
          status: "running",
          error: null,
          detail: {
            type: "unknown",
            input: { cmd: "pwd" },
            output: null,
          },
        },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "assistant_message", text: "work" },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.200Z",
        item: { type: "assistant_message", text: "ing" },
      },
      {
        seq: 4,
        timestamp: "2026-02-13T00:00:00.300Z",
        item: {
          type: "tool_call",
          callId: "call_1",
          name: "shell",
          status: "completed",
          error: null,
          detail: {
            type: "unknown",
            input: { cmd: "pwd" },
            output: { stdout: "/tmp" },
          },
        },
      },
    ];

    const selected = selectTimelineWindowByProjectedLimit({
      rows,
      direction: "after",
      limit: 1,
    });

    expect(selected.minSeq).toBe(1);
    expect(selected.maxSeq).toBe(4);
    expect(selected.selectedRows.map((row) => row.seq)).toEqual([1, 2, 3, 4]);
    expect(selected.projectedEntries).toHaveLength(2);
    expect(selected.projectedEntries.map((entry) => entry.item.type)).toEqual([
      "tool_call",
      "assistant_message",
    ]);
  });

  test("before direction selects the latest projected entries from the earlier window", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: "2026-02-13T00:00:00.000Z",
        item: { type: "assistant_message", text: "a" },
      },
      {
        seq: 2,
        timestamp: "2026-02-13T00:00:00.100Z",
        item: { type: "assistant_message", text: "b" },
      },
      {
        seq: 3,
        timestamp: "2026-02-13T00:00:00.200Z",
        item: { type: "user_message", text: "u1" },
      },
      {
        seq: 4,
        timestamp: "2026-02-13T00:00:00.300Z",
        item: { type: "user_message", text: "u2" },
      },
    ];

    const selected = selectTimelineWindowByProjectedLimit({
      rows,
      direction: "before",
      limit: 1,
    });

    expect(selected.minSeq).toBe(4);
    expect(selected.maxSeq).toBe(4);
    expect(selected.selectedRows.map((row) => row.seq)).toEqual([4]);
    expect(selected.projectedEntries).toHaveLength(1);
    expect(selected.projectedEntries[0]?.item).toEqual({
      type: "user_message",
      text: "u2",
    });
  });

  test("tail limit treats a repeated running tool call as one projected item", () => {
    const rows: AgentTimelineRow[] = [
      ...Array.from({ length: 6 }, (_, index) => ({
        seq: index + 1,
        timestamp: `2026-02-13T00:00:00.00${index}Z`,
        item: { type: "assistant_message" as const, text: `old ${index}` },
      })),
      ...Array.from({ length: 20 }, (_, index) => ({
        seq: index + 7,
        timestamp: `2026-02-13T00:00:01.0${index}Z`,
        item: {
          type: "tool_call" as const,
          callId: "call_1",
          name: "shell",
          status: "running" as const,
          error: null,
          detail: {
            type: "unknown" as const,
            input: { cmd: "sleep 10" },
            output: { progress: index },
          },
        },
      })),
    ];

    const selected = selectTimelineWindowByProjectedLimit({
      rows,
      direction: "tail",
      limit: 100,
    });

    const tools = selected.projectedEntries.filter((entry) => entry.item.type === "tool_call");
    expect(tools).toHaveLength(1);
    expect(tools[0]?.collapsed).toContain("tool_lifecycle");
    expect(selected.projectedEntries).toHaveLength(2);
  });
});

describe("selectProjectedTimelinePage", () => {
  function toolRow(seq: number, status: "running" | "completed"): AgentTimelineRow {
    return {
      seq,
      timestamp: new Date(1000 + seq).toISOString(),
      item: {
        type: "tool_call",
        callId: "call_1",
        name: "shell",
        status,
        error: null,
        detail: {
          type: "unknown",
          input: { cmd: "sleep 10" },
          output: status === "completed" ? { stdout: "done" } : null,
        },
      },
    };
  }

  test("whole-turn pages extend past the soft target and keep prompt jumps whole", () => {
    const rows: AgentTimelineRow[] = Array.from({ length: 125 }, (_, index) => ({
      seq: index + 1,
      timestamp: new Date(1000 + index).toISOString(),
      turnId: ["short", "long", "latest"][Number(index >= 3) + Number(index >= 123)],
      item: {
        type: "tool_call",
        callId: `tool-${index}`,
        name: "shell",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: null, output: null },
      },
    }));
    const tail = selectProjectedTimelinePage({
      rows,
      direction: "tail",
      limit: 40,
      wholeTurns: true,
    });
    expect(tail.entries.map((entry) => entry.seqStart)).toEqual(
      rows.slice(3).map((row) => row.seq),
    );
    expect(tail).toMatchObject({ startSeq: 4, endSeq: 125, hasOlder: true, hasNewer: false });
    const before = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: 124,
      limit: 40,
      wholeTurns: true,
    });
    expect(before.entries.map((entry) => entry.seqStart)).toEqual(
      rows.slice(3, 123).map((row) => row.seq),
    );
    expect(before.endSeq).toBe(123);
    const older = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: 4,
      limit: 40,
      wholeTurns: true,
    });
    expect(older.entries.map((entry) => entry.seqStart)).toEqual([1, 2, 3]);
    expect(older.hasOlder).toBe(false);
    const jump = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: 70,
      limit: 40,
      wholeTurns: true,
    });
    expect(jump.entries.map((entry) => entry.seqStart)).toEqual(
      rows.slice(3, 123).map((row) => row.seq),
    );
    expect(jump).toMatchObject({ startSeq: 4, endSeq: 123, hasOlder: true, hasNewer: true });
    const nearPreviousPrompt = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: 10,
      limit: 40,
      wholeTurns: true,
    });
    expect(nearPreviousPrompt).toMatchObject({ startSeq: 1, endSeq: 123 });
    expect(
      selectProjectedTimelinePage({ rows, direction: "tail", limit: 40 }).entries,
    ).toHaveLength(40);
  });

  test("whole-turn pages share short runs and use the same deterministic legacy triggers", () => {
    const rows: AgentTimelineRow[] = Array.from({ length: 24 }, (_, index) => ({
      seq: index + 1,
      timestamp: new Date(1000 + index).toISOString(),
      item:
        index % 2 === 0
          ? { type: "user_message", text: `prompt-${index}` }
          : { type: "assistant_message", text: `reply-${index}` },
    }));
    const page = selectProjectedTimelinePage({
      rows,
      direction: "tail",
      limit: 7,
      wholeTurns: true,
    });
    expect(page.entries.map((entry) => entry.seqStart)).toEqual([17, 18, 19, 20, 21, 22, 23, 24]);
    expect(
      selectProjectedTimelinePage({ rows, direction: "tail", limit: 0, wholeTurns: true }).entries,
    ).toHaveLength(24);
    rows.push({
      ...toolRow(25, "completed"),
      item: { ...toolRow(25, "completed").item, name: "heartbeat" } as AgentTimelineRow["item"],
    });
    rows.push({
      seq: 26,
      timestamp: new Date().toISOString(),
      item: { type: "assistant_message", text: "awake" },
    });
    expect(
      selectProjectedTimelinePage({
        rows,
        direction: "tail",
        limit: 1,
        wholeTurns: true,
      }).entries.map((entry) => entry.seqStart),
    ).toEqual([25, 26]);
  });

  test("whole-turn tails close interleaved source coverage without changing forward catch-up", () => {
    const rows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: new Date(1).toISOString(),
        turnId: "first",
        item: { type: "user_message", text: "go" },
      },
      { ...toolRow(2, "running"), turnId: "first" },
      {
        seq: 3,
        timestamp: new Date(3).toISOString(),
        turnId: "second",
        item: { type: "user_message", text: "next" },
      },
      {
        seq: 4,
        timestamp: new Date(4).toISOString(),
        turnId: "second",
        item: { type: "assistant_message", text: "done" },
      },
      { ...toolRow(5, "completed"), turnId: "first" },
    ];
    expect(
      selectProjectedTimelinePage({ rows, direction: "tail", limit: 1, wholeTurns: true }),
    ).toMatchObject({
      startSeq: 1,
      endSeq: 5,
      hasOlder: false,
      hasNewer: false,
    });
    expect(
      selectProjectedTimelinePage({
        rows,
        direction: "after",
        cursorSeq: 2,
        limit: 1,
        wholeTurns: true,
      }),
    ).toEqual(selectProjectedTimelinePage({ rows, direction: "after", cursorSeq: 2, limit: 1 }));
  });

  test("tail page returns full projected items instead of tool lifecycle deltas", () => {
    const rows: AgentTimelineRow[] = [
      { seq: 1, timestamp: "2026-02-13T00:00:00.000Z", item: { type: "user_message", text: "go" } },
      ...Array.from({ length: 120 }, (_, index) => toolRow(index + 2, "running")),
    ];

    const page = selectProjectedTimelinePage({ rows, direction: "tail", limit: 100 });

    expect(page.entries.map((entry) => entry.item.type)).toEqual(["user_message", "tool_call"]);
    expect(page.entries[1]?.collapsed).toContain("tool_lifecycle");
    expect(page.entries[1]?.sourceSeqRanges).toEqual([{ startSeq: 2, endSeq: 121 }]);
    expect(page.startSeq).toBe(1);
    expect(page.endSeq).toBe(121);
    expect(page.hasNewer).toBe(false);
  });

  test("after page includes a full projected tool item when only its update is new", () => {
    const rows: AgentTimelineRow[] = [
      toolRow(10, "running"),
      {
        seq: 11,
        timestamp: "2026-02-13T00:00:00.011Z",
        item: { type: "assistant_message", text: "working" },
      },
      toolRow(250, "completed"),
    ];

    const page = selectProjectedTimelinePage({
      rows,
      direction: "after",
      cursorSeq: 249,
      limit: 100,
    });

    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]?.item.type).toBe("tool_call");
    expect(page.entries[0]?.seqStart).toBe(10);
    expect(page.entries[0]?.seqEnd).toBe(250);
    expect(page.entries[0]?.sourceSeqRanges).toEqual([
      { startSeq: 10, endSeq: 10 },
      { startSeq: 250, endSeq: 250 },
    ]);
    expect(page.startSeq).toBe(250);
    expect(page.endSeq).toBe(250);
  });

  test("after page cursor advances only through contiguously covered seqs", () => {
    const rows: AgentTimelineRow[] = [
      toolRow(1, "running"),
      ...Array.from({ length: 498 }, (_, index) => ({
        seq: index + 2,
        timestamp: new Date(2000 + index).toISOString(),
        item: { type: "user_message" as const, text: `middle ${index + 2}` },
      })),
      toolRow(500, "completed"),
      ...Array.from({ length: 101 }, (_, index) => ({
        seq: index + 501,
        timestamp: new Date(3000 + index).toISOString(),
        item: { type: "user_message" as const, text: `later ${index + 501}` },
      })),
    ];

    const page = selectProjectedTimelinePage({
      rows,
      direction: "after",
      cursorSeq: 0,
      limit: 100,
    });

    expect(page.entries[0]?.item.type).toBe("tool_call");
    expect(
      page.entries.some((entry) => entry.item.type === "user_message" && entry.seqStart === 101),
    ).toBe(false);
    expect(page.endSeq).toBe(100);
    expect(page.hasNewer).toBe(true);
  });

  test("after limit counts projected entries while preserving their canonical sequence coverage", () => {
    const rows: AgentTimelineRow[] = [
      ...Array.from({ length: 200 }, (_, index) => ({
        seq: index + 1,
        timestamp: new Date(1000 + index).toISOString(),
        item: { type: "assistant_message" as const, text: "x" },
      })),
      ...Array.from({ length: 150 }, (_, index) => ({
        seq: index + 201,
        timestamp: new Date(2000 + index).toISOString(),
        item: { type: "user_message" as const, text: `message ${index + 1}` },
      })),
    ];

    const page = selectProjectedTimelinePage({
      rows,
      direction: "after",
      cursorSeq: 0,
      limit: 100,
    });

    expect({
      entryCount: page.entries.length,
      firstEntry: page.entries[0],
      lastEntry: page.entries.at(-1),
      startSeq: page.startSeq,
      endSeq: page.endSeq,
      hasNewer: page.hasNewer,
    }).toEqual({
      entryCount: 100,
      firstEntry: {
        item: {
          type: "assistant_message",
          text: "x".repeat(200),
        },
        timestamp: new Date(1199).toISOString(),
        seqStart: 1,
        seqEnd: 200,
        sourceSeqRanges: [{ startSeq: 1, endSeq: 200 }],
        collapsed: ["assistant_merge"],
      },
      lastEntry: {
        item: { type: "user_message", text: "message 99" },
        timestamp: new Date(2098).toISOString(),
        seqStart: 299,
        seqEnd: 299,
        sourceSeqRanges: [{ startSeq: 299, endSeq: 299 }],
        collapsed: [],
      },
      startSeq: 1,
      endSeq: 299,
      hasNewer: true,
    });
  });

  test("before limit counts projected entries without repeating a merged assistant", () => {
    const rows: AgentTimelineRow[] = [
      ...Array.from({ length: 80 }, (_, index) => ({
        seq: index + 1,
        timestamp: new Date(1000 + index).toISOString(),
        item: { type: "assistant_message" as const, text: "x" },
      })),
      ...Array.from({ length: 4 }, (_, index) => ({
        seq: index + 81,
        timestamp: new Date(2000 + index).toISOString(),
        item: { type: "user_message" as const, text: `message ${index + 1}` },
      })),
    ];

    const newest = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: 85,
      limit: 2,
    });
    const middle = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: newest.startSeq ?? 0,
      limit: 2,
    });
    const oldest = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: middle.startSeq ?? 0,
      limit: 2,
    });
    const exhausted = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: oldest.startSeq ?? 0,
      limit: 2,
    });

    const pageSummaries = [];
    for (const page of [newest, middle, oldest]) {
      pageSummaries.push({
        entryTypes: page.entries.map((entry) => entry.item.type),
        startSeq: page.startSeq,
        endSeq: page.endSeq,
        hasOlder: page.hasOlder,
      });
    }
    expect(pageSummaries).toEqual([
      { entryTypes: ["user_message", "user_message"], startSeq: 83, endSeq: 84, hasOlder: true },
      { entryTypes: ["user_message", "user_message"], startSeq: 81, endSeq: 82, hasOlder: true },
      { entryTypes: ["assistant_message"], startSeq: 1, endSeq: 80, hasOlder: false },
    ]);
    expect(exhausted.entries).toEqual([]);
  });

  test("before pages place a full wide tool on the page containing its projected anchor", () => {
    const rows: AgentTimelineRow[] = [
      toolRow(1, "running"),
      ...Array.from({ length: 498 }, (_, index) => ({
        seq: index + 2,
        timestamp: new Date(2000 + index).toISOString(),
        item: { type: "user_message" as const, text: `middle ${index + 2}` },
      })),
      toolRow(500, "completed"),
    ];

    const newestPage = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: 500,
      limit: 100,
    });
    const anchoredPage = selectProjectedTimelinePage({
      rows,
      direction: "before",
      cursorSeq: 101,
      limit: 100,
    });

    expect(newestPage.entries).toHaveLength(100);
    expect(newestPage.entries.some((entry) => entry.item.type === "tool_call")).toBe(false);
    expect(newestPage.startSeq).toBe(400);
    expect(newestPage.endSeq).toBe(499);
    expect(newestPage.hasOlder).toBe(true);

    expect(anchoredPage.entries).toHaveLength(100);
    expect(anchoredPage.entries[0]?.item.type).toBe("tool_call");
    expect(anchoredPage.entries[0]?.seqStart).toBe(1);
    expect(anchoredPage.entries[0]?.seqEnd).toBe(500);
    expect(anchoredPage.startSeq).toBe(1);
    expect(anchoredPage.endSeq).toBe(100);
    expect(anchoredPage.hasOlder).toBe(false);
  });

  test("tail page includes a wide tool when its completion is the newest seq", () => {
    const rows: AgentTimelineRow[] = [
      toolRow(1, "running"),
      ...Array.from({ length: 499 }, (_, index) => ({
        seq: index + 2,
        timestamp: new Date(2000 + index).toISOString(),
        item: { type: "user_message" as const, text: `middle ${index + 2}` },
      })),
      toolRow(501, "completed"),
    ];

    const page = selectProjectedTimelinePage({ rows, direction: "tail", limit: 100 });

    expect(page.entries.some((entry) => entry.item.type === "tool_call")).toBe(true);
    expect(page.endSeq).toBe(501);
  });
});

describe("selectProjectedEntriesAfter", () => {
  function makeEntry(id: number, sourceSeqRanges: TimelineSeqRange[]): TimelineProjectionEntry {
    const seqStart = sourceSeqRanges[0]?.startSeq ?? 0;
    const seqEnd = sourceSeqRanges.at(-1)?.endSeq ?? seqStart;
    return {
      item: { type: "user_message", text: `entry-${id}` },
      timestamp: new Date(1000 + id).toISOString(),
      seqStart,
      seqEnd,
      sourceSeqRanges,
      collapsed: [],
    };
  }

  function baselineSelectProjectedEntriesAfter(input: {
    entries: readonly TimelineProjectionEntry[];
    covered?: readonly TimelineSeqRange[];
    startSeq: number;
    maxSeq: number;
    limit: number;
  }): { entries: TimelineProjectionEntry[]; endSeq: number | null } {
    const firstInRange = (entry: TimelineProjectionEntry): number | null => {
      for (const range of entry.sourceSeqRanges) {
        const firstSeq = Math.max(range.startSeq, input.startSeq);
        if (firstSeq <= Math.min(range.endSeq, input.maxSeq)) return firstSeq;
      }
      return null;
    };
    const eligible = input.entries
      .map((entry, index) => ({
        entry,
        index,
        firstSourceSeq: firstInRange(entry),
      }))
      .filter(
        (
          candidate,
        ): candidate is {
          entry: TimelineProjectionEntry;
          index: number;
          firstSourceSeq: number;
        } => candidate.firstSourceSeq !== null,
      )
      .sort(
        (left, right) => left.firstSourceSeq - right.firstSourceSeq || left.index - right.index,
      );
    const selected = input.limit === 0 ? eligible : eligible.slice(0, input.limit);
    const selectedEntries = selected
      .sort((left, right) => left.index - right.index)
      .map((candidate) => candidate.entry);
    const covered = input.covered ?? [];
    if (selectedEntries.length === 0 && covered.length === 0) return { entries: [], endSeq: null };

    const selectedRanges = [
      ...selectedEntries.flatMap((entry) => entry.sourceSeqRanges),
      ...covered,
    ].sort((left, right) => left.startSeq - right.startSeq || left.endSeq - right.endSeq);
    let endSeq = input.startSeq - 1;
    for (const range of selectedRanges) {
      if (range.endSeq <= endSeq) continue;
      if (range.startSeq > endSeq + 1) break;
      endSeq = Math.min(range.endSeq, input.maxSeq);
    }

    return {
      entries: selectedEntries,
      endSeq: endSeq >= input.startSeq ? endSeq : null,
    };
  }

  test("handles ordered append-only entries for limit = 0 and limit > 0", () => {
    const entries = Array.from({ length: 20 }, (_, i) =>
      makeEntry(i, [{ startSeq: i * 2 + 1, endSeq: i * 2 + 2 }]),
    );

    const unlimited = selectProjectedEntriesAfter({
      entries,
      startSeq: 5,
      maxSeq: 40,
      limit: 0,
    });
    expect(unlimited).toEqual(
      baselineSelectProjectedEntriesAfter({ entries, startSeq: 5, maxSeq: 40, limit: 0 }),
    );
    expect(unlimited.entries).toHaveLength(18);
    expect(unlimited.endSeq).toBe(40);

    const limited = selectProjectedEntriesAfter({
      entries,
      startSeq: 5,
      maxSeq: 40,
      limit: 4,
    });
    expect(limited).toEqual(
      baselineSelectProjectedEntriesAfter({ entries, startSeq: 5, maxSeq: 40, limit: 4 }),
    );
    expect(limited.entries).toHaveLength(4);
    expect(limited.endSeq).toBe(12);
  });

  test("handles unsorted and interleaved entries with bounded top-K selection", () => {
    const entries: TimelineProjectionEntry[] = [
      makeEntry(0, [
        { startSeq: 1, endSeq: 1 },
        { startSeq: 50, endSeq: 50 },
      ]),
      makeEntry(1, [{ startSeq: 10, endSeq: 12 }]),
      makeEntry(2, [{ startSeq: 5, endSeq: 6 }]),
      makeEntry(3, [
        { startSeq: 2, endSeq: 2 },
        { startSeq: 7, endSeq: 9 },
      ]),
      makeEntry(4, [{ startSeq: 3, endSeq: 4 }]),
    ];

    for (const limit of [0, 1, 2, 3, 4, 5, 10]) {
      for (const startSeq of [1, 3, 5, 8, 50]) {
        const input = { entries, startSeq, maxSeq: 60, limit };
        expect(selectProjectedEntriesAfter(input)).toEqual(
          baselineSelectProjectedEntriesAfter(input),
        );
      }
    }
  });

  test("breaks ties on equal firstSourceSeq by smaller input index", () => {
    // Entries 0..4 all have firstSourceSeq = 10; entry 5 has firstSourceSeq = 5
    // to force top-K heap eviction of the highest-index tie first.
    const entries: TimelineProjectionEntry[] = [
      makeEntry(0, [{ startSeq: 10, endSeq: 10 }]),
      makeEntry(1, [{ startSeq: 10, endSeq: 11 }]),
      makeEntry(2, [{ startSeq: 10, endSeq: 12 }]),
      makeEntry(3, [{ startSeq: 5, endSeq: 9 }]),
      makeEntry(4, [{ startSeq: 10, endSeq: 13 }]),
      makeEntry(5, [{ startSeq: 5, endSeq: 5 }]),
    ];

    for (const limit of [0, 1, 2, 3, 4, 5]) {
      const input = { entries, startSeq: 5, maxSeq: 20, limit };
      const actual = selectProjectedEntriesAfter(input);
      const expected = baselineSelectProjectedEntriesAfter(input);
      expect(actual).toEqual(expected);
    }

    // Specifically verify limit = 3 keeps both seq=5 entries (indices 3, 5) plus index 0 (seq=10).
    const top3 = selectProjectedEntriesAfter({ entries, startSeq: 5, maxSeq: 20, limit: 3 });
    expect(top3.entries).toEqual([entries[0], entries[3], entries[5]]);
  });

  test("handles boundary conditions and covered ranges including gap bridging", () => {
    const entries = [
      makeEntry(0, [{ startSeq: 1, endSeq: 3 }]),
      makeEntry(1, [{ startSeq: 6, endSeq: 8 }]),
      makeEntry(2, [{ startSeq: 9, endSeq: 12 }]),
    ];

    // startSeq > maxSeq returns empty even when covered ranges exist
    expect(
      selectProjectedEntriesAfter({
        entries,
        covered: [{ startSeq: 1, endSeq: 20 }],
        startSeq: 15,
        maxSeq: 10,
        limit: 5,
      }),
    ).toEqual({ entries: [], endSeq: null });

    // startSeq === maxSeq inside an existing range
    expect(
      selectProjectedEntriesAfter({
        entries,
        startSeq: 2,
        maxSeq: 2,
        limit: 5,
      }),
    ).toEqual({ entries: [entries[0]], endSeq: 2 });

    // Interleaved covered range bridges the [4, 5] gap after selectedEntries
    expect(
      selectProjectedEntriesAfter({
        entries,
        covered: [{ startSeq: 4, endSeq: 5 }],
        startSeq: 1,
        maxSeq: 10,
        limit: 0,
      }),
    ).toEqual({ entries, endSeq: 10 });

    // Covered-only (no active entries)
    expect(
      selectProjectedEntriesAfter({
        entries: [],
        covered: [
          { startSeq: 10, endSeq: 12 },
          { startSeq: 5, endSeq: 9 },
        ],
        startSeq: 5,
        maxSeq: 15,
        limit: 10,
      }),
    ).toEqual({ entries: [], endSeq: 12 });
  });

  test("matches baseline across randomized permutations, multi-range entries, and limits", () => {
    let seed = 0x1234_5678;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x1_0000_0000;
    };

    for (let trial = 0; trial < 40; trial++) {
      const count = 1 + Math.floor(nextRand() * 35);
      const entries: TimelineProjectionEntry[] = [];
      for (let i = 0; i < count; i++) {
        const rangeCount = 1 + Math.floor(nextRand() * 3);
        const ranges: TimelineSeqRange[] = [];
        let base = 1 + Math.floor(nextRand() * 30);
        for (let r = 0; r < rangeCount; r++) {
          const len = Math.floor(nextRand() * 4);
          ranges.push({ startSeq: base, endSeq: base + len });
          base += len + 2 + Math.floor(nextRand() * 10);
        }
        entries.push(makeEntry(i, ranges));
      }

      const coveredCount = Math.floor(nextRand() * 4);
      const covered: TimelineSeqRange[] = [];
      for (let c = 0; c < coveredCount; c++) {
        const start = 1 + Math.floor(nextRand() * 35);
        covered.push({ startSeq: start, endSeq: start + Math.floor(nextRand() * 4) });
      }

      const startSeq = 1 + Math.floor(nextRand() * 25);
      const maxSeq = startSeq - 2 + Math.floor(nextRand() * 40);

      for (const limit of [0, 1, 2, 5, 12, count + 5]) {
        const input = { entries, covered, startSeq, maxSeq, limit };
        const actual = selectProjectedEntriesAfter(input);
        const expected = baselineSelectProjectedEntriesAfter(input);
        expect(actual.endSeq).toBe(expected.endSeq);
        expect(actual.entries).toEqual(expected.entries);
      }
    }
  });
});

describe("TimelineProjection constructor sourceRanges ordering", () => {
  test("produces identical paging for ordered append-only and interleaved tool-lifecycle rows", () => {
    const orderedRows: AgentTimelineRow[] = Array.from({ length: 100 }, (_, i) => ({
      seq: i + 1,
      timestamp: new Date(1000 + i).toISOString(),
      item: { type: "user_message", text: `msg-${i + 1}` },
    }));

    const orderedProjection = new TimelineProjection(orderedRows);
    const orderedPage = orderedProjection.selectPage({
      bounds: { minSeq: 1, maxSeq: 100 },
      direction: "after",
      cursorSeq: 10,
      limit: 20,
    });
    expect(orderedPage.entries).toHaveLength(20);
    expect(orderedPage.startSeq).toBe(11);
    expect(orderedPage.endSeq).toBe(30);
    expect(orderedProjection.getLastItem(100)).toEqual({ type: "user_message", text: "msg-100" });

    // Interleaved tool_call creates non-monotonic sourceRanges across rows before sorting.
    const interleavedRows: AgentTimelineRow[] = [
      {
        seq: 1,
        timestamp: new Date(1001).toISOString(),
        item: {
          type: "tool_call",
          callId: "wide-tool",
          name: "shell",
          status: "running",
          error: null,
          detail: { type: "unknown", input: null, output: null },
        },
      },
      {
        seq: 2,
        timestamp: new Date(1002).toISOString(),
        item: { type: "user_message", text: "middle-1" },
      },
      {
        seq: 3,
        timestamp: new Date(1003).toISOString(),
        item: { type: "user_message", text: "middle-2" },
      },
      {
        seq: 4,
        timestamp: new Date(1004).toISOString(),
        item: {
          type: "tool_call",
          callId: "wide-tool",
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "unknown", input: null, output: { ok: true } },
        },
      },
    ];

    const interleavedProjection = new TimelineProjection(interleavedRows);
    const afterMiddle = interleavedProjection.selectPage({
      bounds: { minSeq: 1, maxSeq: 4 },
      direction: "after",
      cursorSeq: 2,
      limit: 2,
    });
    expect(afterMiddle.entries.map((e) => e.seqStart)).toEqual([1, 3]);
    expect(afterMiddle.endSeq).toBe(4);
    expect(interleavedProjection.getLastItem(4)?.type).toBe("tool_call");
  });
});
