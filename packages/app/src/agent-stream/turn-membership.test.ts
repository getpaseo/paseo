import { describe, expect, it } from "vitest";
import type { StreamItem } from "@/types/stream";
import { buildAgentStreamRenderModel } from "./model";
import { findMountedWindowStart } from "./history-window";
import { layoutStream } from "./layout";
import { resolveStreamRenderStrategy } from "./strategy-resolver";
import { continuesRuntimeTurn, continuesTurn } from "./turn-membership";

function at(second: number): Date {
  return new Date(`2026-01-01T00:00:${second.toString().padStart(2, "0")}.000Z`);
}

function user(id: string, second: number, turnId: string): StreamItem {
  return { kind: "user_message", id, text: id, timestamp: at(second), turnId };
}

function assistant(id: string, second: number, turnId: string): StreamItem {
  return { kind: "assistant_message", id, text: id, timestamp: at(second), turnId };
}

function runningTool(id: string, second: number, turnId: string): StreamItem {
  return {
    kind: "tool_call",
    id,
    timestamp: at(second),
    turnId,
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        callId: id,
        name: "Bash",
        status: "running",
        error: null,
        detail: { type: "unknown", input: null, output: null },
      },
    },
  };
}

function layoutFor(items: StreamItem[], isTurnActive: boolean) {
  const model = buildAgentStreamRenderModel({
    isTurnActive,
    activeTurnStartedAt: isTurnActive ? at(1) : null,
    tail: items,
    head: [],
    platform: "web",
    isMobileBreakpoint: false,
  });
  return {
    model,
    layout: layoutStream({
      strategy: resolveStreamRenderStrategy({ platform: "web", isMobileBreakpoint: false }),
      isTurnActive,
      history: model.segments.historyMounted,
      liveHead: model.segments.liveHead,
      timingByItemId: model.turnTiming.byItemId,
    }),
  };
}

function completedFooterIds(layout: ReturnType<typeof layoutFor>["layout"]): string[] {
  return [
    ...layout.history.flatMap((row) => (row.completedFooter ? [row.completedFooter.itemId] : [])),
    ...layout.liveHead.flatMap((row) => (row.completedFooter ? [row.completedFooter.itemId] : [])),
    ...(layout.auxiliaryTurnFooter ? [layout.auxiliaryTurnFooter.itemId] : []),
  ];
}

