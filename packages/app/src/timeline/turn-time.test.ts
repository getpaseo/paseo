import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { deriveStreamTurnTiming } from "./turn-time";
import { applyStreamEvent, hydrateStreamState, type StreamItem } from "@/types/stream";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { AgentToolCallItem } from "@/types/stream";

function user(id: string, timestamp: Date): StreamItem {
  return {
    kind: "user_message",
    id,
    text: id,
    timestamp,
  };
}

function assistant(id: string, timestamp: Date, text = id): StreamItem {
  return {
    kind: "assistant_message",
    id,
    text,
    timestamp,
  };
}

function update(
  item: AgentTimelineItem,
  at: number,
  turnId = "turn-1",
): Parameters<typeof hydrateStreamState>[0][number] {
  return { event: { type: "timeline", provider: "claude", turnId, item }, timestamp: new Date(at) };
}

function tool(
  callId: string,
  status: "running" | "completed" | "canceled",
  at: number,
): Parameters<typeof hydrateStreamState>[0][number] {
  return update(
    {
      type: "tool_call",
      callId,
      name: "Read",
      status,
      error: null,
      detail: { type: "read", filePath: `/tmp/${callId}.txt` },
    },
    at,
  );
}

function liveStream(updates: Parameters<typeof hydrateStreamState>[0]) {
  let tail: StreamItem[] = [];
  let head: StreamItem[] = [];
  for (const entry of updates) {
    ({ tail, head } = applyStreamEvent({ tail, head, ...entry }));
  }
  return { tail, head };
}

