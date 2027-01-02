import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import type { AgentTurnTiming } from "@getpaseo/protocol/messages";

import { createTempDirSync, removeTempDirSync } from "../../test-utils/temp-dir.js";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";

function tmpCwd(): string {
  return createTempDirSync("daemon-e2e-");
}

async function appendToolLifecycleAcrossCursor(
  ctx: DaemonTestContext,
  agentId: string,
): Promise<void> {
  await ctx.daemon.daemon.agentManager.appendTimelineItem(agentId, {
    type: "tool_call",
    callId: "call_1",
    name: "shell",
    status: "running",
    error: null,
    detail: {
      type: "unknown",
      input: { cmd: "sleep 10" },
      output: null,
    },
  });
  for (let seq = 2; seq <= 249; seq += 1) {
    await ctx.daemon.daemon.agentManager.appendTimelineItem(agentId, {
      type: "assistant_message",
      text: `background ${seq}`,
    });
  }
  await ctx.daemon.daemon.agentManager.appendTimelineItem(agentId, {
    type: "tool_call",
    callId: "call_1",
    name: "shell",
    status: "completed",
    error: null,
    detail: {
      type: "unknown",
      input: { cmd: "sleep 10" },
      output: { stdout: "done" },
    },
  });
}

describe("daemon E2E - timeline window", () => {
  let ctx: DaemonTestContext;

  beforeEach(async () => {
    ctx = await createDaemonTestContext();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx.cleanup();
  }, 60_000);

  test.each([false, true])(
    "returns only page-scoped timings with wholeTurns=%s",
    async (wholeTurns) => {
      const cwd = tmpCwd();
      try {
        const agent = await ctx.client.createAgent({
          provider: "codex",
          cwd,
          title: "Turn timing",
        });
        expect(ctx.client.getLastServerInfoMessage()?.features?.agentTurnTiming).toBe(true);
        expect(ctx.client.getLastServerInfoMessage()?.features?.wholeTurnTimeline).toBe(true);
        await ctx.client.sendMessage(agent.id, "Respond with exactly: FIRST");
        expect((await ctx.client.waitForFinish(agent.id, 5_000)).status).toBe("idle");
        await ctx.client.sendMessage(agent.id, "Respond with exactly: SECOND");
        expect((await ctx.client.waitForFinish(agent.id, 5_000)).status).toBe("idle");
        const tail = await ctx.client.fetchAgentTimeline(agent.id, {
          direction: "tail",
          limit: 1,
          wholeTurns,
        });
        expect(tail.turnTimings).toHaveLength(1);
        expect(tail.turnTimings![0]).toMatchObject({
          turnId: tail.entries[0]!.turnId,
          status: "turn_completed",
        });
        const latest = tail.turnTimings![0]!;
        expect(Date.parse(latest.completedAt)).toBeGreaterThanOrEqual(Date.parse(latest.startedAt));
        const older = await ctx.client.fetchAgentTimeline(agent.id, {
          direction: "before",
          cursor: tail.startCursor!,
          limit: 0,
          wholeTurns,
        });
        expect(older.turnTimings!.some((timing) => timing.turnId !== latest.turnId)).toBe(true);
        const after = await ctx.client.fetchAgentTimeline(agent.id, {
          direction: "after",
          cursor: tail.endCursor!,
          limit: 1,
        });
        expect(after.entries).toEqual([]);
        expect(after.turnTimings).toEqual([]);
      } finally {
        removeTempDirSync(cwd);
      }
    },
  );

  test("associates a rehydrated assistant message with stored timing without a runtime turn ID", async () => {
    const cwd = tmpCwd();
    try {
      const agent = await ctx.client.createAgent({
        provider: "codex",
        cwd,
        title: "Rehydrated timing",
      });
      const timing = {
        turnId: "previous-runtime-turn",
        startedAt: "2026-10-15T08:00:00.000Z",
        completedAt: "2026-10-15T08:00:12.000Z",
        status: "turn_completed",
        messageIds: ["provider-reply"],
      } satisfies AgentTurnTiming;
      await ctx.daemon.daemon.agentStorage.recordTurnTiming({ agentId: agent.id, timing });
      await ctx.daemon.daemon.agentManager.appendTimelineItem(agent.id, {
        type: "assistant_message",
        text: "rehydrated reply",
        messageId: "provider-reply",
      });
      const page = await ctx.client.fetchAgentTimeline(agent.id, { limit: 1 });
      expect(page.entries[0]!.turnId).toBeUndefined();
      expect(page.turnTimings).toEqual([timing]);
    } finally {
      removeTempDirSync(cwd);
    }
  });

  test("canonical tail limit returns one finalized committed assistant row at the window boundary", async () => {
    const cwd = tmpCwd();
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd,
      title: "Timeline Window Boundary Test",
      modeId: "full-access",
    });

    const expected = "READY";
    await ctx.client.sendMessage(agent.id, `Respond with exactly: ${expected}`);
    const finalState = await ctx.client.waitForFinish(agent.id, 5_000);
    expect(finalState.status).toBe("idle");

    const timeline = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 1,
      projection: "canonical",
    });

    const assistantTexts = timeline.entries
      .filter((entry) => entry.item.type === "assistant_message")
      .map((entry) => entry.item.text);

    expect(assistantTexts).toEqual([expected]);
    expect(timeline.startCursor?.seq).toBe(timeline.endCursor?.seq);
  }, 30_000);

  test("canonical tail limit does not widen to full history once boundary is resolved", async () => {
    const cwd = tmpCwd();
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd,
      title: "Timeline Window Scope Test",
      modeId: "full-access",
    });

    await ctx.client.sendMessage(agent.id, "Respond with exactly: FIRST");
    expect((await ctx.client.waitForFinish(agent.id, 5_000)).status).toBe("idle");

    const expected = "SECOND";
    await ctx.daemon.daemon.agentManager.appendTimelineItem(agent.id, {
      type: "user_message",
      text: "next",
    });
    await ctx.client.sendMessage(agent.id, `Respond with exactly: ${expected}`);
    expect((await ctx.client.waitForFinish(agent.id, 5_000)).status).toBe("idle");

    const timeline = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 1,
      projection: "canonical",
    });

    const assistantTexts = timeline.entries
      .filter((entry) => entry.item.type === "assistant_message")
      .map((entry) => entry.item.text);

    expect(assistantTexts.join("")).toBe(expected);
    expect(timeline.hasOlder).toBe(true);
    expect(timeline.startCursor?.seq).toBeGreaterThan(1);
  }, 30_000);

  test("timeline fetch returns one projected in-progress tool call instead of lifecycle deltas", async () => {
    const cwd = tmpCwd();
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd,
      title: "Timeline Tool Projection Test",
      modeId: "full-access",
    });

    await ctx.daemon.daemon.agentManager.appendTimelineItem(agent.id, {
      type: "user_message",
      text: "run the tool",
    });
    for (let index = 0; index < 120; index += 1) {
      await ctx.daemon.daemon.agentManager.appendTimelineItem(agent.id, {
        type: "tool_call",
        callId: "call_1",
        name: "shell",
        status: "running",
        error: null,
        detail: {
          type: "unknown",
          input: { cmd: "sleep 10" },
          output: { progress: index },
        },
      });
    }

    const timeline = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 100,
      projection: "projected",
    });

    const toolEntries = timeline.entries.filter((entry) => entry.item.type === "tool_call");
    expect(timeline.projection).toBe("projected");
    expect(timeline.entries.map((entry) => entry.item.type)).toEqual(["user_message", "tool_call"]);
    expect(toolEntries).toHaveLength(1);
    expect(toolEntries[0]?.collapsed).toContain("tool_lifecycle");
    expect(toolEntries[0]?.sourceSeqRanges).toEqual([{ startSeq: 2, endSeq: 121 }]);
    expect(timeline.endCursor?.seq).toBe(121);
  });

  test("legacy canonical requests return full projected items after the cursor", async () => {
    const cwd = tmpCwd();
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd,
      title: "Timeline Canonical Catch-up Test",
      modeId: "full-access",
    });

    await appendToolLifecycleAcrossCursor(ctx, agent.id);

    const baseline = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 0,
    });
    const timeline = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "after",
      cursor: { epoch: baseline.epoch, seq: 249 },
      limit: 100,
      projection: "canonical",
    });

    expect(timeline.projection).toBe("projected");
    expect(timeline.entries).toHaveLength(1);
    expect(timeline.startCursor?.seq).toBe(250);
    expect(timeline.endCursor?.seq).toBe(250);
    expect(timeline.entries[0]?.seqStart).toBe(1);
    expect(timeline.entries[0]?.seqEnd).toBe(250);
    expect(timeline.entries[0]?.sourceSeqRanges).toEqual([
      { startSeq: 1, endSeq: 1 },
      { startSeq: 250, endSeq: 250 },
    ]);
    expect(timeline.entries[0]?.item.type).toBe("tool_call");
  });

  test("projected after fetch returns the full projected tool item for a new lifecycle update", async () => {
    const cwd = tmpCwd();
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd,
      title: "Timeline Tool Catch-up Test",
      modeId: "full-access",
    });

    await appendToolLifecycleAcrossCursor(ctx, agent.id);

    const baseline = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 0,
    });
    const timeline = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "after",
      cursor: { epoch: baseline.epoch, seq: 249 },
      limit: 100,
      projection: "projected",
    });

    expect(timeline.projection).toBe("projected");
    expect(timeline.entries).toHaveLength(1);
    expect(timeline.startCursor?.seq).toBe(250);
    expect(timeline.endCursor?.seq).toBe(250);
    expect(timeline.entries[0]?.seqStart).toBe(1);
    expect(timeline.entries[0]?.seqEnd).toBe(250);
    expect(timeline.entries[0]?.sourceSeqRanges).toEqual([
      { startSeq: 1, endSeq: 1 },
      { startSeq: 250, endSeq: 250 },
    ]);
    expect(timeline.entries[0]?.item.type).toBe("tool_call");
  });

  test("reset timeline fetch reports older history when the reset slice starts after window min", async () => {
    const cwd = tmpCwd();
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd,
      title: "Timeline Reset HasOlder Test",
      modeId: "full-access",
    });

    for (let seq = 1; seq <= 600; seq += 1) {
      await ctx.daemon.daemon.agentManager.appendTimelineItem(agent.id, {
        type: "user_message",
        text: `row ${seq}`,
      });
    }

    const timeline = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      cursor: { epoch: "stale-epoch", seq: 600 },
      limit: 200,
    });

    expect(timeline.reset).toBe(true);
    expect(timeline.staleCursor).toBe(true);
    expect(timeline.startCursor?.seq).toBeGreaterThan(timeline.window.minSeq);
    expect(timeline.hasOlder).toBe(true);
  });

  test("tail fetch does not re-fetch full plain chat history", async () => {
    const cwd = tmpCwd();
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd,
      title: "Timeline Tail Bounded Fetch Test",
      modeId: "full-access",
    });
    for (let seq = 1; seq <= 600; seq += 1) {
      await ctx.daemon.daemon.agentManager.appendTimelineItem(agent.id, {
        type: "user_message",
        text: `row ${seq}`,
      });
    }

    const timeline = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 100,
    });

    expect(timeline.entries).toHaveLength(100);
    expect(timeline.startCursor?.seq).toBe(501);
    expect(timeline.endCursor?.seq).toBe(600);
    expect(timeline.hasOlder).toBe(true);
  });

  test("after fetch does not re-fetch full plain chat history", async () => {
    const cwd = tmpCwd();
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd,
      title: "Timeline After Bounded Fetch Test",
      modeId: "full-access",
    });
    for (let seq = 1; seq <= 600; seq += 1) {
      await ctx.daemon.daemon.agentManager.appendTimelineItem(agent.id, {
        type: "user_message",
        text: `row ${seq}`,
      });
    }
    const epoch = (
      await ctx.daemon.daemon.agentManager.fetchTimeline(agent.id, {
        direction: "tail",
        limit: 1,
      })
    ).epoch;

    const timeline = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "after",
      cursor: { epoch, seq: 300 },
      limit: 100,
    });

    expect(timeline.entries).toHaveLength(100);
    expect(timeline.startCursor?.seq).toBe(301);
    expect(timeline.endCursor?.seq).toBe(400);
    expect(timeline.hasNewer).toBe(true);
  });

  test("projected after limit returns 100 projected entries with their canonical coverage", async () => {
    const cwd = tmpCwd();
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd,
      title: "Timeline Projected Page Limit Test",
      modeId: "full-access",
    });
    for (let seq = 1; seq <= 200; seq += 1) {
      await ctx.daemon.daemon.agentManager.appendTimelineItem(agent.id, {
        type: "assistant_message",
        text: "x",
      });
    }
    for (let seq = 201; seq <= 350; seq += 1) {
      await ctx.daemon.daemon.agentManager.appendTimelineItem(agent.id, {
        type: "user_message",
        text: `message ${seq - 200}`,
      });
    }
    const epoch = (
      await ctx.daemon.daemon.agentManager.fetchTimeline(agent.id, {
        direction: "tail",
        limit: 1,
      })
    ).epoch;

    const timeline = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "after",
      cursor: { epoch, seq: 0 },
      limit: 100,
      projection: "projected",
    });

    expect({
      entryCount: timeline.entries.length,
      firstEntry: timeline.entries[0],
      lastEntry: timeline.entries.at(-1),
      startCursor: timeline.startCursor,
      endCursor: timeline.endCursor,
      hasNewer: timeline.hasNewer,
    }).toEqual({
      entryCount: 100,
      firstEntry: {
        provider: "codex",
        item: { type: "assistant_message", text: "x".repeat(200) },
        timestamp: expect.any(String),
        seqStart: 1,
        seqEnd: 200,
        sourceSeqRanges: [{ startSeq: 1, endSeq: 200 }],
        collapsed: ["assistant_merge"],
      },
      lastEntry: {
        provider: "codex",
        item: { type: "user_message", text: "message 99" },
        timestamp: expect.any(String),
        seqStart: 299,
        seqEnd: 299,
        sourceSeqRanges: [{ startSeq: 299, endSeq: 299 }],
        collapsed: [],
      },
      startCursor: { epoch, seq: 1 },
      endCursor: { epoch, seq: 299 },
      hasNewer: true,
    });
  });

  test("projected empty after fetch preserves older history availability", async () => {
    const cwd = tmpCwd();
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd,
      title: "Timeline Empty After HasOlder Test",
      modeId: "full-access",
    });
    for (let seq = 1; seq <= 160; seq += 1) {
      await ctx.daemon.daemon.agentManager.appendTimelineItem(agent.id, {
        type: "user_message",
        text: `row ${seq}`,
      });
    }

    const tail = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 100,
      projection: "projected",
    });
    expect(tail.hasOlder).toBe(true);
    expect(tail.startCursor?.seq).toBe(61);
    expect(tail.endCursor?.seq).toBe(160);

    const after = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "after",
      cursor: { epoch: tail.epoch, seq: tail.endCursor?.seq ?? 160 },
      limit: 100,
      projection: "projected",
    });

    expect(after.entries).toHaveLength(0);
    expect(after.hasOlder).toBe(true);
  });

  test("before fetch does not re-fetch full plain chat history", async () => {
    const cwd = tmpCwd();
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd,
      title: "Timeline Before Bounded Fetch Test",
      modeId: "full-access",
    });
    for (let seq = 1; seq <= 600; seq += 1) {
      await ctx.daemon.daemon.agentManager.appendTimelineItem(agent.id, {
        type: "user_message",
        text: `row ${seq}`,
      });
    }
    const epoch = (
      await ctx.daemon.daemon.agentManager.fetchTimeline(agent.id, {
        direction: "tail",
        limit: 1,
      })
    ).epoch;

    const timeline = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "before",
      cursor: { epoch, seq: 501 },
      limit: 100,
    });

    expect(timeline.entries).toHaveLength(100);
    expect(timeline.startCursor?.seq).toBe(401);
    expect(timeline.endCursor?.seq).toBe(500);
    expect(timeline.hasOlder).toBe(true);
  });

  test("before without mergeWindow stops at cursor - 1 while prompt jump with mergeWindow completes target turn", async () => {
    const cwd = tmpCwd();
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd,
      title: "Timeline Before Partition And Prompt Jump Test",
      modeId: "full-access",
    });
    const manager = ctx.daemon.daemon.agentManager;
    for (const [turnId, prompt] of [
      ["t1", "first"],
      ["t2", "second"],
      ["t3", "third"],
    ] as const) {
      await manager.appendTimelineItem(
        agent.id,
        { type: "user_message", text: prompt, messageId: `msg-${turnId}` },
        { turnId },
      );
      await manager.appendTimelineItem(
        agent.id,
        { type: "assistant_message", text: `${prompt}-a`, messageId: `${turnId}-a` },
        { turnId },
      );
      await manager.appendTimelineItem(
        agent.id,
        { type: "assistant_message", text: `${prompt}-b`, messageId: `${turnId}-b` },
        { turnId },
      );
    }

    // Load a partial tail starting inside turn 3 (seq 9 of [7, 8, 9]).
    const tail = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 1,
    });
    expect(tail.entries.map((entry) => entry.seqStart)).toEqual([9]);
    expect(tail.startCursor?.seq).toBe(9);

    // Scrolling up with wholeTurns: true (no mergeWindow) stops cleanly at cursor - 1 (seq 8),
    // never overlapping seq 9.
    const older = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "before",
      cursor: { epoch: tail.epoch, seq: tail.startCursor!.seq },
      limit: 1,
      wholeTurns: true,
    });
    expect(older.entries.map((entry) => entry.seqStart)).toEqual([7, 8]);
    expect(older.startCursor?.seq).toBe(7);
    expect(older.endCursor?.seq).toBe(8);
    expect(older.hasOlder).toBe(true);
    expect(older.hasNewer).toBe(true);

    // Prompt jump anchored at target.seq + 1 (turn 2 prompt is seq 4 -> cursor 5) with
    // mergeWindow: true right-extends to include turn 2's full reply [4, 5, 6].
    const jump = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "before",
      cursor: { epoch: tail.epoch, seq: 5 },
      limit: 1,
      wholeTurns: true,
      mergeWindow: true,
    });
    expect(jump.entries.map((entry) => entry.seqStart)).toEqual([4, 5, 6]);
    expect(jump.startCursor?.seq).toBe(4);
    expect(jump.endCursor?.seq).toBe(6);
    expect(jump.mergeWindow).toBe(true);
    expect(jump.hasOlder).toBe(true);
    expect(jump.hasNewer).toBe(true);
  });
});