describe("canonical turn membership", () => {
  it("keeps the original prompt in cached history when a raw peer message shares its turn", () => {
    const peer = runningTool("peer", 3, "turn");
    if (peer.kind !== "tool_call" || peer.payload.source !== "agent")
      throw new Error("Expected agent tool");
    peer.payload.data.name = "agent_message";
    peer.payload.data.agentMessage = {
      event: "message",
      sender: { id: "sender" },
      text: "Follow up",
    };
    const items = [
      user("prompt", 1, "turn"),
      assistant("reply", 2, "turn"),
      peer,
      assistant("done", 4, "turn"),
    ];
    expect(findMountedWindowStart({ items, minMountedCount: 2 })).toBe(0);
  });

  it("uses trigger fallback for missing IDs without pretending to recover batching", () => {
    const previous = assistant("reply", 1, "first");
    const trigger = runningTool("heartbeat", 2, "first");
    if (trigger.kind !== "tool_call" || trigger.payload.source !== "agent")
      throw new Error("Expected agent tool");
    trigger.payload.data.name = "heartbeat";
    expect(continuesTurn(previous, trigger)).toBe(true);
    delete trigger.turnId;
    expect(continuesTurn(previous, trigger)).toBe(false);
    trigger.payload.data.name = "agent_message";
    expect(continuesTurn(previous, trigger)).toBe(false);
    trigger.payload.data.name = "agent_finished";
    expect(continuesTurn(previous, trigger)).toBe(false);
  });

  it("waits for work after a heartbeat and keeps its footer above a steer", () => {
    const trigger = runningTool("delivery", 1, "same");
    if (trigger.kind !== "tool_call" || trigger.payload.source !== "agent")
      throw new Error("Expected agent tool");
    trigger.payload.data.name = "heartbeat";
    expect(completedFooterIds(layoutFor([trigger], false).layout)).toEqual([]);
    const thought: StreamItem = {
      kind: "thought",
      id: "work",
      text: "done",
      status: "ready",
      timestamp: at(5),
      turnId: "same",
    };
    const { layout, model } = layoutFor([trigger, thought, user("steer", 6, "same")], true);
    expect(completedFooterIds(layout)).toEqual(["work"]);
    expect(model.turnTiming.byItemId.get("work")?.durationMs).toBe(4000);
  });

  it("stops tagged traversal at every mismatching turn ID", () => {
    expect(continuesTurn(assistant("first", 1, "turn-1"), runningTool("next", 2, "turn-2"))).toBe(
      false,
    );
    expect(continuesTurn(runningTool("first", 1, "turn-1"), assistant("next", 2, "turn-1"))).toBe(
      true,
    );
  });

  it("renders a separate footer for each canonical turn without visible prompts", () => {
    const items = [
      user("prompt", 1, "turn-1"),
      assistant("first reply", 2, "turn-1"),
      runningTool("heartbeat-1-tool", 3, "turn-2"),
      assistant("heartbeat-1-reply", 4, "turn-2"),
      runningTool("heartbeat-2-tool", 5, "turn-3"),
      assistant("heartbeat-2-reply", 6, "turn-3"),
    ];

    const completed = layoutFor(items, false);

    expect(completedFooterIds(completed.layout)).toEqual([
      "first reply",
      "heartbeat-1-reply",
      "heartbeat-2-reply",
    ]);
    expect(completed.layout.auxiliaryTurnFooter?.timing).toEqual({
      completedAt: at(6),
      durationMs: null,
    });
  });

  it("splits visual turns on every user_message even when runtime turnId matches", () => {
    const previous = assistant("reply", 1, "turn-1");
    const steeredUser = user("follow-up", 2, "turn-1");
    expect(continuesTurn(previous, steeredUser)).toBe(false);
    expect(continuesRuntimeTurn(previous, steeredUser)).toBe(true);
    expect(continuesTurn(steeredUser, assistant("reply-2", 3, "turn-1"))).toBe(true);
  });

  it("renders no footer between consecutive user messages with no agent work", () => {
    const items = [
      user("first", 1, "turn-1"),
      user("second", 2, "turn-1"),
      assistant("reply", 4, "turn-1"),
    ];
    const completed = layoutFor(items, false);
    expect(completedFooterIds(completed.layout)).toEqual(["reply"]);
    expect(completed.model.turnTiming.byItemId.get("reply")).toMatchObject({
      completedAt: at(4),
      durationMs: 2000,
    });
  });

  it.each([
    [
      "Claude",
      (turnId: string) => [
        user("prompt", 1, turnId),
        runningTool("sleep", 2, turnId),
        user("hello", 3, turnId),
      ],
      "sleep",
      1000,
    ],
    [
      "Codex",
      (turnId: string) => [
        user("prompt", 1, turnId),
        assistant("preface", 2, turnId),
        runningTool("sleep", 3, turnId),
        user("hello", 4, turnId),
      ],
      "preface",
      2000,
    ],
  ] as const)(
    "splits %s-shaped active steers into separate visual turns with per-prompt footers and copy",
    (_provider, build, firstFooterId, firstDurationMs) => {
      const turnId = "turn-1";
      const active = layoutFor(build(turnId), true);

      expect(completedFooterIds(active.layout)).toEqual([firstFooterId]);
      expect(active.model.turnTiming.runningStartedAt).toEqual(at(1));

      const completedItems = [...build(turnId), assistant("done", 9, turnId)];
      const completed = layoutFor(completedItems, false);
      expect(completedFooterIds(completed.layout)).toEqual([firstFooterId, "done"]);
      expect(completed.model.turnTiming.byItemId.get(firstFooterId)).toMatchObject({
        durationMs: firstDurationMs,
      });
      const secondUserAt = build(turnId).at(-1)!.timestamp;
      expect(completed.model.turnTiming.byItemId.get("done")).toMatchObject({
        completedAt: at(9),
        durationMs: at(9).getTime() - secondUserAt.getTime(),
      });

      const strategy = resolveStreamRenderStrategy({ platform: "web", isMobileBreakpoint: false });
      const copiedSecond = strategy.collectAssistantResponseContent(
        completedItems,
        completedItems.length - 1,
      );
      expect(copiedSecond).toBe("done");
    },
  );
});