describe("deriveStreamTurnTiming", () => {
  it("includes a long-running tool canceled after assistant text in completed turn timing", () => {
    const updates: Parameters<typeof hydrateStreamState>[0] = [
      update({ type: "user_message", text: "Read", messageId: "user" }, 0),
      update({ type: "assistant_message", text: "Reading", messageId: "assistant" }, 1000),
      tool("read", "running", 2000),
      tool("read", "canceled", 62000),
      {
        event: { type: "turn_canceled", provider: "claude", turnId: "turn-1", reason: "user stop" },
        timestamp: new Date(62000),
      },
    ];
    const { tail, head } = liveStream(updates);
    const timing = deriveStreamTurnTiming({
      isTurnActive: false,
      activeTurnStartedAt: null,
      tail,
      head,
    });
    assert.deepEqual(timing.byItemId.get("assistant"), {
      completedAt: new Date(62000),
      durationMs: 62000,
    });
    assert.deepEqual(hydrateStreamState(updates, { source: "canonical" }), tail);
    assert.equal(tail.at(-1)?.timestamp.getTime(), 2000);
  });

  it.each(["first", "second"])(
    "includes the latest parallel lifecycle when %s finishes first",
    (firstDone) => {
      const lastDone = firstDone === "first" ? "second" : "first";
      const updates = [
        update({ type: "user_message", text: "Read both", messageId: "user" }, 0),
        update({ type: "assistant_message", text: "Reading both", messageId: "assistant" }, 1000),
        tool("first", "running", 2000),
        tool("second", "running", 3000),
        tool(firstDone, "completed", 30000),
        tool(lastDone, "completed", 60000),
      ];
      const { tail, head } = liveStream(updates);
      const timing = deriveStreamTurnTiming({
        isTurnActive: false,
        activeTurnStartedAt: null,
        tail,
        head,
      });
      assert.deepEqual(timing.byItemId.get("assistant"), {
        completedAt: new Date(60000),
        durationMs: 60000,
      });
      assert.deepEqual(
        tail.slice(2).map((item) => item.timestamp.getTime()),
        [2000, 3000],
      );
      assert.deepEqual(hydrateStreamState(updates, { source: "canonical" }), tail);
    },
  );

  it("resets the lifecycle maximum at a new canonical turn without a visible prompt", () => {
    const { tail } = liveStream([
      update({ type: "user_message", text: "Read", messageId: "user" }, 0),
      update({ type: "assistant_message", text: "Reading", messageId: "assistant" }, 1000),
      tool("read", "running", 2000),
      tool("read", "completed", 60000),
    ]);
    const head = hydrateStreamState([
      update(
        { type: "assistant_message", text: "New turn", messageId: "next-assistant" },
        11000,
        "turn-2",
      ),
    ]);
    const timing = deriveStreamTurnTiming({
      isTurnActive: false,
      activeTurnStartedAt: null,
      tail,
      head,
    });
    assert.deepEqual(timing.byItemId.get("assistant"), {
      completedAt: new Date(60000),
      durationMs: 60000,
    });
    assert.deepEqual(timing.byItemId.get("next-assistant"), {
      completedAt: new Date(11000),
      durationMs: null,
    });
  });

  it("starts elapsed time from the submitted prompt", () => {
    const submittedAt = new Date("2026-05-15T00:00:00.000Z");

    const timing = deriveStreamTurnTiming({
      isTurnActive: true,
      activeTurnStartedAt: submittedAt,
      tail: [],
      head: [user("submitted", submittedAt)],
    });

    assert.equal(timing.runningStartedAt, submittedAt);
  });

  it("uses the last user message as the running turn start", () => {
    const firstUserAt = new Date("2026-05-15T00:00:00.000Z");
    const secondUserAt = new Date("2026-05-15T00:01:00.000Z");

    const timing = deriveStreamTurnTiming({
      isTurnActive: true,
      activeTurnStartedAt: secondUserAt,
      tail: [
        user("u1", firstUserAt),
        assistant("a1", new Date("2026-05-15T00:00:05.000Z")),
        user("u2", secondUserAt),
      ],
      head: [assistant("a2", new Date("2026-05-15T00:01:04.000Z"))],
    });

    assert.equal(timing.runningStartedAt, secondUserAt);
    assert.equal(timing.byItemId.has("a2"), false);
  });

  it("derives completed turn timing from user and assistant item timestamps", () => {
    const userAt = new Date("2026-05-15T00:00:00.000Z");
    const assistantAt = new Date("2026-05-15T00:00:07.000Z");

    const timing = deriveStreamTurnTiming({
      isTurnActive: false,
      activeTurnStartedAt: null,
      tail: [
        user("u1", userAt),
        assistant("a1", assistantAt),
        user("u2", new Date("2026-05-15T00:01:00.000Z")),
      ],
      head: [],
    });

    assert.deepEqual(timing.byItemId.get("a1"), {
      completedAt: assistantAt,
      durationMs: 7000,
    });
  });

  it("maps multiple assistant chunks in one turn to the same timing", () => {
    const userAt = new Date("2026-05-15T00:00:00.000Z");
    const firstAssistantAt = new Date("2026-05-15T00:00:03.000Z");
    const lastAssistantAt = new Date("2026-05-15T00:00:07.000Z");

    const timing = deriveStreamTurnTiming({
      isTurnActive: false,
      activeTurnStartedAt: null,
      tail: [
        user("u1", userAt),
        assistant("a1", firstAssistantAt),
        assistant("a2", lastAssistantAt),
      ],
      head: [],
    });

    const expected = {
      completedAt: lastAssistantAt,
      durationMs: 7000,
    };
    assert.deepEqual(timing.byItemId.get("a1"), expected);
    assert.deepEqual(timing.byItemId.get("a2"), expected);
  });

  it("preserves the completion timestamp when a canonical turn has no visible prompt", () => {
    const firstTurnAt = new Date("2026-05-15T00:00:00.000Z");
    const hiddenPromptTurnAt = new Date("2026-05-15T00:01:07.000Z");
    const timing = deriveStreamTurnTiming({
      isTurnActive: false,
      activeTurnStartedAt: null,
      tail: [
        { ...user("u1", firstTurnAt), turnId: "turn-1" },
        {
          ...assistant("a1", new Date("2026-05-15T00:00:07.000Z")),
          turnId: "turn-1",
        },
        {
          ...assistant("hidden-prompt-a1", new Date("2026-05-15T00:01:03.000Z")),
          turnId: "turn-2",
        },
        { ...assistant("hidden-prompt-a2", hiddenPromptTurnAt), turnId: "turn-2" },
      ],
      head: [],
    });

    assert.deepEqual(timing.byItemId.get("hidden-prompt-a2"), {
      completedAt: hiddenPromptTurnAt,
      durationMs: null,
    });
  });

  it("keeps the timing map identity while a streamed delta grows the live head", () => {
    const tail = [
      user("u1", new Date("2026-05-15T00:00:00.000Z")),
      assistant("a1", new Date("2026-05-15T00:00:07.000Z")),
      user("u2", new Date("2026-05-15T00:01:00.000Z")),
    ];
    const derive = (text: string, at: string) =>
      deriveStreamTurnTiming({
        isTurnActive: true,
        activeTurnStartedAt: tail[2]?.timestamp ?? null,
        tail,
        head: [assistant("a2", new Date(at), text)],
      });

    const first = derive("one", "2026-05-15T00:01:04.000Z");
    const second = derive("one two", "2026-05-15T00:01:05.000Z");

    assert.equal(second.byItemId, first.byItemId);
    assert.deepEqual(first.byItemId.get("a1"), {
      completedAt: tail[1]?.timestamp,
      durationMs: 7000,
    });
    assert.equal(first.byItemId.has("a2"), false);
  });

  it("keeps the timing map identity when the head closed the tail's open turn", () => {
    const lastTailAt = new Date("2026-05-15T00:00:07.000Z");
    const tail = [user("u1", new Date("2026-05-15T00:00:00.000Z")), assistant("a1", lastTailAt)];
    const derive = (text: string, at: string) =>
      deriveStreamTurnTiming({
        isTurnActive: true,
        activeTurnStartedAt: null,
        tail,
        head: [
          user("u2", new Date("2026-05-15T00:01:00.000Z")),
          assistant("a2", new Date(at), text),
        ],
      });

    const first = derive("one", "2026-05-15T00:01:04.000Z");
    const second = derive("one two", "2026-05-15T00:01:05.000Z");

    assert.equal(second.byItemId, first.byItemId);
    assert.deepEqual(first.byItemId.get("a1"), {
      completedAt: lastTailAt,
      durationMs: 7000,
    });
  });

  it("produces a new timing map when the streamed turn completes", () => {
    const tail = [user("u1", new Date("2026-05-15T00:00:00.000Z"))];
    const completedAt = new Date("2026-05-15T00:00:09.000Z");
    const head = [assistant("a1", completedAt)];

    const active = deriveStreamTurnTiming({
      isTurnActive: true,
      activeTurnStartedAt: tail[0]?.timestamp ?? null,
      tail,
      head,
    });
    const completed = deriveStreamTurnTiming({
      isTurnActive: false,
      activeTurnStartedAt: null,
      tail,
      head,
    });

    assert.notEqual(completed.byItemId, active.byItemId);
    assert.equal(active.byItemId.has("a1"), false);
    assert.deepEqual(completed.byItemId.get("a1"), { completedAt, durationMs: 9000 });
  });

  it("derives fresh timing when the tail itself changes", () => {
    const firstTail = [
      user("u1", new Date("2026-05-15T00:00:00.000Z")),
      assistant("a1", new Date("2026-05-15T00:00:07.000Z")),
      user("u2", new Date("2026-05-15T00:01:00.000Z")),
    ];
    const secondTail = [...firstTail, assistant("a2", new Date("2026-05-15T00:01:03.000Z"))];
    const derive = (tail: StreamItem[]) =>
      deriveStreamTurnTiming({ isTurnActive: false, activeTurnStartedAt: null, tail, head: [] });

    const first = derive(firstTail);
    const second = derive(secondTail);

    assert.notEqual(second.byItemId, first.byItemId);
    assert.equal(first.byItemId.has("a2"), false);
    assert.deepEqual(second.byItemId.get("a2"), {
      completedAt: secondTail[3]?.timestamp,
      durationMs: 3000,
    });
  });
});

it("times a heartbeat that ends with tools and no assistant text", () => {
  const trigger: AgentToolCallItem = {
    kind: "tool_call",
    id: "trigger",
    timestamp: new Date("2026-05-15T00:00:00Z"),
    turnId: "heartbeat",
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        callId: "trigger",
        name: "heartbeat",
        status: "completed",
        error: null,
        detail: { type: "plain_text", text: "Check progress" },
      },
    },
  };
  const lastTool: StreamItem = {
    ...trigger,
    id: "last",
    payload: { source: "agent", data: { ...trigger.payload.data, name: "read", callId: "last" } },
    timestamp: new Date("2026-05-15T00:00:05Z"),
  };
  const timing = deriveStreamTurnTiming({
    tail: [trigger, lastTool],
    head: [],
    isTurnActive: false,
    activeTurnStartedAt: null,
  });
  assert.equal(timing.byItemId.get("last")?.durationMs, 5000);
});

it("times a reply that a plugin split into cards", () => {
  const userAt = new Date("2026-05-15T00:00:00.000Z");
  const replyAt = new Date("2026-05-15T00:00:06.000Z");
  const reply: StreamItem = {
    kind: "assistant_message",
    id: "a1",
    text: "Intro",
    timestamp: replyAt,
  };
  const card = (part: string): StreamItem => ({
    kind: "plugin",
    id: `genui/a1/${part}`,
    source: reply,
    timestamp: replyAt,
    pluginId: "genui",
    pluginItemId: `a1/${part}`,
    itemKind: `genui-${part}`,
    version: 1,
    data: {},
  });

  const timing = deriveStreamTurnTiming({
    isTurnActive: false,
    activeTurnStartedAt: null,
    tail: [user("u1", userAt), card("text"), card("card")],
    head: [],
  });

  assert.deepEqual(timing.byItemId.get("genui/a1/card"), {
    completedAt: replyAt,
    durationMs: 6000,
  });
});
