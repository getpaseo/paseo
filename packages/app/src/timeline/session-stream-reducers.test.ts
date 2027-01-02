import { describe, expect, it } from "vitest";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import type { AgentTimelineItem, ToolCallDetail } from "@getpaseo/protocol/agent-types";
import {
  appendSubmittedUserMessage,
  createPendingProviderSwitchItem,
  createUserMessage,
  hydrateStreamState,
  type AgentToolCallItem,
  type StreamItem,
} from "@/types/stream";
import {
  createAgentStreamReducerQueue,
  deriveAgentStreamTurnLiveness,
  processTimelineResponse,
  processAgentStreamEvent,
  processAgentStreamEvents,
  type ProcessTimelineResponseInput,
  type ProcessAgentStreamEventInput,
  type AgentStreamReducerEvent,
  type TimelineCursor,
} from "./session-stream-reducers";

it("keeps streamed reasoning together while the initial history is loading", () => {
  let head: StreamItem[] = [];
  const chunks = ["Checking a long oper", "ation before", " the re", "sult arrives."];
  for (const [index, text] of chunks.entries()) {
    const result = processAgentStreamEvent({
      event: {
        type: "timeline",
        provider: "codex",
        turnId: "turn-18",
        item: { type: "reasoning", text },
      },
      seq: index + 1,
      epoch: "epoch-1",
      currentTail: [],
      currentHead: head,
      currentCursor: undefined,
      timestamp: new Date(1000 + index),
      hasAuthoritativeBaseline: false,
    });
    head = result.head;
    expect(head).toHaveLength(1);
    expect(head[0]).toMatchObject({
      kind: "thought",
      text: chunks.slice(0, index + 1).join(""),
      turnId: "turn-18",
    });
  }
});

it.each([false, true])(
  "keeps adjacent reasoning from different turns separate (history loaded: %s)",
  (hasAuthoritativeBaseline) => {
    let head: StreamItem[] = [];
    let tail: StreamItem[] = [];
    let cursor: TimelineCursor | undefined;
    for (const [index, turnId] of ["turn-1", "turn-2"].entries()) {
      const result = processAgentStreamEvent({
        event: {
          type: "timeline",
          provider: "codex",
          turnId,
          item: { type: "reasoning", text: turnId },
        },
        seq: index + 1,
        epoch: "epoch-1",
        currentTail: tail,
        currentHead: head,
        currentCursor: cursor,
        timestamp: new Date(1000),
        hasAuthoritativeBaseline,
      });
      head = result.head;
      tail = result.tail;
      cursor = result.cursor ?? cursor;
    }
    expect([...tail, ...head]).toMatchObject([
      { kind: "thought", text: "turn-1", turnId: "turn-1" },
      { kind: "thought", text: "turn-2", turnId: "turn-2" },
    ]);
  },
);

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

type TimelineResponseEntry = ProcessTimelineResponseInput["payload"]["entries"][number];

function makeTimelineEntry(
  seq: number,
  text: string,
  type: "assistant_message" | "user_message" | "reasoning" = "assistant_message",
  seqEnd = seq,
): TimelineResponseEntry {
  let item: AgentTimelineItem;
  if (type === "assistant_message") item = { type, text };
  else if (type === "user_message") item = { type, text };
  else item = { type, text };
  return {
    seqStart: seq,
    seqEnd,
    provider: "claude",
    item,
    timestamp: new Date(1000 + seq).toISOString(),
  };
}

function compactionEntry(
  seq: number,
  status: "loading" | "completed" | "cancelled",
  turnId?: string,
): TimelineResponseEntry {
  return {
    seqStart: seq,
    seqEnd: seq,
    provider: "codex",
    item: { type: "compaction", status, trigger: "auto" },
    ...(turnId ? { turnId } : {}),
    timestamp: new Date(1000 + seq).toISOString(),
  };
}

function makeToolCallTimelineEntry(
  seq: number,
  callId: string,
  status: "running" | "completed",
  detail: ToolCallDetail,
  turnId?: string,
): TimelineResponseEntry {
  return {
    seqStart: seq,
    seqEnd: seq,
    provider: "claude",
    item: {
      type: "tool_call",
      callId,
      name: "Read",
      status,
      detail,
      error: null,
    },
    ...(turnId ? { turnId } : {}),
    timestamp: new Date(1000 + seq).toISOString(),
  };
}

function makePluginTimelineEntry(seq: number, status: string): TimelineResponseEntry {
  return {
    seqStart: seq,
    seqEnd: seq,
    provider: "claude",
    item: {
      type: "plugin" as const,
      id: "review-1",
      pluginId: "review",
      kind: "review",
      version: 1,
      data: { status },
    },
    timestamp: new Date(1000 + seq).toISOString(),
  };
}

function makeTimelineEvent(
  text: string,
  type: string = "assistant_message",
): AgentStreamEventPayload {
  return {
    type: "timeline",
    provider: "claude",
    item: { type, text },
  } as AgentStreamEventPayload;
}

function makeAssistantTimelineEvent(text: string, messageId?: string): AgentStreamEventPayload {
  return {
    type: "timeline",
    provider: "claude",
    item: { type: "assistant_message", text, ...(messageId ? { messageId } : {}) },
  } as AgentStreamEventPayload;
}

function makeToolCallTimelineEvent(callId: string): AgentStreamEventPayload {
  return {
    type: "timeline",
    provider: "claude",
    item: {
      type: "tool_call",
      callId,
      name: "Read",
      status: "running",
      detail: {
        type: "read",
        filePath: "/tmp/example.ts",
      },
      error: null,
    },
  } as AgentStreamEventPayload;
}

function makeStreamReducerEvent(
  event: AgentStreamEventPayload,
  seq: number,
): AgentStreamReducerEvent {
  return {
    event,
    seq,
    epoch: "epoch-1",
    timestamp: new Date(1000 + seq),
  };
}

function receiveSteer() {
  return processAgentStreamEvents({
    events: [
      makeStreamReducerEvent(makeAssistantTimelineEvent("with the uncommit", "m1"), 2),
      makeStreamReducerEvent(makeTimelineEvent("keep going", "user_message"), 3),
    ],
    currentTail: [],
    currentHead: [],
    currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
  });
}

function makeAssistantItem(
  text: string,
  id = `assistant-${text.length}`,
): Extract<StreamItem, { kind: "assistant_message" }> {
  return {
    kind: "assistant_message",
    id,
    text,
    timestamp: new Date(1000),
  };
}

function makeSubmittedUserMessage(
  text: string,
  id = `submitted-${text.length}`,
): Extract<StreamItem, { kind: "user_message" }> {
  return createUserMessage({
    clientMessageId: id,
    text,
    timestamp: new Date(1000),
  });
}

describe("deriveAgentStreamTurnLiveness", () => {
  it("tracks start through every terminal turn event", () => {
    const started = makeStreamReducerEvent(
      { type: "turn_started", provider: "claude", turnId: "turn-1" },
      1,
    );
    expect(deriveAgentStreamTurnLiveness([started])).toEqual([
      {
        type: "stream_open",
        turn: { turnId: "turn-1", startedAt: started.timestamp },
      },
    ]);
    for (const event of [
      { type: "turn_completed", provider: "claude" },
      { type: "turn_failed", provider: "claude", error: "failed" },
      { type: "turn_canceled", provider: "claude", reason: "canceled" },
    ] as AgentStreamEventPayload[]) {
      expect(
        deriveAgentStreamTurnLiveness([
          started,
          makeStreamReducerEvent({ ...event, turnId: "turn-1" } as AgentStreamEventPayload, 2),
        ]),
      ).toEqual([
        { type: "stream_open", turn: { turnId: "turn-1", startedAt: started.timestamp } },
        { type: "stream_close", turnId: "turn-1" },
      ]);
    }
  });

  it("keeps an open turn without stream lifecycle and closes it on an ordered terminal event", () => {
    expect(
      deriveAgentStreamTurnLiveness([
        makeStreamReducerEvent(makeAssistantTimelineEvent("still working"), 1),
      ]),
    ).toEqual([]);

    expect(
      deriveAgentStreamTurnLiveness([
        makeStreamReducerEvent(
          { type: "turn_completed", provider: "claude" } as AgentStreamEventPayload,
          2,
        ),
      ]),
    ).toEqual([{ type: "stream_close", turnId: null }]);
  });

  it("restarts timing when a terminal event and the next start share one reducer batch", () => {
    const completed = makeStreamReducerEvent(
      { type: "turn_completed", provider: "claude", turnId: "turn-1" },
      2,
    );
    const restarted = makeStreamReducerEvent(
      { type: "turn_started", provider: "claude", turnId: "turn-2" },
      3,
    );

    expect(deriveAgentStreamTurnLiveness([completed, restarted])).toEqual([
      { type: "stream_close", turnId: "turn-1" },
      {
        type: "stream_open",
        turn: { turnId: "turn-2", startedAt: restarted.timestamp },
      },
    ]);
  });
});

describe("timeline turn membership compatibility", () => {
  it("hydrates tagged rows while retaining legacy rows without a turn ID", () => {
    const hydrated = hydrateStreamState([
      {
        event: {
          type: "timeline",
          provider: "claude",
          turnId: "turn-1",
          item: { type: "user_message", text: "prompt", clientMessageId: "prompt-id" },
        },
        timestamp: new Date(1000),
      },
      {
        event: {
          type: "timeline",
          provider: "claude",
          item: { type: "assistant_message", text: "legacy" },
        },
        timestamp: new Date(2000),
      },
    ]);

    expect(hydrated.map((item) => item.turnId)).toEqual(["turn-1", undefined]);
  });
});

describe("detached timeline windows", () => {
  it("does not apply or catch up live events while viewing an older window", () => {
    const currentTail = [makeAssistantItem("older window")];
    const result = processAgentStreamEvents({
      events: [makeStreamReducerEvent(makeAssistantTimelineEvent("new live output"), 101)],
      currentTail,
      currentHead: [],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 40 },
      history: "catching-up",
    });

    expect(result.tail).toBe(currentTail);
    expect(result.changedTail).toBe(false);
    expect(result.missingAfter).toBeNull();
  });
});

function getAssistantTexts(items: StreamItem[]): string[] {
  return items
    .filter((item): item is Extract<StreamItem, { kind: "assistant_message" }> => {
      return item.kind === "assistant_message";
    })
    .map((item) => item.text);
}

function getUserTexts(items: StreamItem[]): string[] {
  return items
    .filter((item): item is Extract<StreamItem, { kind: "user_message" }> => {
      return item.kind === "user_message";
    })
    .map((item) => item.text);
}

function getAgentToolCalls(items: StreamItem[]) {
  return items.filter(
    (item): item is AgentToolCallItem =>
      item.kind === "tool_call" && item.payload.source === "agent",
  );
}

const baseTimelineInput: ProcessTimelineResponseInput = {
  payload: {
    agentId: "agent-1",
    direction: "after",
    projection: "projected",
    reset: false,
    epoch: "epoch-1",
    window: { minSeq: 1, maxSeq: 0, nextSeq: 1 },
    startCursor: null,
    endCursor: null,
    entries: [],
    error: null,
    hasNewer: false,
    hasOlder: false,
  },
  currentTail: [],
  currentHead: [],
  currentCursor: undefined,
  isInitializing: false,
  hasActiveInitDeferred: false,
  initRequestDirection: "tail",
  sendingClientMessageIds: [],
};

const baseStreamInput: ProcessAgentStreamEventInput = {
  event: makeTimelineEvent("hello"),
  seq: undefined,
  epoch: undefined,
  currentTail: [],
  currentHead: [],
  currentCursor: undefined,
  timestamp: new Date(2000),
};

// ---------------------------------------------------------------------------
// processTimelineResponse
// ---------------------------------------------------------------------------

describe("processTimelineResponse", () => {
  it("discards an unchanged resume tail without replacing timeline state", () => {
    const canonical = createUserMessage({
      id: "canonical-prompt",
      clientMessageId: "client-message",
      messageId: "provider-message",
      text: "local prompt",
      timestamp: new Date(1000),
      timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
      turnId: "turn-1",
    });
    const hello = createUserMessage({
      id: "hello",
      clientMessageId: "hello-client",
      text: "hello",
      timestamp: new Date(1500),
      timelineCursor: { epoch: "epoch-1", seq: 2, anchorSeq: 2 },
      turnId: "turn-1",
    });
    const currentTail = [canonical, makeAssistantItem("existing tail", "existing-tail"), hello];
    const currentHead = [makeAssistantItem("existing head", "existing-head")];

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail,
      currentHead,
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 40 },
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        window: { minSeq: 1, maxSeq: 40, nextSeq: 41 },
        startCursor: { seq: 1 },
        endCursor: { seq: 40 },
        entries: [
          {
            ...makeTimelineEntry(1, "provider prompt", "user_message"),
            item: {
              type: "user_message",
              text: "provider prompt",
              messageId: "provider-message",
              clientMessageId: "client-message",
            },
          },
          makeTimelineEntry(2, "existing tail", "assistant_message", 40),
        ],
      },
    });
    expect(result.tail.find((item) => item.id === "hello")?.turnId).toBe("turn-1");

    expect(result.commit).toBe("discard");
    expect(result.tail).toBe(currentTail);
    expect(result.head).toBe(currentHead);
    expect(result.cursorChanged).toBe(false);
    expect(result.acknowledgedClientMessageIds).toEqual([]);
    expect(result.sideEffects).toEqual([{ type: "flush_pending_updates" }]);
  });

  it("atomically replaces history when a resume tail leaves a middle gap", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [
        {
          kind: "user_message",
          id: "stale-history",
          text: "stale history",
          timestamp: new Date(1040),
          timelineCursor: { epoch: "epoch-1", seq: 40, anchorSeq: 40 },
        },
      ],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 40 },
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        window: { minSeq: 1, maxSeq: 240, nextSeq: 241 },
        startCursor: { seq: 200 },
        endCursor: { seq: 240 },
        hasOlder: true,
        entries: [
          makeTimelineEntry(200, "latest 200", "user_message"),
          makeTimelineEntry(240, "latest 240", "user_message"),
        ],
      },
    });

    expect(result.commit).toBe("apply");
    expect(getUserTexts(result.tail)).toEqual(["latest 200", "latest 240"]);
    expect(result.cursor).toEqual({ epoch: "epoch-1", startSeq: 200, endSeq: 240 });
    expect(result.sideEffects).toEqual([{ type: "flush_pending_updates" }]);
  });

  it("reconciles in-flight live rows and an unresolved submission during gap replacement", () => {
    const unresolved = makeSubmittedUserMessage("unresolved prompt", "client-unresolved");
    const coveredLive: StreamItem = {
      ...makeAssistantItem("covered live", "covered-live"),
      timelineCursor: { epoch: "epoch-1", seq: 235, anchorSeq: 235 },
    };
    const newerLive: StreamItem = {
      ...makeAssistantItem("newer live", "newer-live"),
      timelineCursor: { epoch: "epoch-1", seq: 245, anchorSeq: 245 },
    };

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [makeAssistantItem("stale history", "stale-history"), unresolved],
      currentHead: [coveredLive, newerLive],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 40 },
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        window: { minSeq: 1, maxSeq: 240, nextSeq: 241 },
        startCursor: { seq: 200 },
        endCursor: { seq: 240 },
        hasOlder: true,
        entries: [makeTimelineEntry(240, "canonical tail")],
      },
    });

    expect(getAssistantTexts(result.tail)).toEqual(["canonical tail"]);
    expect(getUserTexts(result.tail)).toEqual(["unresolved prompt"]);
    expect(result.head).toEqual([newerLive]);
  });

  it("replaces destructively when a resume tail has a new epoch", () => {
    const acknowledged: StreamItem = {
      ...makeSubmittedUserMessage("acknowledged old prompt", "client-acknowledged"),
      messageId: "provider-acknowledged",
    };
    const sending = makeSubmittedUserMessage("still sending", "client-sending");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [acknowledged, sending],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 40 },
      sendingClientMessageIds: ["client-sending"],
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        epoch: "epoch-2",
        window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
        startCursor: { seq: 1 },
        endCursor: { seq: 1 },
        entries: [makeTimelineEntry(1, "new epoch")],
      },
    });

    expect(getAssistantTexts(result.tail)).toEqual(["new epoch"]);
    expect(getUserTexts(result.tail)).toEqual(["still sending"]);
    expect(result.cursor).toEqual({ epoch: "epoch-2", startSeq: 1, endSeq: 1 });
  });

  it("keeps loaded history when a tail page ends behind the local cursor", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [makeAssistantItem("future history", "future-history")],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 40 },
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        window: { minSeq: 1, maxSeq: 10, nextSeq: 11 },
        startCursor: { seq: 1 },
        endCursor: { seq: 10 },
        entries: [makeTimelineEntry(10, "older snapshot")],
      },
    });

    expect(getAssistantTexts(result.tail)).toEqual(["future history"]);
    expect(result.cursorChanged).toBe(false);
  });

  it("preserves the canonical end cursor on a projected assistant message", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      payload: {
        ...baseTimelineInput.payload,
        epoch: "timeline-1",
        entries: [makeTimelineEntry(40, "[System Error] failed", "assistant_message", 42)],
      },
    });

    expect(result.tail).toEqual([
      expect.objectContaining({
        kind: "assistant_message",
        text: "[System Error] failed",
        timelineCursor: { epoch: "timeline-1", seq: 42, anchorSeq: 40 },
      }),
    ]);
  });

  it("returns error path when payload.error is set", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: true,
      payload: {
        ...baseTimelineInput.payload,
        error: "something broke",
      },
    });

    expect(result.error).toBe("something broke");
    expect(result.initResolution).toBe("reject");
    expect(result.clearInitializing).toBe(true);
    expect(result.tail).toBe(baseTimelineInput.currentTail);
    expect(result.head).toBe(baseTimelineInput.currentHead);
    expect(result.cursorChanged).toBe(false);
    expect(result.sideEffects).toEqual([]);
  });

  it("returns error with no init resolution when no deferred exists", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: false,
      payload: {
        ...baseTimelineInput.payload,
        error: "timeout",
      },
    });

    expect(result.error).toBe("timeout");
    expect(result.initResolution).toBe(null);
    expect(result.clearInitializing).toBe(true);
  });

  it("replaces tail and clears head when reset=true", () => {
    const existingTail: StreamItem[] = [
      {
        kind: "user_message",
        id: "old",
        text: "old message",
        timestamp: new Date(500),
      },
    ];
    const existingHead: StreamItem[] = [
      {
        kind: "assistant_message",
        id: "head-1",
        text: "streaming",
        timestamp: new Date(600),
      },
    ];

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: existingTail,
      currentHead: existingHead,
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        startCursor: { seq: 1 },
        endCursor: { seq: 3 },
        entries: [
          makeTimelineEntry(1, "first"),
          makeTimelineEntry(2, "second"),
          makeTimelineEntry(3, "third"),
        ],
      },
    });

    expect(result.tail).not.toBe(existingTail);
    expect(result.tail.length).toBeGreaterThan(0);
    expect(result.head).toEqual([]);
    expect(result.cursorChanged).toBe(true);
    expect(result.cursor).toEqual({
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 3,
    });
    expect(result.error).toBe(null);
    expect(result.sideEffects.some((e) => e.type === "flush_pending_updates")).toBe(true);
  });

  it("keeps a live assistant and submitted head prompt in one lane during replacement", () => {
    const submitted = makeSubmittedUserMessage("New prompt", "client-new-prompt");
    const liveAssistant = {
      ...makeAssistantItem("Live answer", "answer-1"),
      messageId: "answer-1",
    };

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [],
      currentHead: [liveAssistant, submitted],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
      sendingClientMessageIds: [],
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 1 },
        entries: [
          {
            ...makeTimelineEntry(1, "Live", "assistant_message"),
            item: {
              type: "assistant_message",
              text: "Live",
              messageId: "answer-1",
            },
          },
        ],
      },
    });

    expect(result.tail).toEqual([]);
    expect(result.head).toEqual([{ ...liveAssistant, text: "Live" }, submitted]);
  });

  it("preserves newer live head items when canonical replacement ends in a tool call", () => {
    const liveThought: StreamItem = {
      kind: "thought",
      id: "live-thought",
      text: "newer reasoning",
      timestamp: new Date(3000),
      status: "loading",
    };
    const liveAssistant = makeAssistantItem("newer answer", "live-answer");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentHead: [liveThought, liveAssistant],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 1 },
        entries: [
          makeToolCallTimelineEntry(1, "canonical-call", "completed", {
            type: "read",
            filePath: "/tmp/older.ts",
          }),
        ],
      },
    });

    expect(result.tail.map((item) => item.kind)).toEqual(["tool_call"]);
    expect(result.head).toEqual([liveThought, liveAssistant]);
  });

  it("keeps a newer live tool completion when bootstrap contains the running call", () => {
    const callId = "toolu_live_completion";
    const liveCompletion = hydrateStreamState(
      [
        {
          event: {
            type: "timeline",
            provider: "claude",
            item: makeToolCallTimelineEntry(2, callId, "completed", {
              type: "read",
              filePath: "/tmp/example.ts",
            }).item,
          } as AgentStreamEventPayload,
          timestamp: new Date(2000),
          timelineCursor: { epoch: "epoch-1", seq: 2, anchorSeq: 2 },
        },
      ],
      { source: "canonical" },
    );

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentHead: liveCompletion,
      isInitializing: true,
      hasActiveInitDeferred: true,
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        reset: false,
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 1 },
        entries: [
          makeToolCallTimelineEntry(1, callId, "running", {
            type: "unknown",
            input: { file_path: "/tmp/example.ts" },
            output: null,
          }),
        ],
      },
    });

    expect(getAgentToolCalls([...result.tail, ...result.head])).toEqual([
      expect.objectContaining({
        timelineCursor: { epoch: "epoch-1", seq: 2, anchorSeq: 1 },
        payload: expect.objectContaining({
          data: expect.objectContaining({ callId, status: "completed" }),
        }),
      }),
    ]);
  });

  it("keeps one newer todo state when bootstrap contains its older state", () => {
    const liveTodo = hydrateStreamState(
      [
        {
          event: {
            type: "timeline",
            provider: "codex",
            item: {
              type: "todo",
              items: [{ text: "Verify hydration", completed: true }],
            },
          } as AgentStreamEventPayload,
          timestamp: new Date(2000),
          timelineCursor: { epoch: "epoch-1", seq: 2, anchorSeq: 2 },
        },
      ],
      { source: "canonical" },
    );

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentHead: liveTodo,
      isInitializing: true,
      hasActiveInitDeferred: true,
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        reset: false,
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 1 },
        entries: [
          {
            seqStart: 1,
            seqEnd: 1,
            provider: "codex",
            item: {
              type: "todo",
              items: [{ text: "Verify hydration", completed: false }],
            },
            timestamp: new Date(1000).toISOString(),
          },
        ],
      },
    });

    expect([...result.tail, ...result.head].filter((item) => item.kind === "todo_list")).toEqual([
      expect.objectContaining({
        timelineCursor: { epoch: "epoch-1", seq: 2, anchorSeq: 1 },
        items: [{ text: "Verify hydration", completed: true }],
      }),
    ]);
  });

  it.each([
    { starts: [1], expectedAnchor: 1 },
    { starts: [1, 2], expectedAnchor: 2 },
  ])(
    "merges a retained compaction into anchor $expectedAnchor for starts $starts",
    ({ starts, expectedAnchor }) => {
      const minSeq = Math.min(...starts);
      const maxSeq = Math.max(...starts);
      const nextSeq = maxSeq + 1;
      const liveCompaction = hydrateStreamState(
        [
          {
            event: {
              type: "timeline",
              provider: "codex",
              item: { type: "compaction", status: "completed", trigger: "auto", preTokens: 1200 },
            } as AgentStreamEventPayload,
            timestamp: new Date(1000 + nextSeq),
            timelineCursor: { epoch: "epoch-1", seq: nextSeq, anchorSeq: nextSeq },
          },
        ],
        { source: "canonical" },
      );
      const result = processTimelineResponse({
        ...baseTimelineInput,
        currentHead: liveCompaction,
        isInitializing: true,
        hasActiveInitDeferred: true,
        payload: {
          ...baseTimelineInput.payload,
          direction: "tail",
          reset: false,
          epoch: "epoch-1",
          window: { minSeq, maxSeq, nextSeq },
          startCursor: { seq: minSeq },
          endCursor: { seq: maxSeq },
          entries: starts.map((seq) => compactionEntry(seq, "loading")),
        },
      });

      expect([...result.tail, ...result.head].filter((item) => item.kind === "compaction")).toEqual(
        [
          ...starts.slice(0, -1).map((seq) =>
            expect.objectContaining({
              status: "loading",
              timelineCursor: { epoch: "epoch-1", seq, anchorSeq: seq },
            }),
          ),
          expect.objectContaining({
            timelineCursor: { epoch: "epoch-1", seq: nextSeq, anchorSeq: expectedAnchor },
            status: "completed",
            trigger: "auto",
            preTokens: 1200,
          }),
        ],
      );
    },
  );

  it("closes the newest loading compaction when older attempts were left open", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: true,
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        reset: false,
        epoch: "epoch-1",
        window: { minSeq: 1, maxSeq: 11, nextSeq: 12 },
        startCursor: { seq: 1 },
        endCursor: { seq: 11 },
        entries: [
          compactionEntry(1, "loading"),
          compactionEntry(2, "loading"),
          compactionEntry(3, "loading"),
          makeTimelineEntry(4, "keep working", "user_message"),
          compactionEntry(5, "loading"),
          ...[6, 7, 8, 9, 10].map((seq) =>
            makeToolCallTimelineEntry(seq, `call-${seq}`, "completed", {
              type: "unknown",
              input: {},
              output: null,
            }),
          ),
          compactionEntry(11, "completed"),
        ],
      },
    });

    expect(
      [...result.tail, ...result.head]
        .filter(
          (item): item is Extract<StreamItem, { kind: "compaction" }> => item.kind === "compaction",
        )
        .map((item) => ({ status: item.status, cursor: item.timelineCursor })),
    ).toEqual([
      { status: "loading", cursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 } },
      { status: "loading", cursor: { epoch: "epoch-1", seq: 2, anchorSeq: 2 } },
      { status: "loading", cursor: { epoch: "epoch-1", seq: 3, anchorSeq: 3 } },
      { status: "completed", cursor: { epoch: "epoch-1", seq: 11, anchorSeq: 5 } },
    ]);
  });

  it("replaces a painted replica with an empty authoritative timeline", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [makeAssistantItem("painted replica")],
      isInitializing: true,
      hasActiveInitDeferred: true,
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        startCursor: null,
        endCursor: null,
        entries: [],
        hasOlder: false,
      },
    });

    expect(result.tail).toEqual([]);
    expect(result.cursor).toBeNull();
  });

  it("keeps a newer live assistant continuation when bootstrap ends on the same message", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [makeAssistantItem("painted replica")],
      currentHead: [
        {
          kind: "assistant_message",
          id: "assistant-live",
          messageId: "assistant-live",
          text: " continuation",
          timestamp: new Date(2001),
          timelineCursor: { epoch: "epoch-1", seq: 101, anchorSeq: 101 },
        },
      ],
      isInitializing: true,
      hasActiveInitDeferred: true,
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        startCursor: { seq: 61 },
        endCursor: { seq: 100 },
        entries: [
          {
            ...makeTimelineEntry(100, "canonical prefix"),
            item: {
              type: "assistant_message",
              text: "canonical prefix",
              messageId: "assistant-live",
            },
          },
        ],
      },
    });

    const assistants = [...result.tail, ...result.head].filter(
      (item) => item.kind === "assistant_message",
    );
    expect(assistants).toHaveLength(1);
    expect(assistants[0]?.text).toBe("canonical prefix continuation");
    expect(assistants[0]?.timelineCursor).toEqual({ epoch: "epoch-1", seq: 101, anchorSeq: 100 });
  });

  it("keeps assistant segments separate when a live tool sits between them", () => {
    const messageId = "assistant-with-tool";
    const liveTool = hydrateStreamState(
      [
        {
          event: {
            type: "timeline",
            provider: "claude",
            item: makeToolCallTimelineEntry(101, "tool-between-segments", "completed", {
              type: "read",
              filePath: "/tmp/example.ts",
            }).item,
          } as AgentStreamEventPayload,
          timestamp: new Date(2101),
          timelineCursor: { epoch: "epoch-1", seq: 101, anchorSeq: 101 },
        },
        {
          event: makeAssistantTimelineEvent("after tool", messageId),
          timestamp: new Date(2102),
          timelineCursor: { epoch: "epoch-1", seq: 102, anchorSeq: 102 },
        },
      ],
      { source: "canonical" },
    );

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [makeAssistantItem("painted replica")],
      currentHead: liveTool,
      isInitializing: true,
      hasActiveInitDeferred: true,
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        startCursor: { seq: 61 },
        endCursor: { seq: 100 },
        entries: [
          {
            ...makeTimelineEntry(100, "before tool"),
            item: {
              type: "assistant_message",
              text: "before tool",
              messageId,
            },
          },
        ],
      },
    });

    expect([...result.tail, ...result.head].map((item) => item.kind)).toEqual([
      "assistant_message",
      "tool_call",
      "assistant_message",
    ]);
    expect(getAssistantTexts([...result.tail, ...result.head])).toEqual([
      "before tool",
      "after tool",
    ]);
  });

  it("keeps a newer live assistant continuation without a provider message ID", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [makeAssistantItem("painted replica")],
      currentHead: [
        {
          kind: "assistant_message",
          id: "assistant-live",
          text: "canonical prefix continuation",
          timestamp: new Date(2001),
          timelineCursor: { epoch: "epoch-1", seq: 101, anchorSeq: 101 },
        },
      ],
      isInitializing: true,
      hasActiveInitDeferred: true,
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        startCursor: { seq: 61 },
        endCursor: { seq: 100 },
        entries: [makeTimelineEntry(100, "canonical prefix")],
      },
    });

    const assistants = [...result.tail, ...result.head].filter(
      (item) => item.kind === "assistant_message",
    );
    expect(assistants).toHaveLength(1);
    expect(assistants[0]?.text).toBe("canonical prefix continuation");
    expect(assistants[0]?.timelineCursor).toEqual({ epoch: "epoch-1", seq: 101, anchorSeq: 100 });
  });

  it("keeps a canonical live user row newer than the bootstrap page", () => {
    const live = processAgentStreamEvent({
      ...baseStreamInput,
      event: {
        type: "timeline",
        provider: "claude",
        item: {
          type: "user_message",
          text: "remote live prompt",
          clientMessageId: "remote-client-message",
        },
      },
      seq: 101,
      epoch: "epoch-1",
      currentTail: [makeAssistantItem("painted replica")],
      hasAuthoritativeBaseline: false,
    });
    expect(live.head[0]).toMatchObject({
      kind: "user_message",
      timelineCursor: { epoch: "epoch-1", seq: 101, anchorSeq: 101 },
    });

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: live.tail,
      currentHead: live.head,
      isInitializing: true,
      hasActiveInitDeferred: true,
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        startCursor: { seq: 61 },
        endCursor: { seq: 100 },
        entries: [makeTimelineEntry(100, "canonical answer")],
      },
    });

    expect(getUserTexts(result.head)).toEqual(["remote live prompt"]);
  });

  it("keeps a provider-acknowledged painted-tail prompt newer than the bootstrap page", () => {
    const submitted = makeSubmittedUserMessage("submitted before bootstrap", "client-message-1");
    const live = processAgentStreamEvent({
      ...baseStreamInput,
      event: {
        type: "timeline",
        provider: "claude",
        item: {
          type: "user_message",
          text: "canonical presentation",
          clientMessageId: "client-message-1",
          messageId: "provider-message-1",
        },
      },
      seq: 51,
      epoch: "epoch-1",
      currentTail: [makeAssistantItem("painted replica"), submitted],
      currentCursor: undefined,
      hasAuthoritativeBaseline: false,
    });

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: live.tail,
      currentHead: live.head,
      sendingClientMessageIds: [],
      isInitializing: true,
      hasActiveInitDeferred: true,
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        startCursor: { seq: 11 },
        endCursor: { seq: 50 },
        entries: [makeTimelineEntry(50, "canonical answer")],
      },
    });

    expect(getUserTexts([...result.tail, ...result.head])).toEqual(["submitted before bootstrap"]);
    expect(result.head[0]).toMatchObject({
      kind: "user_message",
      clientMessageId: "client-message-1",
      messageId: "provider-message-1",
      timelineCursor: { epoch: "epoch-1", seq: 51, anchorSeq: 51 },
    });
  });

  it("does not duplicate a live row already covered by the bootstrap page", () => {
    const live = processAgentStreamEvent({
      ...baseStreamInput,
      event: makeTimelineEvent("thinking", "reasoning"),
      seq: 100,
      epoch: "epoch-1",
      currentTail: [makeAssistantItem("painted replica")],
      hasAuthoritativeBaseline: false,
    });

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: live.tail,
      currentHead: live.head,
      isInitializing: true,
      hasActiveInitDeferred: true,
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        startCursor: { seq: 61 },
        endCursor: { seq: 100 },
        entries: [makeTimelineEntry(100, "thinking", "reasoning")],
      },
    });

    expect([...result.tail, ...result.head].filter((item) => item.kind === "thought")).toHaveLength(
      1,
    );
  });

  it("uses the timeline entry timestamp as canonical", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        startCursor: { seq: 1 },
        endCursor: { seq: 2 },
        entries: [
          {
            ...makeTimelineEntry(1, "hello", "user_message"),
            timestamp: new Date("2025-01-01T12:00:03Z").toISOString(),
          },
          {
            ...makeTimelineEntry(2, "reply"),
            timestamp: new Date("2025-01-01T12:00:04Z").toISOString(),
          },
        ],
      },
    });

    const user = result.tail.find((item) => item.kind === "user_message");
    const assistant = result.tail.find((item) => item.kind === "assistant_message");

    expect(user?.timestamp.toISOString()).toBe("2025-01-01T12:00:03.000Z");
    expect(assistant?.timestamp.toISOString()).toBe("2025-01-01T12:00:04.000Z");
  });

  it("reconciles a submitted user message during tail replacement", () => {
    const image = {
      id: "submitted-image",
      mimeType: "image/png",
      storageType: "web-indexeddb" as const,
      storageKey: "submitted-image",
      createdAt: 1000,
    };
    const attachment = {
      type: "text" as const,
      mimeType: "text/plain" as const,
      text: "attached context",
      title: "context.txt",
    };
    const submitted = createUserMessage({
      clientMessageId: "submitted-create-user",
      text: "Analyze this",
      timestamp: new Date(1000),
      images: [image],
      attachments: [attachment],
    });

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [submitted],
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        startCursor: { seq: 1 },
        endCursor: { seq: 1 },
        entries: [
          {
            ...makeTimelineEntry(1, "Analyze this", "user_message"),
            item: {
              type: "user_message",
              text: "server-rendered attachment text",
              messageId: "canonical-create-user",
              clientMessageId: "submitted-create-user",
            },
          },
        ],
      },
    });

    const userMessages = result.tail.filter((item) => item.kind === "user_message");
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]).toMatchObject({
      id: "submitted-create-user",
      clientMessageId: "submitted-create-user",
      messageId: "canonical-create-user",
      text: "Analyze this",
      timestamp: new Date(1000),
      images: [image],
      attachments: [attachment],
    });

    const repeated = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: result.tail,
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        startCursor: { seq: 1 },
        endCursor: { seq: 1 },
        entries: [
          {
            ...makeTimelineEntry(1, "Analyze this", "user_message"),
            item: {
              type: "user_message",
              text: "server-rendered attachment text",
              messageId: "canonical-create-user",
              clientMessageId: "submitted-create-user",
            },
          },
        ],
      },
    });

    expect(repeated.tail.filter((item) => item.kind === "user_message")).toEqual(userMessages);
  });

  it("keeps an unmatched submitted user message during tail replacement", () => {
    const submitted = makeSubmittedUserMessage("still sending", "submitted-unmatched");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [submitted],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
      sendingClientMessageIds: ["submitted-unmatched"],
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        epoch: "epoch-2",
        entries: [],
      },
    });

    expect(result.tail).toEqual([submitted]);
  });

  it("keeps every unresolved submission during replacement", () => {
    const first = makeSubmittedUserMessage("first pending", "client-first");
    const second = makeSubmittedUserMessage("second pending", "client-second");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [first, second],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
      sendingClientMessageIds: ["client-first", "client-second"],
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        epoch: "epoch-2",
        entries: [],
      },
    });

    expect(result.tail).toEqual([first, second]);
  });

  it("keeps an unreconciled local presentation through same-epoch replacement", () => {
    const image = {
      id: "local-image",
      mimeType: "image/png",
      storageType: "web-indexeddb" as const,
      storageKey: "local-image",
      createdAt: 1000,
    };
    const attachment = {
      type: "text" as const,
      mimeType: "text/plain" as const,
      text: "attached context",
      title: "context.txt",
    };
    const local = createUserMessage({
      clientMessageId: "client-local-only",
      text: "provider may not echo this",
      timestamp: new Date(1000),
      images: [image],
      attachments: [attachment],
    });

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [local],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
      sendingClientMessageIds: [],
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        epoch: "epoch-1",
        startCursor: { seq: 2 },
        endCursor: { seq: 2 },
        entries: [makeTimelineEntry(2, "another client's response")],
      },
    });

    expect(result.tail).toEqual([
      expect.objectContaining({
        kind: "assistant_message",
        text: "another client's response",
      }),
      local,
    ]);
  });

  it("keeps an unreconciled local presentation during non-reset bootstrap", () => {
    const local = makeSubmittedUserMessage("first prompt", "client-first-prompt");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [local],
      isInitializing: true,
      hasActiveInitDeferred: true,
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
      },
    });

    expect(result.tail).toEqual([local]);
  });

  it("drops an unreconciled local row omitted by a known epoch change", () => {
    const local = createUserMessage({
      clientMessageId: "client-prior-epoch",
      text: "prior prompt",
      timestamp: new Date(1000),
    });

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [local],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
      sendingClientMessageIds: [],
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        epoch: "epoch-2",
        entries: [],
      },
    });

    expect(result.tail).toEqual([]);
  });

  it("drops an unreconciled head row omitted by a known epoch change", () => {
    const local = makeSubmittedUserMessage("prior prompt", "client-prior-epoch");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentHead: [local],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
      sendingClientMessageIds: [],
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        epoch: "epoch-2",
        entries: [],
      },
    });

    expect(result.head).toEqual([]);
  });

  it("keeps an active head submission across a known epoch change", () => {
    const local = makeSubmittedUserMessage("pending prompt", "client-pending");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentHead: [local],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
      sendingClientMessageIds: ["client-pending"],
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        epoch: "epoch-2",
        entries: [],
      },
    });

    expect(result.head).toEqual([local]);
  });

  it("keeps an unmatched submission after the canonical replacement range", () => {
    const unmatched = makeSubmittedUserMessage("first submission", "client-first");
    const acknowledged: StreamItem[] = [
      {
        kind: "user_message",
        id: "provider-second",
        clientMessageId: "client-second",
        text: "second submission",
        timestamp: new Date(2000),
      },
      {
        kind: "user_message",
        id: "provider-third",
        clientMessageId: "client-third",
        text: "third submission",
        timestamp: new Date(3000),
      },
    ];

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [unmatched, ...acknowledged],
      sendingClientMessageIds: ["client-first"],
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        startCursor: { seq: 2 },
        endCursor: { seq: 4 },
        entries: [
          {
            ...makeTimelineEntry(2, "second submission", "user_message"),
            item: {
              type: "user_message",
              text: "second submission",
              messageId: "provider-second",
              clientMessageId: "client-second",
            },
          },
          {
            ...makeTimelineEntry(3, "third submission", "user_message"),
            item: {
              type: "user_message",
              text: "third submission",
              messageId: "provider-third",
              clientMessageId: "client-third",
            },
          },
          {
            ...makeTimelineEntry(4, "response to canonical submissions"),
            item: {
              type: "assistant_message",
              text: "response to canonical submissions",
              messageId: "assistant-response",
            },
          },
        ],
      },
    });

    expect(
      result.tail.map((item) => ({
        kind: item.kind,
        id: item.id,
        text: "text" in item ? item.text : undefined,
      })),
    ).toEqual([
      { kind: "user_message", id: "provider-second", text: "second submission" },
      { kind: "user_message", id: "provider-third", text: "third submission" },
      {
        kind: "assistant_message",
        id: "assistant-response",
        text: "response to canonical submissions",
      },
      { kind: "user_message", id: "client-first", text: "first submission" },
    ]);
  });

  it("sets cursor to null when reset=true but no cursors in payload", () => {
    const existingTail: StreamItem[] = [
      {
        kind: "user_message",
        id: "only-user",
        text: "first turn",
        timestamp: new Date(500),
      },
    ];
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: existingTail,
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 5 },
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        entries: [],
      },
    });

    expect(result.cursor).toBe(null);
    expect(result.cursorChanged).toBe(true);
    expect(result.tail).toEqual([]);
    expect(getUserTexts(result.tail)).toHaveLength(0);
  });

  it("treats a stale epoch reset as a replacement with the new epoch window", () => {
    const oldTail: StreamItem[] = [makeAssistantItem("old epoch message", "old-assistant")];
    const oldHead: StreamItem[] = [makeAssistantItem("old live head", "old-head")];

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: oldTail,
      currentHead: oldHead,
      currentCursor: { epoch: "old-epoch", startSeq: 1, endSeq: 95 },
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        epoch: "new-epoch",
        startCursor: { seq: 101 },
        endCursor: { seq: 105 },
        hasOlder: true,
        entries: [
          makeTimelineEntry(101, "new one"),
          makeTimelineEntry(102, "new two"),
          makeTimelineEntry(103, "new three"),
          makeTimelineEntry(104, "new four"),
          makeTimelineEntry(105, "new five"),
        ],
      },
    });

    expect(getAssistantTexts(result.tail)).toEqual([
      "new one",
      "new two",
      "new three",
      "new four",
      "new five",
    ]);
    expect(result.head).toEqual([]);
    expect(result.cursor).toEqual({ epoch: "new-epoch", startSeq: 101, endSeq: 105 });
    expect(result.sideEffects).not.toContainEqual({
      type: "catch_up",
      cursor: { epoch: "old-epoch", endSeq: 95 },
    });
  });

  it("performs bootstrap tail init without a redundant catch-up when no live rows overtook it", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: true,
      initRequestDirection: "tail",
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 5 },
        entries: [makeTimelineEntry(1, "first"), makeTimelineEntry(5, "last")],
      },
    });

    expect(result.tail.length).toBeGreaterThan(0);
    expect(result.head).toEqual([]);
    expect(result.cursorChanged).toBe(true);
    expect(result.cursor).toEqual({
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 5,
    });
    expect(result.sideEffects.find((e) => e.type === "catch_up")).toBeUndefined();
  });

  it("performs bootstrap tail init with catch-up side effect when live head rows overtook the tail", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: true,
      initRequestDirection: "tail",
      currentHead: [
        {
          id: "live-6",
          kind: "assistant_message",
          text: "live chunk past tail",
          timestamp: new Date("2026-01-01T00:00:06.000Z"),
          timelineCursor: { epoch: "epoch-1", anchorSeq: 6, seq: 6 },
        },
      ],
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 5 },
        entries: [makeTimelineEntry(1, "first"), makeTimelineEntry(5, "last")],
      },
    });

    expect(result.tail.length).toBeGreaterThan(0);
    expect(result.cursorChanged).toBe(true);
    expect(result.cursor).toEqual({
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 5,
    });

    const catchUp = result.sideEffects.find((e) => e.type === "catch_up");
    expect(catchUp).toBeDefined();
    expect(catchUp!.type === "catch_up" && catchUp!.cursor).toEqual({
      epoch: "epoch-1",
      endSeq: 5,
    });
  });

  it("appends incrementally for contiguous seqs", () => {
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 3,
    };

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentCursor: existingCursor,
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        entries: [makeTimelineEntry(4, "next-1"), makeTimelineEntry(5, "next-2")],
      },
    });

    expect(result.tail.length).toBeGreaterThan(0);
    expect(result.cursorChanged).toBe(true);
    expect(result.cursor).toEqual({
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 5,
    });
    expect(result.error).toBe(null);
  });

  it("reconciles a legacy canonical user message by content during an after-page response", () => {
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 1,
    };
    const submitted = makeSubmittedUserMessage("sent while catching up", "submitted-after");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [submitted],
      currentCursor: existingCursor,
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        entries: [
          {
            ...makeTimelineEntry(2, "sent while catching up", "user_message"),
            item: {
              type: "user_message",
              text: "sent while catching up",
              messageId: "canonical-after",
            },
          },
        ],
      },
    });

    const userMessages = result.tail.filter((item) => item.kind === "user_message");
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]).toMatchObject({
      id: "submitted-after",
      clientMessageId: "submitted-after",
      messageId: "canonical-after",
    });
  });

  it("reconciles a submitted user message by client message id", () => {
    const submitted = makeSubmittedUserMessage("local presentation", "client-message");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [submitted],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        entries: [
          {
            ...makeTimelineEntry(2, "provider presentation", "user_message"),
            item: {
              type: "user_message",
              text: "provider presentation",
              messageId: "provider-message",
              clientMessageId: "client-message",
            },
          },
        ],
      },
    });

    const userMessages = result.tail.filter((item) => item.kind === "user_message");
    expect(userMessages).toEqual([
      expect.objectContaining({
        id: "client-message",
        clientMessageId: "client-message",
        messageId: "provider-message",
        text: "local presentation",
      }),
    ]);
    expect(result.acknowledgedClientMessageIds).toEqual(["client-message"]);
  });

  it("acknowledges a submitted prompt from an otherwise unchanged tail snapshot", () => {
    const clientMessageId = "client-message";
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [makeSubmittedUserMessage("local presentation", clientMessageId)],
      currentCursor: { epoch: "epoch-1", startSeq: 2, endSeq: 4 },
      sendingClientMessageIds: [clientMessageId],
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        window: { minSeq: 1, maxSeq: 4, nextSeq: 5 },
        startCursor: { seq: 1 },
        endCursor: { seq: 4 },
        entries: [
          {
            ...makeTimelineEntry(1, "provider presentation", "user_message"),
            item: {
              type: "user_message",
              text: "provider presentation",
              messageId: clientMessageId,
              clientMessageId,
            },
          },
          {
            ...makeTimelineEntry(2, "assistant response", "assistant_message", 4),
            item: {
              type: "assistant_message",
              text: "assistant response",
              messageId: "assistant-message",
            },
          },
        ],
      },
    });

    expect(result.acknowledgedClientMessageIds).toEqual([clientMessageId]);
  });

  it("reconciles multiple submitted user messages in canonical order", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [
        makeSubmittedUserMessage("first prompt", "submitted-first"),
        makeSubmittedUserMessage("second prompt", "submitted-second"),
      ],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        startCursor: { seq: 2 },
        endCursor: { seq: 3 },
        entries: [
          {
            ...makeTimelineEntry(2, "first prompt", "user_message"),
            item: { type: "user_message", text: "first prompt", messageId: "submitted-first" },
          },
          {
            ...makeTimelineEntry(3, "second prompt", "user_message"),
            item: {
              type: "user_message",
              text: "second prompt",
              messageId: "submitted-second",
            },
          },
        ],
      },
    });

    expect(
      result.tail
        .filter((item) => item.kind === "user_message")
        .map((item) => ({ id: item.id, text: item.text, messageId: item.messageId })),
    ).toEqual([
      { id: "submitted-first", text: "first prompt", messageId: "submitted-first" },
      { id: "submitted-second", text: "second prompt", messageId: "submitted-second" },
    ]);
  });

  it.each([
    { source: "live prefix", text: "with the uncommit", seq: 2 },
    { source: "earlier projected page", text: "with the uncommitted changes.", seq: 4 },
  ])("reuses the assistant row from the $source across a steer", ({ text, seq }) => {
    const live = receiveSteer();
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [
        {
          ...makeAssistantItem(text, "m1"),
          messageId: "m1",
          timelineCursor: { epoch: "epoch-1", seq, anchorSeq: 2 },
        },
        ...live.tail.slice(1),
      ],
      currentHead: live.head,
      currentCursor: live.cursor ?? undefined,
      payload: {
        ...baseTimelineInput.payload,
        direction: "after",
        epoch: "epoch-1",
        startCursor: { seq: 4 },
        endCursor: { seq: 4 },
        entries: [
          {
            ...makeTimelineEntry(2, "with the uncommitted changes.", "assistant_message", 4),
            sourceSeqRanges: [
              { startSeq: 2, endSeq: 2 },
              { startSeq: 4, endSeq: 4 },
            ],
            item: {
              type: "assistant_message",
              text: "with the uncommitted changes.",
              messageId: "m1",
            },
          },
        ],
      },
    });

    expect([...result.tail, ...result.head]).toMatchObject([
      { kind: "assistant_message", text: "with the uncommitted changes.", messageId: "m1" },
      { kind: "user_message", text: "keep going" },
    ]);
  });

  it("keeps a tail submitted prompt before a reconciled live assistant head", () => {
    const prompt = makeSubmittedUserMessage("new prompt", "submitted-new-prompt");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [prompt],
      currentHead: [
        {
          ...makeAssistantItem("Hel", "answer-1"),
          messageId: "answer-1",
          timelineCursor: { epoch: "epoch-1", seq: 2, anchorSeq: 2 },
        },
      ],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 2 },
      payload: {
        ...baseTimelineInput.payload,
        direction: "after",
        epoch: "epoch-1",
        startCursor: { seq: 3 },
        endCursor: { seq: 3 },
        entries: [
          {
            ...makeTimelineEntry(2, "Hello", "assistant_message", 3),
            sourceSeqRanges: [{ startSeq: 2, endSeq: 3 }],
            item: {
              type: "assistant_message",
              text: "Hello",
              messageId: "answer-1",
            },
          },
        ],
      },
    });

    expect(
      [...result.tail, ...result.head]
        .filter((item) => item.kind === "assistant_message" || item.kind === "user_message")
        .map((item) => item.text),
    ).toEqual(["new prompt", "Hello"]);
  });

  it("keeps a tail submitted prompt before a live head flushed by catch-up", () => {
    const prompt = makeSubmittedUserMessage("new prompt", "submitted-new-prompt");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [prompt],
      currentHead: [
        {
          ...makeAssistantItem("Live response", "answer-1"),
          messageId: "answer-1",
        },
      ],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 2 },
      payload: {
        ...baseTimelineInput.payload,
        direction: "after",
        epoch: "epoch-1",
        startCursor: { seq: 3 },
        endCursor: { seq: 3 },
        entries: [
          makeToolCallTimelineEntry(3, "call-1", "running", {
            type: "read",
            filePath: "/tmp/example.ts",
          }),
        ],
      },
    });

    expect(
      [...result.tail, ...result.head]
        .filter((item) => item.kind === "assistant_message" || item.kind === "user_message")
        .map((item) => item.text),
    ).toEqual(["new prompt", "Live response"]);
  });

  it("keeps an active assistant head live when an old host sends its next delta in a page", () => {
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 2,
    };
    const currentHead = [
      {
        ...makeAssistantItem("This is a par"),
        timelineCursor: { epoch: "epoch-1", seq: 2, anchorSeq: 2 },
      },
    ];

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentHead,
      currentCursor: existingCursor,
      payload: {
        ...baseTimelineInput.payload,
        projection: "canonical",
        epoch: "epoch-1",
        entries: [makeTimelineEntry(3, "agraph")],
      },
    });

    expect(getAssistantTexts([...result.tail, ...result.head])).toEqual(["This is a paragraph"]);
    expect(result.cursor).toEqual({
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 3,
    });
  });

  it("does not replay an assistant prefix when catch-up completes an earlier tool call", () => {
    const live = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(makeToolCallTimelineEvent("call-1"), 1),
        makeStreamReducerEvent(makeAssistantTimelineEvent("Hel", "answer-1"), 2),
      ],
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
    });

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: live.tail,
      currentHead: live.head,
      currentCursor: live.cursor ?? undefined,
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        startCursor: { seq: 3 },
        endCursor: { seq: 4 },
        entries: [
          {
            ...makeToolCallTimelineEntry(1, "call-1", "completed", {
              type: "read",
              filePath: "/tmp/example.ts",
            }),
            seqEnd: 4,
            sourceSeqRanges: [
              { startSeq: 1, endSeq: 1 },
              { startSeq: 4, endSeq: 4 },
            ],
          },
          {
            ...makeTimelineEntry(2, "Hello", "assistant_message", 3),
            sourceSeqRanges: [{ startSeq: 2, endSeq: 3 }],
            item: {
              type: "assistant_message",
              text: "Hello",
              messageId: "answer-1",
            },
          },
        ],
      },
    });

    expect(getAssistantTexts([...result.tail, ...result.head])).toEqual(["Hello"]);
  });

  it("reconciles an identified projection with an overlapping anonymous live prefix", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentHead: [
        { ...makeAssistantItem("Hel"), timelineCursor: { epoch: "epoch-1", seq: 2, anchorSeq: 2 } },
      ],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 2 },
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        startCursor: { seq: 3 },
        endCursor: { seq: 3 },
        entries: [
          {
            ...makeTimelineEntry(2, "Hello", "assistant_message", 3),
            sourceSeqRanges: [{ startSeq: 2, endSeq: 3 }],
            item: {
              type: "assistant_message",
              text: "Hello",
              messageId: "answer-1",
            },
          },
        ],
      },
    });

    const assistants = [...result.tail, ...result.head].filter(
      (item) => item.kind === "assistant_message",
    );
    expect(assistants).toHaveLength(1);
    expect(assistants[0]).toMatchObject({ text: "Hello", messageId: "answer-1" });
  });

  it("replaces the whole live assistant message when reconciling projected history", () => {
    const live = processAgentStreamEvents({
      events: [makeStreamReducerEvent(makeAssistantTimelineEvent("First paragraph.\n\nSec"), 2)],
      currentTail: [],
      currentHead: [],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
    });
    expect(getAssistantTexts(live.tail)).toHaveLength(0);
    expect(getAssistantTexts(live.head)).toHaveLength(1);

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: live.tail,
      currentHead: live.head,
      currentCursor: live.cursor ?? undefined,
      payload: {
        ...baseTimelineInput.payload,
        direction: "after",
        epoch: "epoch-1",
        startCursor: { seq: 3 },
        endCursor: { seq: 3 },
        entries: [
          {
            ...makeTimelineEntry(
              2,
              "First paragraph.\n\nSecond paragraph.",
              "assistant_message",
              3,
            ),
            sourceSeqRanges: [{ startSeq: 2, endSeq: 3 }],
            item: {
              type: "assistant_message",
              text: "First paragraph.\n\nSecond paragraph.",
            },
          },
        ],
      },
    });

    expect(getAssistantTexts([...result.tail, ...result.head])).toEqual([
      "First paragraph.\n\nSecond paragraph.",
    ]);
  });

  it("keeps live reasoning contiguous across a carriage return chunk", () => {
    const live = processAgentStreamEvents({
      events: ["Think", "\r", "\nmore"].map((chunk, i) =>
        makeStreamReducerEvent(makeTimelineEvent(chunk, "reasoning"), i + 1),
      ),
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
    });
    expect([...live.tail, ...live.head]).toMatchObject([
      { kind: "thought", text: "Think\nmore", timelineCursor: { anchorSeq: 1, seq: 3 } },
    ]);
  });

  function splitPendingThought() {
    const first = processAgentStreamEvents({
      events: [makeStreamReducerEvent(makeTimelineEvent("Think", "reasoning"), 1)],
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
    });
    const pending = appendSubmittedUserMessage({
      ...first,
      message: makeSubmittedUserMessage("next", "pending"),
    });
    return processAgentStreamEvents({
      events: [makeStreamReducerEvent(makeTimelineEvent("ing", "reasoning"), 2)],
      currentTail: pending.tail,
      currentHead: pending.head,
      currentCursor: first.cursor ?? undefined,
    });
  }

  it.each([
    { direction: "after", mergeWindow: false, start: 3, end: 3, text: "Thinking." },
    { direction: "before", mergeWindow: true, start: 1, end: 3, text: "Thinking." },
    { direction: "before", mergeWindow: true, start: 1, end: 2, text: "Thinking" },
  ] as const)(
    "reconciles a thought above an unacknowledged prompt ($direction to $end)",
    ({ direction, mergeWindow, start, end, text }) => {
      const live = splitPendingThought();
      const result = processTimelineResponse({
        ...baseTimelineInput,
        currentTail: live.tail,
        currentHead: live.head,
        currentCursor: live.cursor ?? undefined,
        sendingClientMessageIds: ["pending"],
        payload: {
          ...baseTimelineInput.payload,
          epoch: "epoch-1",
          direction,
          mergeWindow,
          startCursor: { seq: start },
          endCursor: { seq: end },
          entries: [makeTimelineEntry(1, text, "reasoning", end)],
        },
      });
      expect([...result.tail, ...result.head]).toMatchObject([
        { kind: "thought", text, timelineCursor: { anchorSeq: 1, seq: end } },
        { kind: "user_message", text: "next" },
      ]);
    },
  );

  function recoverThought(turnId: string | undefined, openTurnId: string | null | undefined) {
    const partial = processTimelineResponse({
      ...baseTimelineInput,
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
        startCursor: { seq: 1 },
        endCursor: { seq: 1 },
        entries: [{ ...makeTimelineEntry(1, "Think", "reasoning"), turnId }],
      },
    });
    return processTimelineResponse({
      openTurnId,
      ...baseTimelineInput,
      currentTail: partial.tail,
      currentHead: partial.head,
      currentCursor: partial.cursor ?? undefined,
      payload: {
        ...baseTimelineInput.payload,
        window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
        startCursor: { seq: 2 },
        endCursor: { seq: 2 },
        entries: [{ ...makeTimelineEntry(1, "Thinking", "reasoning", 2), turnId }],
      },
    });
  }

  it.each([
    { name: "reset", reset: true },
    { name: "forward", reset: false },
  ])("resumes the open thought on a $name page", ({ reset }) => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      openTurnId: "active",
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
      payload: {
        ...baseTimelineInput.payload,
        reset,
        window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
        startCursor: { seq: 2 },
        endCursor: { seq: 2 },
        entries: [{ ...makeTimelineEntry(2, "Thinking", "reasoning"), turnId: "active" }],
      },
    });
    expect(result.head).toMatchObject([{ kind: "thought", status: "loading", text: "Thinking" }]);
  });

  it("keeps a recovered thought once when jumping back to the same snapshot", () => {
    const previous = recoverThought("active", "active");
    const result = processTimelineResponse({
      ...baseTimelineInput,
      openTurnId: "active",
      currentTail: previous.tail,
      currentHead: previous.head,
      currentCursor: previous.cursor ?? undefined,
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        mergeWindow: true,
        window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
        startCursor: { seq: 1 },
        endCursor: { seq: 2 },
        entries: [{ ...makeTimelineEntry(1, "Thinking", "reasoning", 2), turnId: "active" }],
      },
    });
    expect(result.tail).toEqual([]);
    expect(result.head).toEqual(previous.head);
  });

  it("orders a recovered thought before a later tool in a prompt jump", () => {
    const previous = recoverThought("active", "active");
    const result = processTimelineResponse({
      ...baseTimelineInput,
      openTurnId: "active",
      currentTail: previous.tail,
      currentHead: previous.head,
      currentCursor: previous.cursor ?? undefined,
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        mergeWindow: true,
        window: { minSeq: 1, maxSeq: 3, nextSeq: 4 },
        startCursor: { seq: 1 },
        endCursor: { seq: 3 },
        entries: [
          { ...makeTimelineEntry(1, "Thinking", "reasoning", 2), turnId: "active" },
          makeToolCallTimelineEntry(
            3,
            "read",
            "running",
            { type: "read", filePath: "a" },
            "active",
          ),
        ],
      },
    });
    expect(result.tail).toMatchObject([
      { kind: "thought", status: "ready" },
      { kind: "tool_call" },
    ]);
    expect(result.head).toEqual([]);
  });

  function replayThought(
    previous: ReturnType<typeof processAgentStreamEvents>,
    direction: "after" | "before",
  ) {
    return processTimelineResponse({
      ...baseTimelineInput,
      openTurnId: "active",
      currentTail: previous.tail,
      currentHead: previous.head,
      currentCursor: previous.cursor ?? undefined,
      payload: {
        ...baseTimelineInput.payload,
        direction,
        mergeWindow: direction === "before",
        window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
        startCursor: { seq: 1 },
        endCursor: { seq: 2 },
        entries: [{ ...makeTimelineEntry(1, "Thinking", "reasoning", 2), turnId: "active" }],
      },
    });
  }

  it("ignores a late reasoning page after a hidden todo", () => {
    const recovered = recoverThought("active", "active");
    const previous = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(
          {
            type: "timeline",
            provider: "claude",
            turnId: "active",
            item: { type: "todo", items: [] },
          },
          3,
        ),
      ],
      currentTail: recovered.tail,
      currentHead: recovered.head,
      currentCursor: recovered.cursor ?? undefined,
    });
    const result = replayThought(previous, "after");
    expect(result.head).toEqual([]);
    expect(result.tail).toMatchObject([{ kind: "thought", status: "ready" }]);
  });

  const liveThought = recoverThought("active", "active");
  it.each([
    { name: "live head", currentTail: liveThought.tail, currentHead: liveThought.head },
    {
      name: "restored history",
      currentTail: [...liveThought.tail, ...liveThought.head],
      currentHead: [],
    },
  ])(
    "preserves live reasoning across a reset at the same position ($name)",
    ({ currentTail, currentHead }) => {
      const result = processTimelineResponse({
        ...baseTimelineInput,
        openTurnId: "active",
        currentTail,
        currentHead,
        currentCursor: liveThought.cursor ?? undefined,
        payload: {
          ...baseTimelineInput.payload,
          reset: true,
          direction: "tail",
          window: { minSeq: 1, maxSeq: 2, nextSeq: 3 },
          startCursor: { seq: 1 },
          endCursor: { seq: 2 },
          entries: [{ ...makeTimelineEntry(1, "Thinking", "reasoning", 2), turnId: "active" }],
        },
      });
      expect(result.head).toMatchObject([
        { kind: "thought", status: "loading", text: "Thinking", timelineCursor: { seq: 2 } },
      ]);
      expect(result.tail).toEqual([]);
    },
  );

  it("resumes untagged reasoning only for a confirmed open legacy turn", () => {
    expect(recoverThought(undefined, null).head).toMatchObject([
      { kind: "thought", status: "loading" },
    ]);
    expect(recoverThought(undefined, undefined).head).toEqual([]);
  });

  it("keeps recovered reasoning settled after a permission decision", () => {
    const recovered = recoverThought("active", "active");
    const result = processAgentStreamEvents({
      events: [
        {
          event: {
            type: "permission_resolved",
            provider: "claude",
            requestId: "permission",
            resolution: { behavior: "allow" },
          },
          timestamp: new Date(1003),
          epoch: undefined,
          seq: undefined,
        },
      ],
      currentTail: recovered.tail,
      currentHead: recovered.head,
      currentCursor: recovered.cursor ?? undefined,
    });
    expect(result.head).toEqual([]);
    expect(replayThought(result, "before").head).toEqual([]);
    expect(result.tail).toMatchObject([{ kind: "thought", status: "ready" }]);
  });

  it("does not resume reasoning before a hidden todo on the same page", () => {
    const previous = recoverThought("active", undefined);
    const result = processTimelineResponse({
      ...baseTimelineInput,
      openTurnId: "active",
      currentTail: previous.tail,
      currentHead: previous.head,
      currentCursor: previous.cursor ?? undefined,
      payload: {
        ...baseTimelineInput.payload,
        window: { minSeq: 1, maxSeq: 4, nextSeq: 5 },
        startCursor: { seq: 3 },
        endCursor: { seq: 4 },
        entries: [
          { ...makeTimelineEntry(1, "Thinking.", "reasoning", 3), turnId: "active" },
          { ...makeTimelineEntry(4, ""), turnId: "active", item: { type: "todo", items: [] } },
        ],
      },
    });
    expect(result.head).toEqual([]);
    expect(result.tail).toMatchObject([{ kind: "thought", text: "Thinking.", status: "ready" }]);
  });

  it("flushes resumed reasoning before compaction", () => {
    const recovered = recoverThought("active", undefined);
    const result = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(
          {
            type: "timeline",
            provider: "claude",
            turnId: "active",
            item: { type: "reasoning", text: " more" },
          },
          3,
        ),
        makeStreamReducerEvent(
          {
            type: "timeline",
            provider: "claude",
            turnId: "active",
            item: { type: "compaction", status: "loading", trigger: "auto" },
          },
          4,
        ),
      ],
      currentTail: recovered.tail,
      currentHead: recovered.head,
      currentCursor: recovered.cursor ?? undefined,
    });
    expect(result.tail).toMatchObject([
      { kind: "thought", status: "ready", timelineCursor: { seq: 3 } },
      { kind: "compaction", timelineCursor: { seq: 4 } },
    ]);
    expect(result.head).toEqual([]);
  });

  it("resumes a hydrated thought when catch-up extends the open turn", () => {
    const result = recoverThought("active", "active");
    expect(result.head).toMatchObject([
      { kind: "thought", text: "Thinking", status: "loading", timelineCursor: { seq: 2 } },
    ]);
    const continued = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(
          {
            type: "timeline",
            provider: "claude",
            turnId: "active",
            item: { type: "reasoning", text: " more" },
          },
          3,
        ),
      ],
      currentTail: result.tail,
      currentHead: result.head,
      currentCursor: result.cursor ?? undefined,
    });
    expect(continued.tail).toEqual([]);
    expect(continued.head).toMatchObject([
      {
        kind: "thought",
        text: "Thinking more",
        status: "loading",
        timelineCursor: { anchorSeq: 1, seq: 3 },
      },
    ]);
    const reply = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(
          {
            type: "timeline",
            provider: "claude",
            turnId: "active",
            item: { type: "assistant_message", text: "answer" },
          },
          4,
        ),
      ],
      currentTail: continued.tail,
      currentHead: continued.head,
      currentCursor: continued.cursor ?? undefined,
    });
    expect(reply.tail).toMatchObject([{ kind: "thought", text: "Thinking more", status: "ready" }]);
    expect(reply.head).toMatchObject([{ kind: "assistant_message", text: "answer" }]);
  });

  it("keeps completed reasoning ready when the final chunk arrives in catch-up", () => {
    const live = splitPendingThought();
    const completed = processAgentStreamEvents({
      events: [
        {
          event: { type: "turn_completed", provider: "claude" },
          seq: undefined,
          epoch: undefined,
          timestamp: new Date(1004),
        },
      ],
      currentTail: live.tail,
      currentHead: live.head,
      currentCursor: live.cursor ?? undefined,
    });
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: completed.tail,
      currentHead: completed.head,
      currentCursor: completed.cursor ?? undefined,
      sendingClientMessageIds: ["pending"],
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        startCursor: { seq: 3 },
        endCursor: { seq: 3 },
        entries: [
          {
            ...makeTimelineEntry(1, "Thinking.", "reasoning", 3),
            turnMetrics: [{ label: "Steps", value: "1" }],
          },
        ],
      },
    });
    expect(result.tail[0]).toMatchObject({
      kind: "thought",
      text: "Thinking.",
      status: "ready",
      timelineCursor: { seq: 3 },
    });
  });

  it("preserves earlier reasoning across an invisible todo during catch-up", () => {
    const first = processTimelineResponse({
      ...baseTimelineInput,
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        reset: true,
        startCursor: { seq: 1 },
        endCursor: { seq: 3 },
        entries: [
          makeTimelineEntry(1, "A", "reasoning"),
          { ...makeTimelineEntry(2, ""), item: { type: "todo", items: [] } },
          makeTimelineEntry(3, "B", "reasoning"),
        ],
      },
    });
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: first.tail,
      currentHead: first.head,
      currentCursor: first.cursor ?? undefined,
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        startCursor: { seq: 4 },
        endCursor: { seq: 4 },
        entries: [makeTimelineEntry(3, "BC", "reasoning", 4)],
      },
    });
    expect([...result.tail, ...result.head]).toMatchObject([
      { kind: "thought", text: "A", timelineCursor: { anchorSeq: 1, seq: 1 } },
      { kind: "thought", text: "BC", timelineCursor: { anchorSeq: 3, seq: 4 } },
    ]);
  });

  it("keeps the previous thought's Fork position when a matching prefix contains CRLF", () => {
    const live = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(makeTimelineEvent("Think", "reasoning"), 1),
        makeStreamReducerEvent(makeTimelineEvent("next", "user_message"), 2),
        makeStreamReducerEvent(makeTimelineEvent("Think\r\nnow", "reasoning"), 3),
      ],
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
    });
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: live.tail,
      currentHead: live.head,
      currentCursor: live.cursor ?? undefined,
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        startCursor: { seq: 4 },
        endCursor: { seq: 4 },
        entries: [makeTimelineEntry(3, "Think\r\nnow.", "reasoning", 4)],
      },
    });
    const thoughts = [...result.tail, ...result.head].filter((item) => item.kind === "thought");
    expect(thoughts.map((item) => [item.text, item.timelineCursor?.seq])).toEqual([
      ["Think", 1],
      ["Think\nnow.", 4],
    ]);
  });

  it("does not replay a reasoning prefix when catch-up completes an earlier tool call", () => {
    const live = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(makeToolCallTimelineEvent("call-1"), 1),
        makeStreamReducerEvent(makeTimelineEvent("Thi", "reasoning"), 2),
      ],
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
    });

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: live.tail,
      currentHead: live.head,
      currentCursor: live.cursor ?? undefined,
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        startCursor: { seq: 3 },
        endCursor: { seq: 4 },
        entries: [
          {
            ...makeToolCallTimelineEntry(1, "call-1", "completed", {
              type: "read",
              filePath: "/tmp/example.ts",
            }),
            seqEnd: 4,
            sourceSeqRanges: [
              { startSeq: 1, endSeq: 1 },
              { startSeq: 4, endSeq: 4 },
            ],
          },
          {
            ...makeTimelineEntry(2, "Thinking", "reasoning", 3),
            turnMetrics: [{ label: "Steps", value: "1" }],
            sourceSeqRanges: [{ startSeq: 2, endSeq: 3 }],
          },
        ],
      },
    });

    const thoughts = [...result.tail, ...result.head].filter((item) => item.kind === "thought");
    expect(thoughts).toHaveLength(1);
    expect(thoughts[0]).toMatchObject({
      text: "Thinking",
      timelineCursor: { epoch: "epoch-1", anchorSeq: 2, seq: 3 },
      turnMetrics: [{ label: "Steps", value: "1" }],
    });
  });

  it("does not move a submitted prompt when catch-up history arrives", () => {
    const prompt = makeSubmittedUserMessage("New prompt", "new-prompt");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [makeAssistantItem("Earlier answer", "earlier-answer"), prompt],
      currentHead: [],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 2 },
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        startCursor: { seq: 3 },
        endCursor: { seq: 3 },
        entries: [makeTimelineEntry(3, "Missed answer")],
      },
    });

    expect(
      [...result.tail, ...result.head]
        .filter((item) => item.kind === "assistant_message" || item.kind === "user_message")
        .map((item) => item.text),
    ).toEqual(["Earlier answer", "New prompt", "Missed answer"]);
  });

  it("does not move an unmatched head prompt when catch-up history arrives", () => {
    const prompt = makeSubmittedUserMessage("New prompt", "new-prompt");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [],
      currentHead: [makeAssistantItem("Live answer", "live-answer"), prompt],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 2 },
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        startCursor: { seq: 3 },
        endCursor: { seq: 3 },
        entries: [
          makeToolCallTimelineEntry(3, "missed-call", "completed", {
            type: "read",
            filePath: "/tmp/missed.ts",
          }),
        ],
      },
    });

    expect([...result.tail, ...result.head].map((item) => item.kind)).toEqual([
      "assistant_message",
      "user_message",
      "tool_call",
    ]);
  });

  it("moves an acknowledged head prompt to its catch-up sequence position", () => {
    const prompt = makeSubmittedUserMessage("New prompt", "new-prompt");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [],
      currentHead: [makeAssistantItem("Live answer", "live-answer"), prompt],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 2 },
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        startCursor: { seq: 3 },
        endCursor: { seq: 4 },
        entries: [
          makeToolCallTimelineEntry(3, "missed-call", "completed", {
            type: "read",
            filePath: "/tmp/missed.ts",
          }),
          {
            ...makeTimelineEntry(4, "New prompt", "user_message"),
            item: {
              type: "user_message",
              text: "New prompt",
              messageId: "new-prompt",
            },
          },
        ],
      },
    });

    expect([...result.tail, ...result.head].map((item) => item.kind)).toEqual([
      "assistant_message",
      "tool_call",
      "user_message",
    ]);
    expect(
      [...result.tail, ...result.head]
        .filter((item) => item.kind === "user_message")
        .map((item) => item.clientMessageId),
    ).toEqual(["new-prompt"]);
  });

  it("does not move a prompt around unrelated catch-up history", () => {
    const prompt = makeSubmittedUserMessage("New prompt", "new-prompt");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [makeAssistantItem("Earlier answer", "earlier-answer"), prompt],
      currentHead: [
        {
          ...makeAssistantItem("Live response", "live-response"),
          messageId: "live-response",
        },
      ],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 2 },
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        startCursor: { seq: 3 },
        endCursor: { seq: 4 },
        entries: [
          {
            ...makeTimelineEntry(3, "Missed answer"),
            item: {
              type: "assistant_message",
              text: "Missed answer",
              messageId: "missed-answer",
            },
          },
          {
            ...makeTimelineEntry(4, "Remote prompt", "user_message"),
            item: {
              type: "user_message",
              text: "Remote prompt",
              messageId: "remote-prompt",
            },
          },
        ],
      },
    });

    expect(
      [...result.tail, ...result.head]
        .filter((item) => item.kind === "assistant_message" || item.kind === "user_message")
        .map((item) => item.text),
    ).toEqual(["Earlier answer", "New prompt", "Live response", "Missed answer", "Remote prompt"]);
  });

  it("does not move a prompt or its live answer around catch-up history", () => {
    const prompt = makeSubmittedUserMessage("New prompt", "new-prompt");
    const live = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(
          makeAssistantTimelineEvent("First paragraph.\n\nSecond paragraph", "live-response"),
          2,
        ),
      ],
      currentTail: [prompt],
      currentHead: [],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
    });

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: live.tail,
      currentHead: live.head,
      currentCursor: live.cursor ?? undefined,
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        startCursor: { seq: 3 },
        endCursor: { seq: 3 },
        entries: [
          {
            ...makeTimelineEntry(3, "Missed answer"),
            item: {
              type: "assistant_message",
              text: "Missed answer",
              messageId: "missed-answer",
            },
          },
        ],
      },
    });

    expect(
      [...result.tail, ...result.head]
        .filter((item) => item.kind === "assistant_message" || item.kind === "user_message")
        .map((item) => item.text),
    ).toEqual(["New prompt", "First paragraph.\n\nSecond paragraph", "Missed answer"]);
  });

  it("does not move a prompt or its live answer around catch-up tool history", () => {
    const prompt = makeSubmittedUserMessage("New prompt", "new-prompt");
    const live = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(
          makeAssistantTimelineEvent("First paragraph.\n\nSecond paragraph", "live-response"),
          2,
        ),
      ],
      currentTail: [prompt],
      currentHead: [],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
    });

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: live.tail,
      currentHead: live.head,
      currentCursor: live.cursor ?? undefined,
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        startCursor: { seq: 3 },
        endCursor: { seq: 3 },
        entries: [
          makeToolCallTimelineEntry(3, "missed-call", "completed", {
            type: "read",
            filePath: "/tmp/missed.ts",
          }),
        ],
      },
    });

    expect([...result.tail, ...result.head].map((item) => item.kind)).toEqual([
      "user_message",
      "assistant_message",
      "tool_call",
    ]);
  });

  it("never moves submitted messages behind a later assistant response", () => {
    const unmatched = makeSubmittedUserMessage("first submission", "client-first");
    const acknowledged: StreamItem[] = [
      {
        kind: "user_message",
        id: "provider-second",
        clientMessageId: "client-second",
        text: "second submission",
        timestamp: new Date(2000),
      },
      {
        kind: "user_message",
        id: "provider-third",
        clientMessageId: "client-third",
        text: "third submission",
        timestamp: new Date(3000),
      },
    ];

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [unmatched, ...acknowledged],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 3 },
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        startCursor: { seq: 4 },
        endCursor: { seq: 4 },
        entries: [
          {
            ...makeTimelineEntry(4, "response to all three submissions"),
            item: {
              type: "assistant_message",
              text: "response to all three submissions",
              messageId: "assistant-response",
            },
          },
        ],
      },
    });

    expect(
      [...result.tail, ...result.head].map((item) => ({
        kind: item.kind,
        id: item.id,
        text: "text" in item ? item.text : undefined,
      })),
    ).toEqual([
      { kind: "user_message", id: "client-first", text: "first submission" },
      { kind: "user_message", id: "provider-second", text: "second submission" },
      { kind: "user_message", id: "provider-third", text: "third submission" },
      {
        kind: "assistant_message",
        id: "assistant-response",
        text: "response to all three submissions",
      },
    ]);
  });

  it("places a local prompt after an earlier remote canonical row", () => {
    const prompt = makeSubmittedUserMessage("Local prompt", "local-prompt");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [prompt],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        startCursor: { seq: 2 },
        endCursor: { seq: 3 },
        entries: [
          {
            ...makeTimelineEntry(2, "Remote prompt", "user_message"),
            item: {
              type: "user_message",
              text: "Remote prompt",
              messageId: "remote-prompt",
            },
          },
          {
            ...makeTimelineEntry(3, "Local prompt", "user_message"),
            item: {
              type: "user_message",
              text: "Local prompt",
              messageId: "local-prompt",
            },
          },
        ],
      },
    });

    expect(
      result.tail.filter((item) => item.kind === "user_message").map((item) => item.text),
    ).toEqual(["Remote prompt", "Local prompt"]);
  });

  it("keeps an unmatched submitted prompt when catch-up contains only a remote user row", () => {
    const prompt = makeSubmittedUserMessage("Local prompt", "local-prompt");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [prompt],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        startCursor: { seq: 2 },
        endCursor: { seq: 2 },
        entries: [
          {
            ...makeTimelineEntry(2, "Remote prompt", "user_message"),
            item: {
              type: "user_message",
              text: "Remote prompt",
              messageId: "remote-prompt",
            },
          },
        ],
      },
    });

    expect(
      result.tail.filter((item) => item.kind === "user_message").map((item) => item.text),
    ).toEqual(["Local prompt", "Remote prompt"]);
  });

  it("does not match equal prompt text when canonical client message ids differ", () => {
    const prompt = makeSubmittedUserMessage("continue", "local-prompt");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [prompt],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        startCursor: { seq: 2 },
        endCursor: { seq: 2 },
        entries: [
          {
            ...makeTimelineEntry(2, "continue", "user_message"),
            item: {
              type: "user_message",
              text: "continue",
              messageId: "remote-prompt",
              clientMessageId: "remote-client-prompt",
            },
          },
        ],
      },
    });

    expect(
      result.tail
        .filter((item) => item.kind === "user_message")
        .map((item) => ({ id: item.id, messageId: item.messageId })),
    ).toEqual([
      { id: "local-prompt", messageId: undefined },
      { id: "remote-client-prompt", messageId: "remote-prompt" },
    ]);
  });

  it("assigns unique row ids when batched user messages share a provider messageId", () => {
    const sharedProviderMessageId = "9ffc3d6e-f0ff-4005-8675-e76e9c5eb5a8";
    const result = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: true,
      initRequestDirection: "tail",
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 2 },
        entries: [
          {
            ...makeTimelineEntry(1, "first queued prompt", "user_message"),
            item: {
              type: "user_message",
              text: "first queued prompt",
              messageId: sharedProviderMessageId,
              clientMessageId: "client-queued-1",
            },
          },
          {
            ...makeTimelineEntry(2, "second direct prompt", "user_message"),
            item: {
              type: "user_message",
              text: "second direct prompt",
              messageId: sharedProviderMessageId,
              clientMessageId: "client-direct-2",
            },
          },
        ],
      },
    });

    expect(
      result.tail.map((item) =>
        item.kind === "user_message"
          ? { id: item.id, clientMessageId: item.clientMessageId, messageId: item.messageId }
          : null,
      ),
    ).toEqual([
      {
        id: "client-queued-1",
        clientMessageId: "client-queued-1",
        messageId: sharedProviderMessageId,
      },
      {
        id: "client-direct-2",
        clientMessageId: "client-direct-2",
        messageId: sharedProviderMessageId,
      },
    ]);
  });

  it("hydrates a fetched in-progress tool call as one item and streams the next update on top", () => {
    const fetched = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: true,
      initRequestDirection: "tail",
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        epoch: "epoch-1",
        startCursor: { seq: 10 },
        endCursor: { seq: 250 },
        entries: [
          {
            ...makeToolCallTimelineEntry(10, "call-1", "running", {
              type: "read",
              filePath: "/tmp/example.ts",
            }),
            seqEnd: 250,
            sourceSeqRanges: [
              { startSeq: 10, endSeq: 10 },
              { startSeq: 250, endSeq: 250 },
            ],
            collapsed: ["tool_lifecycle"],
          },
        ],
      },
    });

    expect(getAgentToolCalls(fetched.tail)).toHaveLength(1);
    expect(fetched.cursor).toEqual({ epoch: "epoch-1", startSeq: 10, endSeq: 250 });

    const streamed = processAgentStreamEvent({
      ...baseStreamInput,
      currentTail: fetched.tail,
      currentHead: fetched.head,
      currentCursor: fetched.cursor ?? undefined,
      seq: 251,
      epoch: "epoch-1",
      event: {
        type: "timeline",
        provider: "claude",
        item: {
          type: "tool_call",
          callId: "call-1",
          name: "Read",
          status: "completed",
          detail: {
            type: "read",
            filePath: "/tmp/example.ts",
          },
          error: null,
        },
      } as AgentStreamEventPayload,
    });

    const tools = getAgentToolCalls(streamed.tail);
    expect(tools).toHaveLength(1);
    expect(tools[0]?.payload.data.status).toBe("completed");
    expect(streamed.cursor).toEqual({ epoch: "epoch-1", startSeq: 10, endSeq: 251 });
  });

  it("accepts an after-page projected tool update whose item started before the cursor", () => {
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 10,
      endSeq: 249,
    };
    const runningTool = hydrateStreamState(
      [
        {
          event: makeToolCallTimelineEvent("call-1"),
          timestamp: new Date(1010),
        },
      ],
      { source: "canonical" },
    );

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: runningTool,
      currentCursor: existingCursor,
      payload: {
        ...baseTimelineInput.payload,
        direction: "after",
        epoch: "epoch-1",
        startCursor: { seq: 250 },
        endCursor: { seq: 250 },
        entries: [
          {
            ...makeToolCallTimelineEntry(10, "call-1", "completed", {
              type: "read",
              filePath: "/tmp/example.ts",
            }),
            seqEnd: 250,
            sourceSeqRanges: [
              { startSeq: 10, endSeq: 10 },
              { startSeq: 250, endSeq: 250 },
            ],
            collapsed: ["tool_lifecycle"],
          },
        ],
      },
    });

    const catchUp = result.sideEffects.find((effect) => effect.type === "catch_up");
    const tools = getAgentToolCalls(result.tail);
    expect(catchUp).toBeUndefined();
    expect(tools).toHaveLength(1);
    expect(tools[0]?.payload.data.status).toBe("completed");
    expect(result.cursor).toEqual({ epoch: "epoch-1", startSeq: 10, endSeq: 250 });
  });

  it("replaces an active assistant head when after-page returns a full projected assistant item", () => {
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 3,
    };
    const currentHead = [
      { ...makeAssistantItem("ABC"), timelineCursor: { epoch: "epoch-1", seq: 3, anchorSeq: 1 } },
    ];

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentHead,
      currentCursor: existingCursor,
      payload: {
        ...baseTimelineInput.payload,
        direction: "after",
        epoch: "epoch-1",
        startCursor: { seq: 4 },
        endCursor: { seq: 5 },
        entries: [
          {
            ...makeTimelineEntry(1, "ABCDE"),
            seqEnd: 5,
            sourceSeqRanges: [{ startSeq: 1, endSeq: 5 }],
            collapsed: ["assistant_merge"],
          },
        ],
      },
    });

    expect(getAssistantTexts(result.tail)).toEqual([]);
    expect(getAssistantTexts(result.head)).toEqual(["ABCDE"]);
    expect(result.cursor).toEqual({ epoch: "epoch-1", startSeq: 1, endSeq: 5 });
  });

  it("detects gap and emits catch-up side effect", () => {
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 3,
    };

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentCursor: existingCursor,
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        entries: [makeTimelineEntry(10, "far ahead")],
      },
    });

    // Gap should trigger catch-up
    const catchUp = result.sideEffects.find((e) => e.type === "catch_up");
    expect(catchUp).toBeDefined();
    expect(catchUp!.type === "catch_up" && catchUp!.cursor).toEqual({
      epoch: "epoch-1",
      endSeq: 3,
    });
  });

  it("drops stale entries silently", () => {
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 8,
    };

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentCursor: existingCursor,
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        entries: [makeTimelineEntry(5, "old"), makeTimelineEntry(7, "also old")],
      },
    });

    // No new items appended (all dropped as stale)
    expect(result.tail).toBe(baseTimelineInput.currentTail);
    expect(result.cursorChanged).toBe(false);
    expect(result.older).toBe("unchanged");
  });

  it("prepends older before-cursor entries and only expands the start cursor", () => {
    const currentTail: StreamItem[] = [
      {
        kind: "user_message",
        id: "current-3",
        text: "current-3",
        timestamp: new Date(3000),
      },
    ];
    const currentHead = [makeAssistantItem("live head")];
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 3,
      endSeq: 5,
    };

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail,
      currentHead,
      currentCursor: existingCursor,
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 2 },
        entries: [
          makeTimelineEntry(1, "older-1", "user_message"),
          makeTimelineEntry(2, "older-2", "user_message"),
        ],
      },
    });

    expect(getUserTexts(result.tail)).toEqual(["older-1", "older-2", "current-3"]);
    expect(result.head).toBe(currentHead);
    expect(result.cursorChanged).toBe(true);
    expect(result.cursor).toEqual({
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 5,
    });
    expect(result.older).toBe("none");
  });

  it("keeps only projected entries anchored in an older response page", () => {
    const currentTail: StreamItem[] = [
      {
        kind: "user_message",
        id: "current-81",
        text: "current-81",
        timestamp: new Date(81000),
      },
    ];

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail,
      currentCursor: { epoch: "epoch-1", startSeq: 81, endSeq: 100 },
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        projection: "projected",
        epoch: "epoch-1",
        startCursor: { seq: 41 },
        endCursor: { seq: 80 },
        hasOlder: true,
        entries: [
          makeTimelineEntry(1, "wide assistant", "assistant_message", 80),
          makeTimelineEntry(50, "owned by this page", "user_message"),
        ],
      },
    });

    expect(getAssistantTexts(result.tail)).toEqual([]);
    expect(getUserTexts(result.tail)).toEqual(["owned by this page", "current-81"]);
    expect(result.cursor).toEqual({ epoch: "epoch-1", startSeq: 41, endSeq: 100 });
    expect(result.older).toBe("available");
  });

  it("advances through an older projected page with no anchored entries", () => {
    const currentTail: StreamItem[] = [
      {
        kind: "user_message",
        id: "current-81",
        text: "current-81",
        timestamp: new Date(81000),
      },
    ];

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail,
      currentCursor: { epoch: "epoch-1", startSeq: 81, endSeq: 100 },
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        projection: "projected",
        epoch: "epoch-1",
        startCursor: { seq: 41 },
        endCursor: { seq: 80 },
        hasOlder: true,
        entries: [makeTimelineEntry(1, "wide assistant", "assistant_message", 80)],
      },
    });

    expect(result.tail).toBe(currentTail);
    expect(result.cursor).toEqual({ epoch: "epoch-1", startSeq: 41, endSeq: 100 });
    expect(result.cursorChanged).toBe(true);
    expect(result.older).toBe("available");
  });

  it("gives prepended assistant blocks unique ids across independently hydrated pages", () => {
    const currentTail: StreamItem[] = [
      {
        kind: "user_message",
        id: "current-81",
        text: "current-81",
        timestamp: new Date(81000),
      },
      {
        kind: "assistant_message",
        id: "shared-provider-message",
        messageId: "shared-provider-message",
        text: "newer assistant block",
        timestamp: new Date(82000),
      },
    ];

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail,
      currentCursor: { epoch: "epoch-1", startSeq: 81, endSeq: 100 },
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        projection: "projected",
        epoch: "epoch-1",
        startCursor: { seq: 41 },
        endCursor: { seq: 80 },
        hasOlder: true,
        entries: [
          {
            ...makeTimelineEntry(50, "older assistant block"),
            item: {
              type: "assistant_message",
              text: "older assistant block",
              messageId: "shared-provider-message",
            },
          },
        ],
      },
    });

    const assistants = result.tail.filter((item) => item.kind === "assistant_message");
    expect(assistants.map((item) => item.messageId)).toEqual([
      "shared-provider-message",
      "shared-provider-message",
    ]);
    expect(new Set(assistants.map((item) => item.id)).size).toBe(2);
  });

  it("retains the current timeline while merging a disjoint prompt-jump window", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [
        {
          kind: "user_message",
          id: "newest",
          text: "newest",
          timestamp: new Date(1000),
          timelineCursor: { epoch: "epoch-1", seq: 100, anchorSeq: 100 },
        },
        makeSubmittedUserMessage("pending submission", "pending-submission"),
      ],
      currentCursor: { epoch: "epoch-1", startSeq: 80, endSeq: 100 },
      sendingClientMessageIds: ["pending-submission"],
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        mergeWindow: true,
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 40 },
        hasOlder: false,
        hasNewer: true,
        entries: [makeTimelineEntry(1, "oldest", "user_message")],
      },
    });

    expect(getUserTexts(result.tail)).toEqual(["oldest", "newest", "pending submission"]);
    expect(result.cursor).toEqual({
      epoch: "epoch-1",
      startSeq: 80,
      endSeq: 100,
      retainedRanges: [{ startSeq: 1, endSeq: 40, hasOlder: false }],
    });
    // The rows between the two ranges are still to be loaded.
    expect(result.older).toBe("available");
    expect(result.sideEffects).not.toContainEqual(expect.objectContaining({ type: "catch_up" }));
  });

  it("keeps whole live assistant messages ordered when merging a disjoint prompt-jump window", () => {
    const live = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(
          makeAssistantTimelineEvent("First paragraph.\n\nSecond", "assistant-1"),
          80,
        ),
        makeStreamReducerEvent(makeAssistantTimelineEvent(" paragraph.", "assistant-1"), 81),
        makeStreamReducerEvent(makeTimelineEvent("newest prompt", "user_message"), 82),
      ],
      currentTail: [],
      currentHead: [],
      currentCursor: { epoch: "epoch-1", startSeq: 60, endSeq: 79 },
    });
    expect(getAssistantTexts([...live.tail, ...live.head])).toEqual([
      "First paragraph.\n\nSecond paragraph.",
    ]);

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: live.tail,
      currentHead: live.head,
      currentCursor: live.cursor ?? undefined,
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        mergeWindow: true,
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 40 },
        hasOlder: false,
        hasNewer: true,
        entries: [makeTimelineEntry(1, "oldest prompt", "user_message")],
      },
    });

    expect(getAssistantTexts([...result.tail, ...result.head])).toEqual([
      "First paragraph.\n\nSecond paragraph.",
    ]);
  });

  it("fills the gap between a retained prompt window and the contiguous tail", () => {
    const currentTail: StreamItem[] = [
      {
        kind: "user_message",
        id: "oldest",
        text: "oldest",
        timestamp: new Date(1000),
        timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
      },
      {
        kind: "user_message",
        id: "newest",
        text: "newest",
        timestamp: new Date(100_000),
        timelineCursor: { epoch: "epoch-1", seq: 100, anchorSeq: 100 },
      },
    ];

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail,
      currentCursor: {
        epoch: "epoch-1",
        startSeq: 80,
        endSeq: 100,
        retainedRanges: [{ startSeq: 1, endSeq: 40, hasOlder: false }],
      },
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        epoch: "epoch-1",
        startCursor: { seq: 40 },
        endCursor: { seq: 79 },
        hasOlder: true,
        entries: [makeTimelineEntry(50, "bridge", "user_message")],
      },
    });

    expect(getUserTexts(result.tail)).toEqual(["oldest", "bridge", "newest"]);
    expect(result.cursor).toEqual({ epoch: "epoch-1", startSeq: 1, endSeq: 100 });
    expect(result.older).toBe("none");
  });

  it.each(["tail", "head"] as const)(
    "reconciles a pending submission from the %s included in a prompt-jump window",
    (lane) => {
      const clientMessageId = "pending-submission";
      const pending = makeSubmittedUserMessage("local pending prompt", clientMessageId);
      const result = processTimelineResponse({
        ...baseTimelineInput,
        currentTail: [
          {
            kind: "user_message",
            id: "newest",
            text: "newest",
            timestamp: new Date(100_000),
            timelineCursor: { epoch: "epoch-1", seq: 100, anchorSeq: 100 },
          },
          ...(lane === "tail" ? [pending] : []),
        ],
        currentHead: lane === "head" ? [pending] : [],
        currentCursor: { epoch: "epoch-1", startSeq: 80, endSeq: 100 },
        sendingClientMessageIds: [clientMessageId],
        payload: {
          ...baseTimelineInput.payload,
          direction: "before",
          mergeWindow: true,
          epoch: "epoch-1",
          startCursor: { seq: 1 },
          endCursor: { seq: 40 },
          hasOlder: false,
          hasNewer: true,
          entries: [
            {
              ...makeTimelineEntry(1, "canonical pending prompt", "user_message"),
              item: {
                type: "user_message",
                text: "canonical pending prompt",
                messageId: "canonical-message",
                clientMessageId,
              },
            },
          ],
        },
      });

      expect({
        userMessages: result.tail
          .filter((item) => item.kind === "user_message")
          .map(({ text, messageId, timelineCursor }) => ({ text, messageId, timelineCursor })),
        head: result.head,
        acknowledgedClientMessageIds: result.acknowledgedClientMessageIds,
      }).toEqual({
        userMessages: [
          {
            text: "local pending prompt",
            messageId: "canonical-message",
            timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
          },
          {
            text: "newest",
            messageId: undefined,
            timelineCursor: { epoch: "epoch-1", seq: 100, anchorSeq: 100 },
          },
        ],
        head: [],
        acknowledgedClientMessageIds: [clientMessageId],
      });
    },
  );

  it("does not duplicate a projected tool row that spans a prompt-jump window", () => {
    const currentTail = hydrateStreamState(
      [
        {
          event: makeToolCallTimelineEvent("call-1"),
          timestamp: new Date(500),
          timelineCursor: { epoch: "epoch-1", seq: 500, anchorSeq: 500 },
        },
      ],
      { source: "canonical" },
    );
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail,
      currentCursor: { epoch: "epoch-1", startSeq: 400, endSeq: 500 },
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        projection: "projected",
        mergeWindow: true,
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 40 },
        hasOlder: false,
        hasNewer: true,
        entries: [
          {
            ...makeToolCallTimelineEntry(1, "call-1", "completed", {
              type: "read",
              filePath: "/tmp/example.ts",
            }),
            seqEnd: 500,
            sourceSeqRanges: [
              { startSeq: 1, endSeq: 1 },
              { startSeq: 500, endSeq: 500 },
            ],
            collapsed: ["tool_lifecycle"],
          },
          makeTimelineEntry(2, "Next prompt", "user_message"),
          makeTimelineEntry(3, "Next reply"),
        ],
      },
    });

    expect(result.tail.map((item) => item.kind)).toEqual([
      "tool_call",
      "user_message",
      "assistant_message",
    ]);
    expect(
      getAgentToolCalls(result.tail).map((item) => ({
        callId: item.payload.data.callId,
        status: item.payload.data.status,
        timelineCursor: item.timelineCursor,
      })),
    ).toEqual([
      {
        callId: "call-1",
        status: "completed",
        timelineCursor: { epoch: "epoch-1", seq: 500, anchorSeq: 1 },
      },
    ]);
  });

  it("does not duplicate a projected assistant row that spans a prompt-jump window", () => {
    const timestamp = new Date(500);
    const currentTail: StreamItem[] = [
      {
        ...makeAssistantItem("projected response", "loaded-assistant"),
        messageId: "assistant-message",
        timestamp,
        timelineCursor: { epoch: "epoch-1", seq: 500, anchorSeq: 500 },
      },
    ];
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail,
      currentCursor: { epoch: "epoch-1", startSeq: 400, endSeq: 500 },
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        projection: "projected",
        mergeWindow: true,
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 40 },
        hasOlder: false,
        hasNewer: true,
        entries: [
          {
            ...makeTimelineEntry(1, "projected response"),
            item: {
              type: "assistant_message",
              text: "projected response",
              messageId: "assistant-message",
            },
            timestamp: timestamp.toISOString(),
            seqEnd: 500,
            sourceSeqRanges: [
              { startSeq: 1, endSeq: 1 },
              { startSeq: 500, endSeq: 500 },
            ],
          },
        ],
      },
    });

    expect(
      result.tail
        .filter((item) => item.kind === "assistant_message")
        .map(({ id, text, messageId, timelineCursor }) => ({
          id,
          text,
          messageId,
          timelineCursor,
        })),
    ).toEqual([
      {
        id: "loaded-assistant",
        text: "projected response",
        messageId: "assistant-message",
        timelineCursor: { epoch: "epoch-1", seq: 500, anchorSeq: 1 },
      },
    ]);
  });

  it("keeps a before page that lands below a resume-tail replacement and leaves the gap loadable", () => {
    const currentTail: StreamItem[] = [
      {
        kind: "user_message",
        id: "current-200",
        text: "current-200",
        timestamp: new Date(3200),
        timelineCursor: { epoch: "epoch-1", seq: 200, anchorSeq: 200 },
      },
    ];
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 200,
      endSeq: 240,
    };

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail,
      currentCursor: existingCursor,
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 39 },
        entries: [makeTimelineEntry(39, "older page", "user_message")],
      },
    });

    expect(getUserTexts(result.tail)).toEqual(["older page", "current-200"]);
    expect(result.cursor).toEqual({
      ...existingCursor,
      retainedRanges: [{ startSeq: 1, endSeq: 39, hasOlder: false }],
    });
    expect(result.older).toBe("available");
  });

  it("does not reconcile an active submitted user message from a before-page response", () => {
    const submitted = makeSubmittedUserMessage("active prompt", "submitted-active");
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 3,
      endSeq: 5,
    };

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [submitted],
      currentCursor: existingCursor,
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 2 },
        entries: [
          {
            ...makeTimelineEntry(1, "older prompt", "user_message"),
            item: {
              type: "user_message",
              text: "older prompt",
              messageId: "canonical-before",
            },
          },
        ],
      },
    });

    const userMessages = result.tail.filter((item) => item.kind === "user_message");
    expect(userMessages).toHaveLength(2);
    expect(userMessages.map((item) => item.id)).toEqual(["canonical-before", "submitted-active"]);
    expect(userMessages[1]?.clientMessageId).toBe("submitted-active");
  });

  it("leaves the cursor alone when a before page makes no progress", () => {
    const currentTail: StreamItem[] = [
      {
        kind: "user_message",
        id: "current-3",
        text: "current-3",
        timestamp: new Date(3000),
      },
    ];
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 3,
      endSeq: 5,
    };

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail,
      currentCursor: existingCursor,
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        epoch: "epoch-1",
        startCursor: { seq: 3 },
        endCursor: { seq: 4 },
        entries: [
          makeTimelineEntry(3, "overlap-3", "user_message"),
          makeTimelineEntry(4, "overlap-4", "user_message"),
        ],
      },
    });

    expect(result.tail).toBe(currentTail);
    expect(result.cursorChanged).toBe(false);
    expect(result.cursor).toBe(existingCursor);
  });

  it("joins a reply an old host split across the older-page boundary", () => {
    const currentTail = [
      {
        ...makeAssistantItem("newer chunk", "assistant-newer"),
        timelineCursor: { epoch: "epoch-1", seq: 5, anchorSeq: 3 },
      },
    ];
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 3,
      endSeq: 5,
    };

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail,
      currentCursor: existingCursor,
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        projection: "canonical",
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 2 },
        entries: [makeTimelineEntry(1, "older "), makeTimelineEntry(2, "chunk ")],
      },
    });

    expect(getAssistantTexts(result.tail)).toEqual(["older chunk newer chunk"]);
    expect(result.tail[0]).toEqual(
      expect.objectContaining({
        id: "assistant-newer",
        timelineCursor: { epoch: "epoch-1", seq: 5, anchorSeq: 1 },
      }),
    );
    expect(result.cursor).toEqual({
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 5,
    });
  });

  it("coalesces tool call lifecycle rows across the older-page prepend boundary", () => {
    const callId = "toolu_boundary";
    const turnId = "turn-boundary";
    const currentTail = hydrateStreamState(
      [
        {
          event: {
            type: "timeline",
            provider: "claude",
            turnId,
            item: makeToolCallTimelineEntry(3, callId, "completed", {
              type: "read",
              filePath: "/tmp/example.ts",
            }).item,
          } as AgentStreamEventPayload,
          timestamp: new Date(3000),
          timelineCursor: { epoch: "epoch-1", seq: 3, anchorSeq: 3 },
        },
      ],
      { source: "canonical" },
    );
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 3,
      endSeq: 5,
    };

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail,
      currentCursor: existingCursor,
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 2 },
        entries: [
          makeToolCallTimelineEntry(
            1,
            callId,
            "running",
            {
              type: "unknown",
              input: { file_path: "/tmp/example.ts" },
              output: null,
            },
            turnId,
          ),
        ],
      },
    });

    const toolCalls = getAgentToolCalls(result.tail);
    expect(
      toolCalls.map((item) => ({
        id: item.id,
        callId: item.payload.data.callId,
        status: item.payload.data.status,
        detailType: item.payload.data.detail.type,
      })),
    ).toEqual([
      {
        id: `agent_tool_turn:${turnId}/${callId}`,
        callId,
        status: "completed",
        detailType: "read",
      },
    ]);
  });

  it("keeps the newest plugin row across the older-page prepend boundary", () => {
    const currentTail = hydrateStreamState(
      [
        {
          event: {
            type: "timeline",
            provider: "claude",
            item: makePluginTimelineEntry(3, "complete").item,
          },
          timestamp: new Date(3000),
          timelineCursor: { epoch: "epoch-1", seq: 3, anchorSeq: 3 },
        },
      ],
      { source: "canonical" },
    );

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail,
      currentCursor: { epoch: "epoch-1", startSeq: 3, endSeq: 5 },
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 2 },
        entries: [makePluginTimelineEntry(1, "running")],
      },
    });

    expect(result.tail).toHaveLength(1);
    expect(result.tail[0]).toMatchObject({
      kind: "plugin",
      id: "review/review-1",
      data: { status: "complete" },
    });
  });

  it("removes a reconciled submitted prompt before coalescing a tool call at the pagination seam", () => {
    const clientMessageId = "client-boundary-prompt";
    const callId = "toolu_submitted_boundary";
    const currentTail = [
      makeSubmittedUserMessage("Inspect the file", clientMessageId),
      ...hydrateStreamState(
        [
          {
            event: {
              type: "timeline",
              provider: "claude",
              item: makeToolCallTimelineEntry(3, callId, "completed", {
                type: "read",
                filePath: "/tmp/example.ts",
              }).item,
            } as AgentStreamEventPayload,
            timestamp: new Date(3000),
            timelineCursor: { epoch: "epoch-1", seq: 3, anchorSeq: 3 },
          },
        ],
        { source: "canonical" },
      ),
    ];

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail,
      currentCursor: { epoch: "epoch-1", startSeq: 3, endSeq: 5 },
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 2 },
        entries: [
          {
            ...makeTimelineEntry(1, "Inspect the file", "user_message"),
            item: {
              type: "user_message",
              text: "Inspect the file",
              messageId: "provider-boundary-prompt",
              clientMessageId,
            },
          },
          makeToolCallTimelineEntry(2, callId, "running", {
            type: "unknown",
            input: { file_path: "/tmp/example.ts" },
            output: null,
          }),
        ],
      },
    });

    expect(result.tail.filter((item) => item.kind === "user_message")).toHaveLength(1);
    expect(getAgentToolCalls(result.tail)).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          data: expect.objectContaining({ callId, status: "completed" }),
        }),
      }),
    ]);
  });

  it("does not coalesce tool call lifecycle rows away from the prepend boundary", () => {
    const callId = "toolu_not_boundary";
    const olderTurnId = "autonomous-turn-1";
    const currentTurnId = "autonomous-turn-2";
    const currentTail = hydrateStreamState(
      [
        {
          event: makeTimelineEvent("current chunk"),
          timestamp: new Date(3000),
          timelineCursor: { epoch: "epoch-1", seq: 3, anchorSeq: 3 },
        },
        {
          event: {
            type: "timeline",
            provider: "claude",
            turnId: currentTurnId,
            item: makeToolCallTimelineEntry(4, callId, "completed", {
              type: "read",
              filePath: "/tmp/example.ts",
            }).item,
          } as AgentStreamEventPayload,
          timestamp: new Date(4000),
          timelineCursor: { epoch: "epoch-1", seq: 4, anchorSeq: 4 },
        },
      ],
      { source: "canonical" },
    );
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 3,
      endSeq: 5,
    };

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail,
      currentCursor: existingCursor,
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        epoch: "epoch-1",
        startCursor: { seq: 1 },
        endCursor: { seq: 2 },
        entries: [
          makeToolCallTimelineEntry(
            1,
            callId,
            "running",
            {
              type: "unknown",
              input: { file_path: "/tmp/example.ts" },
              output: null,
            },
            olderTurnId,
          ),
          makeTimelineEntry(2, "older chunk "),
        ],
      },
    });

    expect(
      result.tail.map((item) => ({
        kind: item.kind,
        id: item.id,
        status: item.kind === "tool_call" ? item.payload.data.status : null,
        text: item.kind === "assistant_message" ? item.text : null,
      })),
    ).toEqual([
      {
        kind: "tool_call",
        id: `agent_tool_turn:${olderTurnId}/${callId}`,
        status: "running",
        text: null,
      },
      {
        kind: "assistant_message",
        id: expect.any(String),
        status: null,
        text: "older chunk ",
      },
      {
        kind: "assistant_message",
        id: expect.any(String),
        status: null,
        text: "current chunk",
      },
      {
        kind: "tool_call",
        id: `agent_tool_turn:${currentTurnId}/${callId}`,
        status: "completed",
        text: null,
      },
    ]);
  });

  it("requests canonical catch-up when a projected entry overlaps unseen seqs", () => {
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 5,
    };

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentCursor: existingCursor,
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        entries: [
          {
            ...makeTimelineEntry(4, "merged assistant message"),
            seqEnd: 8,
          },
        ],
      },
    });

    expect(result.tail).toBe(baseTimelineInput.currentTail);
    expect(result.cursorChanged).toBe(false);
    expect(result.sideEffects).toContainEqual({
      type: "catch_up",
      cursor: {
        epoch: "epoch-1",
        endSeq: 5,
      },
    });
  });

  it("drops entries with epoch mismatch", () => {
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 5,
    };

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentCursor: existingCursor,
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-2",
        entries: [makeTimelineEntry(6, "different epoch")],
      },
    });

    expect(result.tail).toBe(baseTimelineInput.currentTail);
    expect(result.cursorChanged).toBe(false);
  });

  it("resolves init when deferred matches direction", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: true,
      initRequestDirection: "after",
      payload: {
        ...baseTimelineInput.payload,
        direction: "after",
        entries: [],
      },
    });

    expect(result.initResolution).toBe("resolve");
    expect(result.clearInitializing).toBe(true);
  });

  it("keeps init open while an after catch-up page has newer rows", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: true,
      initRequestDirection: "after",
      payload: {
        ...baseTimelineInput.payload,
        direction: "after",
        hasNewer: true,
        entries: [],
      },
    });

    expect(result.initResolution).toBe(null);
    expect(result.clearInitializing).toBe(false);
  });

  it("does not resolve init when directions differ (before vs after)", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: true,
      initRequestDirection: "after",
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        entries: [],
      },
    });

    // "before" direction doesn't match "after" initRequestDirection,
    // and "before" is not a bootstrap tail path, so init should NOT resolve
    expect(result.initResolution).toBe(null);
    expect(result.clearInitializing).toBe(false);
  });

  it("resolves an after init when an authoritative tail response arrives (overflow fallback)", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: true,
      initRequestDirection: "after",
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        reset: false,
        hasNewer: false,
        entries: [],
      },
    });

    expect(result.initResolution).toBe("resolve");
    expect(result.clearInitializing).toBe(true);
  });

  it("does not resolve init when a tail response still reports hasNewer", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: true,
      initRequestDirection: "after",
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        reset: false,
        hasNewer: true,
        entries: [],
      },
    });

    expect(result.initResolution).toBe(null);
    expect(result.clearInitializing).toBe(false);
  });

  it("does not clear initializing on a before page without an active deferred", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: false,
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        entries: [],
      },
    });

    expect(result.clearInitializing).toBe(false);
    expect(result.initResolution).toBe(null);
  });

  it("clears initializing even without deferred", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: false,
      payload: {
        ...baseTimelineInput.payload,
        direction: "after",
        entries: [],
      },
    });

    expect(result.clearInitializing).toBe(true);
    expect(result.initResolution).toBe(null);
  });

  it("replaces un-ranged cached rows on a tail response even after the init latch is cleared", () => {
    const cachedRows: StreamItem[] = Array.from({ length: 8 }, (_, index) => {
      const seq = index + 1;
      return {
        ...makeAssistantItem(`m${seq}`, `cached-${seq}`),
        timelineCursor: { epoch: "epoch-1", seq, anchorSeq: seq },
      };
    });
    const pendingPrompt = makeSubmittedUserMessage("unsent prompt", "client-unsent");

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: [...cachedRows, pendingPrompt],
      currentCursor: undefined,
      isInitializing: false,
      hasActiveInitDeferred: false,
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        reset: false,
        epoch: "epoch-1",
        window: { minSeq: 1, maxSeq: 54, nextSeq: 55 },
        startCursor: { seq: 50 },
        endCursor: { seq: 54 },
        hasOlder: true,
        hasNewer: false,
        entries: [
          makeTimelineEntry(50, "m50"),
          makeTimelineEntry(51, "m51"),
          makeTimelineEntry(52, "m52"),
          makeTimelineEntry(53, "m53"),
          makeTimelineEntry(54, "m54"),
        ],
      },
    });

    expect(getAssistantTexts(result.tail)).toEqual(["m50", "m51", "m52", "m53", "m54"]);
    expect(getUserTexts(result.tail)).toEqual(["unsent prompt"]);
    expect(result.cursor).toEqual({ epoch: "epoch-1", startSeq: 50, endSeq: 54 });
    expect(result.older).toBe("available");
    expect(result.initResolution).toBe(null);
    expect(result.clearInitializing).toBe(false);
  });

  it("always includes flush_pending_updates side effect on success", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      payload: {
        ...baseTimelineInput.payload,
        entries: [],
      },
    });

    expect(result.sideEffects.some((e) => e.type === "flush_pending_updates")).toBe(true);
  });

  it("initializes cursor when no existing cursor on first entries", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentCursor: undefined,
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        entries: [makeTimelineEntry(1, "first"), makeTimelineEntry(2, "second")],
      },
    });

    expect(result.cursorChanged).toBe(true);
    expect(result.cursor).toEqual({
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 2,
    });
  });
});

// ---------------------------------------------------------------------------
// processAgentStreamEvent
// ---------------------------------------------------------------------------

describe("processAgentStreamEvent", () => {
  it("preserves the live timeline cursor on an assistant error", () => {
    const result = processAgentStreamEvent({
      ...baseStreamInput,
      event: makeAssistantTimelineEvent("[System Error] failed"),
      epoch: "timeline-1",
      seq: 42,
      currentCursor: { epoch: "timeline-1", startSeq: 1, endSeq: 41 },
    });

    expect(result.head).toEqual([
      expect.objectContaining({
        kind: "assistant_message",
        text: "[System Error] failed",
        timelineCursor: { epoch: "timeline-1", seq: 42, anchorSeq: 42 },
      }),
    ]);
  });

  it("passes through non-timeline events without cursor changes", () => {
    const turnEvent: AgentStreamEventPayload = {
      type: "turn_completed",
      provider: "claude",
    };

    const result = processAgentStreamEvent({
      ...baseStreamInput,
      event: turnEvent,
      seq: undefined,
      epoch: undefined,
    });

    expect(result.cursorChanged).toBe(false);
    expect(result.cursor).toBe(null);
    expect(result.sideEffects).toEqual([]);
  });

  it("accepts timeline event with cursor advance", () => {
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 4,
    };

    const result = processAgentStreamEvent({
      ...baseStreamInput,
      event: makeTimelineEvent("new chunk"),
      seq: 5,
      epoch: "epoch-1",
      currentCursor: existingCursor,
    });

    expect(result.cursorChanged).toBe(true);
    expect(result.cursor).toEqual({
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 5,
    });
    expect(result.sideEffects).toEqual([]);
  });

  it("publishes task snapshots only from accepted timeline events", () => {
    const tasks = [
      { id: "inspect", text: "Inspect", status: "in_progress" as const, completed: false },
    ];
    const event: AgentStreamEventPayload = {
      type: "timeline",
      provider: "codex",
      item: {
        type: "todo",
        items: tasks,
      },
    };
    const currentCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 4,
    };

    const accepted = processAgentStreamEvent({
      ...baseStreamInput,
      event,
      seq: 5,
      epoch: "epoch-1",
      currentCursor,
    });
    const stale = processAgentStreamEvent({
      ...baseStreamInput,
      event,
      seq: 4,
      epoch: "epoch-1",
      currentCursor,
    });
    const wrongEpoch = processAgentStreamEvent({
      ...baseStreamInput,
      event,
      seq: 5,
      epoch: "epoch-2",
      currentCursor,
    });
    const gapped = processAgentStreamEvent({
      ...baseStreamInput,
      event,
      seq: 8,
      epoch: "epoch-1",
      currentCursor,
    });

    expect(accepted.taskSnapshot).toEqual(tasks);
    expect(stale.taskSnapshot).toBeUndefined();
    expect(wrongEpoch.taskSnapshot).toBeUndefined();
    expect(gapped.taskSnapshot).toBeUndefined();
  });

  it("detects gap and emits catch-up side effect", () => {
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 4,
    };

    const result = processAgentStreamEvent({
      ...baseStreamInput,
      event: makeTimelineEvent("far ahead"),
      seq: 10,
      epoch: "epoch-1",
      currentCursor: existingCursor,
    });

    expect(result.cursorChanged).toBe(false);
    expect(result.changedTail).toBe(false);
    expect(result.changedHead).toBe(false);

    const catchUp = result.sideEffects.find((e) => e.type === "catch_up");
    expect(catchUp).toBeDefined();
    expect(catchUp!.cursor).toEqual({
      epoch: "epoch-1",
      endSeq: 4,
    });
  });

  it("drops stale timeline event", () => {
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 8,
    };

    const result = processAgentStreamEvent({
      ...baseStreamInput,
      event: makeTimelineEvent("old"),
      seq: 5,
      epoch: "epoch-1",
      currentCursor: existingCursor,
    });

    expect(result.cursorChanged).toBe(false);
    expect(result.changedTail).toBe(false);
    expect(result.changedHead).toBe(false);
    expect(result.sideEffects).toEqual([]);
  });

  it("requests authoritative recovery when a live row has a different epoch", () => {
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 5,
    };

    const result = processAgentStreamEvent({
      ...baseStreamInput,
      event: makeTimelineEvent("wrong epoch"),
      seq: 6,
      epoch: "epoch-2",
      currentCursor: existingCursor,
    });

    expect(result.cursorChanged).toBe(false);
    expect(result.changedTail).toBe(false);
    expect(result.changedHead).toBe(false);
    expect(result.sideEffects).toEqual([
      { type: "catch_up", cursor: { epoch: "epoch-1", endSeq: 5 } },
    ]);
  });

  it("resets visible timeline when a new epoch starts at seq 1", () => {
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 5,
    };
    const currentTail = [makeAssistantItem("old timeline")];

    const result = processAgentStreamEvent({
      ...baseStreamInput,
      event: makeTimelineEvent("rewound start", "user_message"),
      seq: 1,
      epoch: "epoch-2",
      currentCursor: existingCursor,
      currentTail,
    });

    expect(result.cursorChanged).toBe(true);
    expect(result.cursor).toEqual({
      epoch: "epoch-2",
      startSeq: 1,
      endSeq: 1,
    });
    expect(getAssistantTexts(result.tail)).toEqual([]);
    expect(getUserTexts(result.tail)).toEqual(["rewound start"]);
    expect(result.sideEffects).toEqual([]);
  });

  it("initializes cursor when none exists", () => {
    const result = processAgentStreamEvent({
      ...baseStreamInput,
      event: makeTimelineEvent("first"),
      seq: 1,
      epoch: "epoch-1",
      currentCursor: undefined,
    });

    expect(result.cursorChanged).toBe(true);
    expect(result.cursor).toEqual({
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 1,
    });
  });

  it("catches up from the first row when a chat that was empty receives a later row", () => {
    const result = processAgentStreamEvent({
      ...baseStreamInput,
      event: makeTimelineEvent("word3"),
      seq: 6,
      epoch: "epoch-1",
      currentCursor: undefined,
    });

    expect(result).toMatchObject({
      head: [],
      changedHead: false,
      cursor: null,
      cursorChanged: false,
      sideEffects: [{ type: "catch_up", cursor: { epoch: "epoch-1", endSeq: 0 } }],
    });
  });

  it("renders a live row over painted items without creating an authoritative cursor", () => {
    const result = processAgentStreamEvent({
      ...baseStreamInput,
      event: makeTimelineEvent("live before bootstrap", "user_message"),
      seq: 51,
      epoch: "epoch-1",
      currentTail: [makeAssistantItem("painted replica")],
      currentCursor: undefined,
      hasAuthoritativeBaseline: false,
    });

    expect(getAssistantTexts(result.tail)).toEqual(["painted replica"]);
    expect(getUserTexts(result.head)).toEqual(["live before bootstrap"]);
    expect(result.head[0]).toMatchObject({
      kind: "user_message",
      timelineCursor: { epoch: "epoch-1", seq: 51, anchorSeq: 51 },
    });
    expect(result.cursorChanged).toBe(false);
    expect(result.cursor).toBeNull();
    expect(result.sideEffects).toEqual([]);
  });

  it("reconciles a pre-bootstrap echo with its submitted row", () => {
    const submitted = makeSubmittedUserMessage("submitted before bootstrap", "client-message-1");
    const result = processAgentStreamEvent({
      ...baseStreamInput,
      event: {
        type: "timeline",
        provider: "claude",
        item: {
          type: "user_message",
          text: "canonical presentation",
          clientMessageId: "client-message-1",
          messageId: "provider-message-1",
        },
      },
      seq: 51,
      epoch: "epoch-1",
      currentTail: [makeAssistantItem("painted replica"), submitted],
      currentCursor: undefined,
      hasAuthoritativeBaseline: false,
    });

    const users = [...result.tail, ...result.head].filter((item) => item.kind === "user_message");
    expect(users).toEqual([
      expect.objectContaining({
        id: "client-message-1",
        clientMessageId: "client-message-1",
        messageId: "provider-message-1",
        text: "submitted before bootstrap",
        timelineCursor: { epoch: "epoch-1", seq: 51, anchorSeq: 51 },
      }),
    ]);
  });
});

describe("processAgentStreamEvents", () => {
  it("starts a new assistant row below a user_message instead of mutating the previous visual turn", () => {
    const live = receiveSteer();
    const result = processAgentStreamEvents({
      events: [makeStreamReducerEvent(makeAssistantTimelineEvent("ted changes.", "m1"), 4)],
      currentTail: live.tail,
      currentHead: live.head,
      currentCursor: live.cursor ?? undefined,
    });

    expect(result.tail).toMatchObject([
      { kind: "assistant_message", text: "with the uncommit", messageId: "m1" },
      { kind: "user_message", text: "keep going" },
    ]);
    expect(result.head).toMatchObject([
      { kind: "assistant_message", text: "ted changes.", messageId: "m1" },
    ]);
  });

  it("coalesces contiguous assistant stream events into one head update and final cursor", () => {
    const result = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(makeTimelineEvent("Hello"), 1),
        makeStreamReducerEvent(makeTimelineEvent(" world"), 2),
      ],
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
    });

    expect(result.changedTail).toBe(false);
    expect(result.changedHead).toBe(true);
    expect(result.tail).toEqual([]);
    expect(result.head).toHaveLength(1);
    expect(result.head[0]).toMatchObject({
      kind: "assistant_message",
      text: "Hello world",
    });
    expect(result.cursor).toEqual({
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 2,
    } satisfies TimelineCursor);
    expect(result.waiting).toEqual([]);
    expect(result.missingAfter).toBeNull();
  });

  it("keeps matching assistant message ids in the live head", () => {
    const result = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(makeAssistantTimelineEvent("Hel", "assistant-one"), 1),
        makeStreamReducerEvent(makeAssistantTimelineEvent("lo", "assistant-one"), 2),
      ],
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
    });

    expect(result.changedTail).toBe(false);
    expect(result.changedHead).toBe(true);
    expect(result.tail).toEqual([]);
    expect(result.head).toHaveLength(1);
    expect(result.head[0]).toMatchObject({
      kind: "assistant_message",
      text: "Hello",
      messageId: "assistant-one",
    });
  });

  it("flushes the live assistant head before starting a different assistant message id", () => {
    const result = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(makeAssistantTimelineEvent("First", "assistant-one"), 1),
        makeStreamReducerEvent(makeAssistantTimelineEvent("Second", "assistant-two"), 2),
      ],
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
    });

    expect(result.changedTail).toBe(true);
    expect(result.changedHead).toBe(true);
    expect(getAssistantTexts(result.tail)).toEqual(["First"]);
    expect(getAssistantTexts(result.head)).toEqual(["Second"]);
  });

  it("flushes an anonymous assistant head before starting an identified assistant message", () => {
    const result = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(makeAssistantTimelineEvent("Anonymous"), 1),
        makeStreamReducerEvent(makeAssistantTimelineEvent("Identified", "assistant-two"), 2),
      ],
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
    });

    expect(result.changedTail).toBe(true);
    expect(result.changedHead).toBe(true);
    expect(getAssistantTexts(result.tail)).toEqual(["Anonymous"]);
    expect(getAssistantTexts(result.head)).toEqual(["Identified"]);
  });

  it("keeps the whole live message identity when the turn completes", () => {
    const imageMarkdown = "![Architecture](docs/architecture.png)";
    const streaming = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(makeTimelineEvent("Introductory paragraph"), 1),
        makeStreamReducerEvent(makeTimelineEvent(`\n\n${imageMarkdown}`), 2),
      ],
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
    });

    expect([streaming.changedTail, streaming.changedHead]).toEqual([false, true]);
    expect(getAssistantTexts(streaming.tail)).toEqual([]);
    expect(getAssistantTexts(streaming.head)).toEqual([
      `Introductory paragraph\n\n${imageMarkdown}`,
    ]);
    const liveImageId = streaming.head[0]?.id;

    const completed = processAgentStreamEvent({
      ...baseStreamInput,
      event: { type: "turn_completed", provider: "claude" } as AgentStreamEventPayload,
      currentTail: streaming.tail,
      currentHead: streaming.head,
      currentCursor: streaming.cursor ?? undefined,
    });
    const assistantBlocks = [...completed.tail, ...completed.head].filter(
      (item): item is Extract<StreamItem, { kind: "assistant_message" }> =>
        item.kind === "assistant_message",
    );
    expect(assistantBlocks.map((item) => [item.id, item.text])).toEqual([
      [liveImageId, `Introductory paragraph\n\n${imageMarkdown}`],
    ]);
    expect(assistantBlocks.filter((item) => item.id === liveImageId)).toHaveLength(1);
  });

  it("preserves all newlines in the accumulated live message", () => {
    const result = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(
          makeTimelineEvent(
            "Done. I added `[TimelineMerge] ...` logging around the suspicious merge",
          ),
          238,
        ),
        makeStreamReducerEvent(makeTimelineEvent("/reconcile paths.\n\nChanged:\n"), 239),
        makeStreamReducerEvent(makeTimelineEvent("- [timeline-debug.ts]"), 240),
      ],
      currentTail: [],
      currentHead: [],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 237 },
    });

    expect(result.changedTail).toBe(false);
    expect(result.changedHead).toBe(true);
    expect(result.tail).toHaveLength(0);
    expect(result.head).toHaveLength(1);
    expect(result.head[0]).toMatchObject({
      kind: "assistant_message",
      text: "Done. I added `[TimelineMerge] ...` logging around the suspicious merge/reconcile paths.\n\nChanged:\n- [timeline-debug.ts]",
    });
  });

  it("preserves an open code fence in the whole source message", () => {
    const result = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(makeTimelineEvent("Before fence\n\n```ts\nconst a = 1;"), 1),
        makeStreamReducerEvent(makeTimelineEvent("\n\nconst b = 2;"), 2),
      ],
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
    });

    expect(result.changedTail).toBe(false);
    expect(result.tail).toHaveLength(0);
    expect(result.head).toHaveLength(1);
    expect(result.head[0]).toMatchObject({
      kind: "assistant_message",
      text: "Before fence\n\n```ts\nconst a = 1;\n\nconst b = 2;",
    });
  });

  it("flushes the live assistant block before applying a tool call in the same reducer pass", () => {
    const result = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(makeTimelineEvent("Before tool"), 1),
        makeStreamReducerEvent(makeToolCallTimelineEvent("call-1"), 2),
      ],
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
    });

    expect(result.changedTail).toBe(true);
    expect(result.changedHead).toBe(true);
    expect(result.head).toEqual([]);
    expect(result.tail.map((item: StreamItem) => item.kind)).toEqual([
      "assistant_message",
      "tool_call",
    ]);
    expect(result.cursor).toEqual({
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 2,
    } satisfies TimelineCursor);
  });

  it("keeps Claude image tool-result output before following assistant blocks while text streams", () => {
    const imageMarkdown =
      "![Image](/tmp/paseo-attachments/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png)";
    const result = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(
          {
            type: "timeline",
            provider: "claude",
            item: {
              type: "assistant_message",
              text: "ABC",
              messageId: "assistant-before",
            },
          } as AgentStreamEventPayload,
          1,
        ),
        makeStreamReducerEvent(makeToolCallTimelineEvent("toolu_read_png"), 2),
        makeStreamReducerEvent(
          {
            type: "timeline",
            provider: "claude",
            item: {
              type: "tool_call",
              callId: "toolu_read_png",
              name: "Read",
              status: "completed",
              detail: {
                type: "read",
                filePath: "/tmp/image.png",
              },
              error: null,
            },
          } as AgentStreamEventPayload,
          3,
        ),
        makeStreamReducerEvent(
          {
            type: "timeline",
            provider: "claude",
            item: {
              type: "assistant_message",
              text: imageMarkdown,
            },
          } as AgentStreamEventPayload,
          4,
        ),
        makeStreamReducerEvent(
          {
            type: "timeline",
            provider: "claude",
            item: {
              type: "assistant_message",
              text: "D",
              messageId: "assistant-after",
            },
          } as AgentStreamEventPayload,
          5,
        ),
        makeStreamReducerEvent(
          {
            type: "timeline",
            provider: "claude",
            item: {
              type: "assistant_message",
              text: "\n\nE",
              messageId: "assistant-after",
            },
          } as AgentStreamEventPayload,
          6,
        ),
      ],
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
    });

    expect(getAssistantTexts([...result.tail, ...result.head])).toEqual([
      "ABC",
      imageMarkdown,
      "D\n\nE",
    ]);
  });

  it("does not derive lifecycle state from a terminal event in a batch", () => {
    const result = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(makeTimelineEvent("Done"), 1),
        {
          event: { type: "turn_completed", provider: "claude" } as AgentStreamEventPayload,
          seq: undefined,
          epoch: undefined,
          timestamp: new Date(3000),
        },
      ],
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
    });

    expect(result.head).toEqual([]);
    expect(result.tail).toHaveLength(1);
  });

  it("keeps a live Claude assistant paragraph contiguous when init tail hydration lands mid-stream", () => {
    const seq186Text = "Now let me write the updated tool-call-detail-parser.ts with all the sub";
    const seq187Text = "agent additions.";

    const liveSeq186 = processAgentStreamEvent({
      ...baseStreamInput,
      event: makeTimelineEvent(seq186Text),
      seq: 186,
      epoch: "epoch-1",
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
      hasAuthoritativeBaseline: false,
      timestamp: new Date("2026-05-02T10:00:00.186Z"),
    });

    expect(getAssistantTexts(liveSeq186.head)).toEqual([seq186Text]);
    expect(getAssistantTexts(liveSeq186.tail)).toEqual([]);

    const initTailHydration = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: liveSeq186.tail,
      currentHead: liveSeq186.head,
      currentCursor: liveSeq186.cursor ?? undefined,
      isInitializing: true,
      hasActiveInitDeferred: true,
      initRequestDirection: "tail",
      payload: {
        agentId: "agent-1",
        direction: "tail",
        projection: "projected",
        reset: false,
        epoch: "epoch-1",
        window: { minSeq: 186, maxSeq: 186, nextSeq: 187 },
        startCursor: { seq: 186 },
        endCursor: { seq: 186 },
        entries: [makeTimelineEntry(186, seq186Text)],
        error: null,
        hasNewer: false,
        hasOlder: false,
      },
    });

    expect(getAssistantTexts([...initTailHydration.tail, ...initTailHydration.head])).toEqual([
      seq186Text,
    ]);

    const liveSeq187 = processAgentStreamEvent({
      ...baseStreamInput,
      event: makeTimelineEvent(seq187Text),
      seq: 187,
      epoch: "epoch-1",
      currentTail: initTailHydration.tail,
      currentHead: initTailHydration.head,
      currentCursor: initTailHydration.cursor ?? undefined,
      timestamp: new Date("2026-05-02T10:00:00.187Z"),
    });

    const finalAssistantItems = [...liveSeq187.tail, ...liveSeq187.head].filter(
      (item): item is Extract<StreamItem, { kind: "assistant_message" }> =>
        item.kind === "assistant_message",
    );

    expect(finalAssistantItems).toHaveLength(1);
    expect(finalAssistantItems[0]?.text).toBe(`${seq186Text}${seq187Text}`);
  });

  it("does not split an assistant sentence between hydrated tail and live head", () => {
    const hydrated = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: true,
      initRequestDirection: "tail",
      payload: {
        agentId: "agent-1",
        direction: "tail",
        projection: "projected",
        reset: false,
        epoch: "epoch-1",
        window: { minSeq: 10, maxSeq: 10, nextSeq: 11 },
        startCursor: { seq: 10 },
        endCursor: { seq: 10 },
        entries: [makeTimelineEntry(10, "Call-site API — exactly one primitive. Not")],
        error: null,
        hasNewer: false,
        hasOlder: false,
      },
    });

    const liveContinuation = processAgentStreamEvent({
      ...baseStreamInput,
      event: makeTimelineEvent(" gateValue, not filterEnum."),
      seq: 11,
      epoch: "epoch-1",
      currentTail: hydrated.tail,
      currentHead: hydrated.head,
      currentCursor: hydrated.cursor ?? undefined,
      timestamp: new Date("2026-05-02T10:00:00.011Z"),
    });

    const finalAssistantItems = [...liveContinuation.tail, ...liveContinuation.head].filter(
      (item): item is Extract<StreamItem, { kind: "assistant_message" }> =>
        item.kind === "assistant_message",
    );

    expect(finalAssistantItems).toHaveLength(1);
    expect(finalAssistantItems[0]?.text).toBe(
      "Call-site API — exactly one primitive. Not gateValue, not filterEnum.",
    );
  });
});

describe("createAgentStreamReducerQueue", () => {
  function createManualScheduler() {
    let nextId = 1;
    const callbacks = new Map<number, () => void>();
    return {
      schedule(callback: () => void) {
        const id = nextId;
        nextId += 1;
        callbacks.set(id, callback);
        return id;
      },
      cancel(id: number) {
        callbacks.delete(id);
      },
      flushOne() {
        const entry = callbacks.entries().next().value;
        if (!entry) {
          throw new Error("Expected a scheduled callback");
        }
        const [id, callback] = entry;
        callbacks.delete(id);
        callback();
      },
      get size() {
        return callbacks.size;
      },
    };
  }

  it("coalesces multiple events for one agent into one scheduled commit", () => {
    const scheduler = createManualScheduler();
    const commits: Array<{ agentId: string; headText: string; cursorEndSeq: number | null }> = [];
    let currentTail: StreamItem[] = [];
    let currentHead: StreamItem[] = [];

    const queue = createAgentStreamReducerQueue({
      getSnapshot: () => ({
        currentTail,
        currentHead,
        currentCursor: undefined,
      }),
      commit: (agentId, result) => {
        currentTail = result.tail;
        currentHead = result.head;
        commits.push({
          agentId,
          headText: result.head[0]?.kind === "assistant_message" ? result.head[0].text : "",
          cursorEndSeq: result.cursor?.endSeq ?? null,
        });
      },
      recoverGap: () => {},
      scheduleFlush: scheduler.schedule,
      cancelFlush: scheduler.cancel,
    });

    queue.enqueue("agent-1", makeStreamReducerEvent(makeTimelineEvent("Hello"), 1));
    queue.enqueue("agent-1", makeStreamReducerEvent(makeTimelineEvent(" world"), 2));

    expect(scheduler.size).toBe(1);
    expect(commits).toEqual([]);

    scheduler.flushOne();

    expect(commits).toEqual([
      {
        agentId: "agent-1",
        headText: "Hello world",
        cursorEndSeq: 2,
      },
    ]);
    expect(scheduler.size).toBe(0);
  });

  it("flushes queued events synchronously for one agent before canonical history is applied", () => {
    const scheduler = createManualScheduler();
    const commits: string[] = [];
    const queue = createAgentStreamReducerQueue({
      getSnapshot: () => ({
        currentTail: [],
        currentHead: [],
        currentCursor: undefined,
      }),
      commit: (agentId, result) => {
        commits.push(
          `${agentId}:${result.head[0]?.kind === "assistant_message" ? result.head[0].text : ""}`,
        );
      },
      recoverGap: () => {},
      scheduleFlush: scheduler.schedule,
      cancelFlush: scheduler.cancel,
    });

    queue.enqueue("agent-1", makeStreamReducerEvent(makeTimelineEvent("queued"), 1));
    queue.flushAgent("agent-1");

    expect(commits).toEqual(["agent-1:queued"]);
    expect(scheduler.size).toBe(0);
  });

  it("keeps a live paragraph in one assistant item when canonical fetch interleaves with queued stream chunks", () => {
    const scheduler = createManualScheduler();
    let currentTail: StreamItem[] = [];
    let currentHead: StreamItem[] = [];
    let currentCursor: TimelineCursor | undefined = { epoch: "epoch-1", startSeq: 1, endSeq: 1 };

    const queue = createAgentStreamReducerQueue({
      getSnapshot: () => ({
        currentTail,
        currentHead,
        currentCursor,
      }),
      commit: (_agentId, result) => {
        currentTail = result.tail;
        currentHead = result.head;
        currentCursor = result.cursor ?? undefined;
      },
      recoverGap: () => {},
      scheduleFlush: scheduler.schedule,
      cancelFlush: scheduler.cancel,
    });

    queue.enqueue("agent-1", makeStreamReducerEvent(makeTimelineEvent("This is a par"), 2));
    queue.flushAgent("agent-1");

    const timelineResult = processTimelineResponse({
      ...baseTimelineInput,
      currentTail,
      currentHead,
      currentCursor,
      payload: {
        ...baseTimelineInput.payload,
        projection: "canonical",
        epoch: "epoch-1",
        entries: [makeTimelineEntry(3, "agraph")],
      },
    });
    currentTail = timelineResult.tail;
    currentHead = timelineResult.head;
    currentCursor = timelineResult.cursor ?? undefined;

    queue.enqueue("agent-1", makeStreamReducerEvent(makeTimelineEvent(" continues."), 4));
    queue.flushAgent("agent-1");

    expect(getAssistantTexts(currentTail)).toEqual([]);
    expect(getAssistantTexts(currentHead)).toEqual(["This is a paragraph continues."]);
    expect(currentCursor).toEqual({
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 4,
    });
  });

  it("flushes queued events synchronously before disposal", () => {
    const scheduler = createManualScheduler();
    const commits: string[] = [];
    const queue = createAgentStreamReducerQueue({
      getSnapshot: () => ({
        currentTail: [],
        currentHead: [],
        currentCursor: undefined,
      }),
      commit: (agentId, result) => {
        commits.push(
          `${agentId}:${result.head[0]?.kind === "assistant_message" ? result.head[0].text : ""}`,
        );
      },
      recoverGap: () => {},
      scheduleFlush: scheduler.schedule,
      cancelFlush: scheduler.cancel,
    });

    queue.enqueue("agent-1", makeStreamReducerEvent(makeTimelineEvent("queued"), 1));
    queue.dispose({ flush: true });

    expect(commits).toEqual(["agent-1:queued"]);
    expect(scheduler.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Conversation rewind: A, B, rewind B, C
// ---------------------------------------------------------------------------

describe("conversation rewind", () => {
  const rewindB = { seq: 5, retireFromSeq: 3 };

  function loadAB(): { tail: StreamItem[]; head: StreamItem[]; cursor: TimelineCursor } {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: true,
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        window: { minSeq: 1, maxSeq: 4, nextSeq: 5 },
        startCursor: { seq: 1 },
        endCursor: { seq: 4 },
        entries: [
          makeTimelineEntry(1, "A", "user_message"),
          makeTimelineEntry(2, "reply A"),
          makeTimelineEntry(3, "B", "user_message"),
          makeTimelineEntry(4, "reply B"),
        ],
      },
    });
    if (!result.cursor) throw new Error("expected a loaded range");
    return { tail: result.tail, head: result.head, cursor: result.cursor };
  }

  function live(
    state: { tail: StreamItem[]; head: StreamItem[]; cursor: TimelineCursor },
    events: AgentStreamReducerEvent[],
  ) {
    const result = processAgentStreamEvents({
      events,
      currentTail: state.tail,
      currentHead: state.head,
      currentCursor: state.cursor,
    });
    return {
      tail: result.tail,
      head: result.head,
      cursor: result.cursor ?? state.cursor,
      missingAfter: result.missingAfter,
    };
  }

  function rewindEvent(retirement: { seq: number; retireFromSeq: number }) {
    return {
      event: { type: "rewind" as const, retireFromSeq: retirement.retireFromSeq },
      seq: retirement.seq,
      epoch: "epoch-1",
      timestamp: new Date(1000 + retirement.seq),
    };
  }

  const promptC = [
    makeStreamReducerEvent(makeTimelineEvent("C", "user_message"), 6),
    makeStreamReducerEvent(makeTimelineEvent("reply C"), 7),
  ];

  function conversation(state: { tail: StreamItem[]; head: StreamItem[] }) {
    return [...state.tail, ...state.head].map((item) =>
      item.kind === "user_message" || item.kind === "assistant_message" ? item.text : item.kind,
    );
  }

  it("retires B in place, keeps A mounted, and shows C once", () => {
    const loaded = loadAB();
    const [promptA, replyA] = loaded.tail;

    const rewound = live(loaded, [rewindEvent(rewindB), ...promptC]);

    expect(conversation(rewound)).toEqual(["A", "reply A", "C", "reply C"]);
    expect(rewound.tail[0]).toBe(promptA);
    expect(rewound.tail[1]).toBe(replyA);
    expect(rewound.cursor).toMatchObject({ epoch: "epoch-1", startSeq: 1, endSeq: 7 });
    expect(rewound.missingAfter).toBeNull();
  });

  it("ignores a duplicate rewind so C is not retired", () => {
    const rewound = live(loadAB(), [rewindEvent(rewindB), ...promptC]);

    const replayed = live(rewound, [rewindEvent(rewindB)]);

    expect(conversation(replayed)).toEqual(["A", "reply A", "C", "reply C"]);
    expect(replayed.cursor.endSeq).toBe(7);
  });

  it("does not let an old page resurrect B after the rewind applied", () => {
    const rewound = live(loadAB(), [rewindEvent(rewindB), ...promptC]);

    const stale = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: rewound.tail,
      currentHead: rewound.head,
      currentCursor: rewound.cursor,
      payload: {
        ...baseTimelineInput.payload,
        direction: "after",
        window: { minSeq: 1, maxSeq: 4, nextSeq: 5 },
        startCursor: { seq: 3 },
        endCursor: { seq: 4 },
        entries: [makeTimelineEntry(3, "B", "user_message"), makeTimelineEntry(4, "reply B")],
      },
    });

    expect(conversation(stale)).toEqual(["A", "reply A", "C", "reply C"]);
    expect(stale.cursorChanged).toBe(false);
  });

  it("drops a late live delivery for the retired range", () => {
    const rewound = live(loadAB(), [rewindEvent(rewindB)]);

    const late = live(rewound, [makeStreamReducerEvent(makeTimelineEvent("late B"), 4)]);

    expect(conversation(late)).toEqual(["A", "reply A"]);
  });

  it("catches up through a page that only carries the retirement", () => {
    const loaded = loadAB();

    const caughtUp = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: loaded.tail,
      currentHead: loaded.head,
      currentCursor: loaded.cursor,
      payload: {
        ...baseTimelineInput.payload,
        direction: "after",
        window: { minSeq: 1, maxSeq: 5, nextSeq: 6 },
        startCursor: { seq: 5 },
        endCursor: { seq: 5 },
        entries: [],
        retirements: [rewindB],
      },
    });
    if (!caughtUp.cursor) throw new Error("expected a loaded range");

    expect(conversation(caughtUp)).toEqual(["A", "reply A"]);
    expect(caughtUp.cursor.endSeq).toBe(5);
    expect(caughtUp.sideEffects).not.toContainEqual(expect.objectContaining({ type: "catch_up" }));

    const continued = live({ ...caughtUp, cursor: caughtUp.cursor }, promptC);
    expect(conversation(continued)).toEqual(["A", "reply A", "C", "reply C"]);
  });

  it("converges after reconnect from a resume page that crosses the rewind", () => {
    const loaded = loadAB();

    const resumed = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: loaded.tail,
      currentHead: loaded.head,
      currentCursor: loaded.cursor,
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        window: { minSeq: 1, maxSeq: 7, nextSeq: 8 },
        startCursor: { seq: 1 },
        endCursor: { seq: 7 },
        entries: [
          makeTimelineEntry(1, "A", "user_message"),
          makeTimelineEntry(2, "reply A"),
          makeTimelineEntry(6, "C", "user_message"),
          makeTimelineEntry(7, "reply C"),
        ],
        retirements: [rewindB],
      },
    });

    expect(conversation(resumed)).toEqual(["A", "reply A", "C", "reply C"]);
    expect(resumed.tail[0]).toBe(loaded.tail[0]);
    expect(resumed.cursor).toMatchObject({ endSeq: 7 });
  });

  it("recovers a rewind that skips past the loaded end", () => {
    const loaded = loadAB();

    const gapped = live(loaded, [rewindEvent({ seq: 9, retireFromSeq: 3 })]);

    expect(conversation(gapped)).toEqual(["A", "reply A", "B", "reply B"]);
    expect(gapped.missingAfter).toEqual({ epoch: "epoch-1", endSeq: 4 });
  });

  it("keeps an A row whose late update carries a seq inside B's range", () => {
    const loaded = loadAB();
    const [promptA, replyA, ...rest] = loaded.tail;
    const lateTool = hydrateStreamState(
      [
        {
          event: makeToolCallTimelineEvent("call-a"),
          timestamp: new Date(1002),
          timelineCursor: { epoch: "epoch-1", seq: 4, anchorSeq: 2 },
        },
      ],
      { source: "canonical" },
    );
    const state = { ...loaded, tail: [promptA, replyA, ...lateTool, ...rest] };

    const rewound = live(state, [rewindEvent(rewindB)]);

    expect(conversation(rewound)).toEqual(["A", "reply A", "tool_call"]);
  });

  it("keeps a tool that started before B when B's prompt is not loaded and the tool updated after B", () => {
    const toolA = {
      ...makeToolCallTimelineEntry(2, "call-a", "completed", {
        type: "read",
        filePath: "/tmp/a.ts",
      }),
      seqEnd: 6,
      sourceSeqRanges: [
        { startSeq: 2, endSeq: 2 },
        { startSeq: 6, endSeq: 6 },
      ],
    };
    const loaded = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: true,
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        window: { minSeq: 1, maxSeq: 6, nextSeq: 7 },
        startCursor: { seq: 1 },
        endCursor: { seq: 6 },
        entries: [makeTimelineEntry(1, "A", "user_message"), toolA],
      },
    });
    if (!loaded.cursor) throw new Error("expected a loaded range");

    const rewound = live({ tail: loaded.tail, head: loaded.head, cursor: loaded.cursor }, [
      rewindEvent({ seq: 7, retireFromSeq: 3 }),
    ]);

    expect(conversation(rewound)).toEqual(["A", "tool_call"]);
  });

  it("shows C, which arrived live first, after the page with the retirement C followed", () => {
    const beforeHistory = processAgentStreamEvents({
      events: [rewindEvent(rewindB), ...promptC],
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
      history: "catching-up",
    });
    expect(conversation(beforeHistory)).toEqual([]);

    const initialized = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: true,
      payload: {
        ...baseTimelineInput.payload,
        direction: "tail",
        window: { minSeq: 1, maxSeq: 5, nextSeq: 6 },
        startCursor: { seq: 1 },
        endCursor: { seq: 5 },
        entries: [makeTimelineEntry(1, "A", "user_message"), makeTimelineEntry(2, "reply A")],
        retirements: [rewindB],
      },
    });
    const continued = processAgentStreamEvents({
      events: beforeHistory.waiting,
      currentTail: initialized.tail,
      currentHead: initialized.head,
      currentCursor: initialized.cursor ?? undefined,
      history: "current",
    });

    expect(conversation(continued)).toEqual(["A", "reply A", "C", "reply C"]);
  });
});

describe("turn metrics", () => {
  const metrics = [
    { label: "Model", value: "opus" },
    { label: "Cache", value: "82%", tone: "ok" as const },
  ];

  function liveTurn(events: AgentStreamEventPayload[]) {
    let seq = 0;
    return processAgentStreamEvents({
      events: events.map((event) =>
        event.type === "timeline"
          ? makeStreamReducerEvent(event, ++seq)
          : { event, seq: undefined, epoch: undefined, timestamp: new Date(1000 + seq) },
      ),
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
    });
  }

  function inTurn(event: AgentStreamEventPayload, turnId: string): AgentStreamEventPayload {
    return { ...event, turnId } as AgentStreamEventPayload;
  }

  function turnCompleted(turnId?: string, turnMetrics = metrics): AgentStreamEventPayload {
    return {
      type: "turn_completed",
      provider: "claude",
      ...(turnId ? { turnId } : {}),
      metrics: turnMetrics,
    };
  }

  function metricsByKind(items: StreamItem[]) {
    return items.map((item) => ({
      kind: item.kind,
      turnMetrics: "turnMetrics" in item ? item.turnMetrics : undefined,
    }));
  }

  it("puts a live turn's metrics on its last assistant message", () => {
    const result = liveTurn([
      inTurn(makeTimelineEvent("question", "user_message"), "turn-1"),
      inTurn(makeAssistantTimelineEvent("Looking."), "turn-1"),
      inTurn(makeToolCallTimelineEvent("read-1"), "turn-1"),
      inTurn(makeAssistantTimelineEvent("Done."), "turn-1"),
      turnCompleted("turn-1"),
    ]);

    expect(metricsByKind([...result.tail, ...result.head])).toEqual([
      { kind: "user_message", turnMetrics: undefined },
      { kind: "assistant_message", turnMetrics: undefined },
      { kind: "tool_call", turnMetrics: undefined },
      { kind: "assistant_message", turnMetrics: metrics },
    ]);
  });

  it("puts a live tool-only turn's metrics on its last tool call", () => {
    const result = liveTurn([
      inTurn(makeTimelineEvent("question", "user_message"), "turn-1"),
      inTurn(makeToolCallTimelineEvent("read-1"), "turn-1"),
      inTurn(makeToolCallTimelineEvent("read-2"), "turn-1"),
      turnCompleted("turn-1"),
    ]);

    expect(metricsByKind(result.tail)).toEqual([
      { kind: "user_message", turnMetrics: undefined },
      { kind: "tool_call", turnMetrics: undefined },
      { kind: "tool_call", turnMetrics: metrics },
    ]);
  });

  it("does not put a turn's metrics on an earlier turn's reply", () => {
    const result = liveTurn([
      inTurn(makeTimelineEvent("first", "user_message"), "turn-1"),
      inTurn(makeAssistantTimelineEvent("First reply."), "turn-1"),
      turnCompleted("turn-1", [{ label: "Model", value: "first" }]),
      inTurn(makeTimelineEvent("second", "user_message"), "turn-2"),
      inTurn(makeToolCallTimelineEvent("read-1"), "turn-2"),
      inTurn(makeTimelineEvent("thinking", "reasoning"), "turn-2"),
      turnCompleted("turn-2"),
    ]);

    expect(metricsByKind(result.tail)).toEqual([
      { kind: "user_message", turnMetrics: undefined },
      { kind: "assistant_message", turnMetrics: [{ label: "Model", value: "first" }] },
      { kind: "user_message", turnMetrics: undefined },
      { kind: "tool_call", turnMetrics: undefined },
      { kind: "thought", turnMetrics: metrics },
    ]);
  });

  it("leaves the timeline untouched when a turn completes without metrics", () => {
    const before = liveTurn([
      inTurn(makeTimelineEvent("question", "user_message"), "turn-1"),
      inTurn(makeAssistantTimelineEvent("Done."), "turn-1"),
      turnCompleted("turn-1", []),
    ]);
    const after = processAgentStreamEvent({
      ...baseStreamInput,
      event: { type: "turn_completed", provider: "claude", turnId: "turn-1" },
      currentTail: before.tail,
      currentHead: before.head,
    });

    expect(after.tail).toBe(before.tail);
    expect(metricsByKind(after.tail)).toEqual([
      { kind: "user_message", turnMetrics: undefined },
      { kind: "assistant_message", turnMetrics: undefined },
    ]);
  });

  it("keeps an untagged card from forwarding metrics to a different runtime turn", () => {
    const events = [
      inTurn(makeTimelineEvent("first", "reasoning"), "one"),
      {
        type: "timeline",
        provider: "claude",
        item: makePluginTimelineEntry(2, "complete").item,
      } as const,
      inTurn(makeAssistantTimelineEvent("next"), "two"),
      turnCompleted("one"),
    ];
    const live = liveTurn(events);
    expect(live.tail.map((item) => item.turnMetrics)).toEqual([undefined, metrics, undefined]);
  });

  it("retains metrics when the closing plugin card updates", () => {
    const card = (status: string): AgentStreamEventPayload => ({
      type: "timeline",
      provider: "claude",
      item: makePluginTimelineEntry(1, status).item,
    });
    const result = liveTurn([card("running"), turnCompleted(), card("complete")]);
    expect(result.tail).toMatchObject([
      { kind: "plugin", data: { status: "complete" }, turnMetrics: metrics },
    ]);
  });

  it("does not copy metrics to a card reused in a new runtime turn", () => {
    const card = (turnId: string): AgentStreamEventPayload => ({
      type: "timeline",
      turnId,
      provider: "claude",
      item: makePluginTimelineEntry(1, "complete").item,
    });
    const result = liveTurn([card("one"), turnCompleted("one"), card("two")]);
    expect(result.tail[0]?.turnMetrics).toBeUndefined();
  });

  function todoRow(seq: number, text: string, turnId?: string): TimelineResponseEntry {
    return {
      ...makeTimelineEntry(seq, ""),
      turnId,
      item: { type: "todo", items: [{ id: "0", text, completed: false }] },
    };
  }

  it("keeps late todo metrics off a different turn's reply", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        startCursor: { seq: 1 },
        endCursor: { seq: 5 },
        entries: [
          todoRow(1, "check", "A"),
          { ...makeTimelineEntry(2, "first", "reasoning"), turnId: "A" },
          { ...makeTimelineEntry(3, "next", "user_message"), turnId: "B" },
          { ...makeTimelineEntry(4, "reply"), turnId: "B" },
          { ...todoRow(5, "check", "A"), turnMetrics: metrics },
        ],
      },
    });
    expect(result.tail.filter((item) => item.turnMetrics)).toMatchObject([
      { kind: "thought", text: "first", turnMetrics: metrics },
    ]);
  });

  it.each([
    {
      name: "same",
      rows: [
        makeTimelineEntry(1, "A", "user_message"),
        todoRow(2, "check"),
        makeTimelineEntry(3, "final", "reasoning"),
        todoRow(4, "check"),
      ],
    },
    {
      name: "untagged",
      rows: [
        makeTimelineEntry(1, "A", "user_message"),
        todoRow(2, "check"),
        makeTimelineEntry(3, "first", "reasoning"),
        makeTimelineEntry(4, "B", "user_message"),
        makeTimelineEntry(5, "final", "reasoning"),
        todoRow(6, "deploy"),
      ],
    },
    {
      name: "tagged",
      rows: [
        { ...makeTimelineEntry(1, "A", "user_message"), turnId: "first" },
        todoRow(2, "check", "first"),
        { ...makeTimelineEntry(3, "first", "reasoning"), turnId: "first" },
        { ...makeTimelineEntry(4, "B", "user_message"), turnId: "second" },
        { ...makeTimelineEntry(5, "final", "reasoning"), turnId: "second" },
        todoRow(6, "deploy", "second"),
      ],
    },
  ])("restores metrics when a todo updates an earlier row ($name)", ({ rows }) => {
    const second = rows.at(-1)?.turnId;
    const events = rows.map(
      ({ item, turnId, provider }): AgentStreamEventPayload => ({
        type: "timeline",
        provider,
        item,
        turnId,
      }),
    );
    const live = liveTurn([...events, turnCompleted(second)]);
    rows[rows.length - 1].turnMetrics = metrics;
    const result = processTimelineResponse({
      ...baseTimelineInput,
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        startCursor: { seq: 1 },
        endCursor: { seq: rows.length },
        entries: rows,
      },
    });
    expect(metricsByKind(result.tail)).toEqual(metricsByKind(live.tail));
    expect(result.tail.filter((item) => item.turnMetrics)).toMatchObject([
      { kind: "thought", text: "final", turnMetrics: metrics },
    ]);
  });

  it("hydrates turn metrics from a replaced history page", () => {
    const result = processTimelineResponse({
      ...baseTimelineInput,
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        startCursor: { seq: 1 },
        endCursor: { seq: 4 },
        entries: [
          makeTimelineEntry(1, "question", "user_message"),
          { ...makeTimelineEntry(2, "Reply."), turnMetrics: metrics },
          makeTimelineEntry(3, "next question", "user_message"),
          {
            ...makeToolCallTimelineEntry(4, "read-1", "completed", {
              type: "read",
              filePath: "/tmp/a.ts",
            }),
            turnMetrics: [{ label: "Model", value: "sonnet" }],
          },
        ],
      },
    });

    expect(metricsByKind(result.tail)).toEqual([
      { kind: "user_message", turnMetrics: undefined },
      { kind: "assistant_message", turnMetrics: metrics },
      { kind: "user_message", turnMetrics: undefined },
      { kind: "tool_call", turnMetrics: [{ label: "Model", value: "sonnet" }] },
    ]);
  });

  it("hydrates turn metrics from an older history page", () => {
    const currentTail: StreamItem[] = [
      { kind: "user_message", id: "current-3", text: "current-3", timestamp: new Date(3000) },
    ];
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail,
      currentCursor: { epoch: "epoch-1", startSeq: 3, endSeq: 3 },
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        startCursor: { seq: 1 },
        endCursor: { seq: 2 },
        entries: [
          makeTimelineEntry(1, "older question", "user_message"),
          { ...makeTimelineEntry(2, "Older reply."), turnMetrics: metrics },
        ],
      },
    });

    expect(metricsByKind(result.tail)).toEqual([
      { kind: "user_message", turnMetrics: undefined },
      { kind: "assistant_message", turnMetrics: metrics },
      { kind: "user_message", turnMetrics: undefined },
    ]);
  });

  it("hydrates turn metrics on a projected reply that replaces the live one", () => {
    const live = processAgentStreamEvents({
      events: [makeStreamReducerEvent(makeAssistantTimelineEvent("Partial"), 2)],
      currentTail: [],
      currentHead: [],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
    });

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: live.tail,
      currentHead: live.head,
      currentCursor: live.cursor ?? undefined,
      payload: {
        ...baseTimelineInput.payload,
        startCursor: { seq: 3 },
        endCursor: { seq: 3 },
        entries: [
          {
            ...makeTimelineEntry(2, "Partial reply.", "assistant_message", 3),
            sourceSeqRanges: [{ startSeq: 2, endSeq: 3 }],
            turnMetrics: metrics,
          },
        ],
      },
    });

    expect(metricsByKind([...result.tail, ...result.head])).toEqual([
      { kind: "assistant_message", turnMetrics: metrics },
    ]);
  });

  it("keeps live turn metrics when canonical history replaces the timeline", () => {
    const live = liveTurn([
      makeTimelineEvent("question", "user_message"),
      makeAssistantTimelineEvent("Done."),
      turnCompleted(),
    ]);

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: live.tail,
      currentHead: live.head,
      currentCursor: live.cursor ?? undefined,
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        startCursor: { seq: 1 },
        endCursor: { seq: 2 },
        entries: [
          makeTimelineEntry(1, "question", "user_message"),
          { ...makeTimelineEntry(2, "Done."), turnMetrics: metrics },
        ],
      },
    });

    expect(metricsByKind(result.tail)).toEqual([
      { kind: "user_message", turnMetrics: undefined },
      { kind: "assistant_message", turnMetrics: metrics },
    ]);
  });

  it("keeps row identity when a page repeats metrics the row already has", () => {
    const first = processTimelineResponse({
      ...baseTimelineInput,
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        startCursor: { seq: 1 },
        endCursor: { seq: 1 },
        entries: [{ ...makeTimelineEntry(1, "Reply."), turnMetrics: metrics }],
      },
    });
    const repeated = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: first.tail,
      currentCursor: first.cursor ?? undefined,
      payload: {
        ...baseTimelineInput.payload,
        startCursor: { seq: 1 },
        endCursor: { seq: 1 },
        entries: [{ ...makeTimelineEntry(1, "Reply."), turnMetrics: [...metrics] }],
      },
    });

    expect(repeated.tail).toBe(first.tail);
  });

  it("stamps turn metrics carried on a live timeline event appended by reload", () => {
    const result = processAgentStreamEvents({
      events: [
        makeStreamReducerEvent(makeTimelineEvent("question", "user_message"), 1),
        makeStreamReducerEvent(
          {
            type: "timeline",
            provider: "claude",
            item: { type: "assistant_message", text: "Appended reply." },
            turnMetrics: metrics,
          },
          2,
        ),
      ],
      currentTail: [],
      currentHead: [],
      currentCursor: { epoch: "epoch-1", startSeq: 0, endSeq: 0 },
    });

    expect(metricsByKind([...result.tail, ...result.head])).toEqual([
      { kind: "user_message", turnMetrics: undefined },
      { kind: "assistant_message", turnMetrics: metrics },
    ]);
  });

  it("stamps steered turnMetrics on the same row in live view and SQLite reload when steer ends with a tool call", () => {
    const live = liveTurn([
      inTurn(makeTimelineEvent("First prompt", "user_message"), "turn-1"),
      inTurn(makeAssistantTimelineEvent("First reply."), "turn-1"),
      inTurn(makeTimelineEvent("Steered prompt", "user_message"), "turn-1"),
      inTurn(makeToolCallTimelineEvent("tool-after-steer"), "turn-1"),
      turnCompleted("turn-1"),
    ]);

    // Server SQLite projection uses runtime continuesTimelineTurn, so turnMetrics
    // for turn-1 is stamped on the runtime turn's last assistant_message (seq 2).
    const reloaded = processTimelineResponse({
      ...baseTimelineInput,
      payload: {
        ...baseTimelineInput.payload,
        reset: true,
        startCursor: { seq: 1 },
        endCursor: { seq: 4 },
        entries: [
          { ...makeTimelineEntry(1, "First prompt", "user_message"), turnId: "turn-1" },
          {
            ...makeTimelineEntry(2, "First reply.", "assistant_message"),
            turnId: "turn-1",
            turnMetrics: metrics,
          },
          { ...makeTimelineEntry(3, "Steered prompt", "user_message"), turnId: "turn-1" },
          {
            ...makeToolCallTimelineEntry(4, "tool-after-steer", "completed", {
              type: "read",
              filePath: "/tmp/a.ts",
            }),
            turnId: "turn-1",
          },
        ],
      },
    });

    expect(metricsByKind([...live.tail, ...live.head])).toEqual(metricsByKind(reloaded.tail));
    expect(metricsByKind(reloaded.tail)).toEqual([
      { kind: "user_message", turnMetrics: undefined },
      { kind: "assistant_message", turnMetrics: metrics },
      { kind: "user_message", turnMetrics: undefined },
      { kind: "tool_call", turnMetrics: undefined },
    ]);
  });
});

describe("history that loads in parts", () => {
  interface Loaded {
    tail: StreamItem[];
    head: StreamItem[];
    cursor: TimelineCursor | undefined;
  }

  const nothingLoaded: Loaded = { tail: [], head: [], cursor: undefined };

  function prompt(seq: number, turnId?: string): TimelineResponseEntry {
    return {
      ...makeTimelineEntry(seq, `prompt ${seq}`, "user_message"),
      ...(turnId ? { turnId } : {}),
    };
  }

  function toolCall(seq: number, turnId?: string): TimelineResponseEntry {
    const detail: ToolCallDetail = { type: "unknown", input: {}, output: null };
    return makeToolCallTimelineEntry(seq, `call-${seq}`, "completed", detail, turnId);
  }

  function receivePage(
    loaded: Loaded,
    page: "tail" | "before" | "after" | "window",
    entries: TimelineResponseEntry[],
  ): Loaded {
    const startSeq = entries[0]?.seqStart ?? 0;
    const endSeq = entries.at(-1)?.seqEnd ?? 0;
    const maxSeq = Math.max(endSeq, loaded.cursor?.endSeq ?? 0);
    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: loaded.tail,
      currentHead: loaded.head,
      currentCursor: loaded.cursor,
      isInitializing: page === "tail",
      hasActiveInitDeferred: page === "tail",
      payload: {
        ...baseTimelineInput.payload,
        // A prompt jump reads a window around the prompt and merges it into loaded history.
        direction: page === "window" ? "before" : page,
        ...(page === "window" ? { mergeWindow: true } : {}),
        window: { minSeq: 1, maxSeq, nextSeq: maxSeq + 1 },
        startCursor: { seq: startSeq },
        endCursor: { seq: endSeq },
        entries,
      },
    });
    return { tail: result.tail, head: result.head, cursor: result.cursor ?? undefined };
  }

  function receiveLive(loaded: Loaded, entry: TimelineResponseEntry): Loaded {
    const result = processAgentStreamEvent({
      ...baseStreamInput,
      event: {
        type: "timeline",
        provider: "claude",
        item: entry.item,
        ...(entry.turnId ? { turnId: entry.turnId } : {}),
      },
      seq: entry.seqStart,
      epoch: "epoch-1",
      currentTail: loaded.tail,
      currentHead: loaded.head,
      currentCursor: loaded.cursor,
      timestamp: new Date(entry.timestamp),
    });
    return { tail: result.tail, head: result.head, cursor: result.cursor ?? loaded.cursor };
  }

  function compactionRows(loaded: Loaded) {
    return [...loaded.tail, ...loaded.head].flatMap((item) =>
      item.kind === "compaction"
        ? [
            {
              status: item.status,
              anchorSeq: item.timelineCursor?.anchorSeq,
              seq: item.timelineCursor?.seq,
            },
          ]
        : [],
    );
  }

  const splitHistory = [
    prompt(4, "a"),
    compactionEntry(5, "loading", "a"),
    toolCall(6, "a"),
    toolCall(7, "a"),
    compactionEntry(8, "completed", "a"),
  ];

  it.each([6, 7, 8])("pairs a compaction split by a page starting at seq %i", (firstSeq) => {
    const newest = splitHistory.filter((entry) => entry.seqStart >= firstSeq);
    const older = splitHistory.filter((entry) => entry.seqStart < firstSeq);

    const loaded = receivePage(receivePage(nothingLoaded, "tail", newest), "before", older);

    expect(compactionRows(loaded)).toEqual([{ status: "completed", anchorSeq: 5, seq: 8 }]);
  });

  it.each(["after", "before"] as const)(
    "clears a loading compaction when the cancellation loads on a %s page",
    (page) => {
      const loaded =
        page === "after"
          ? receivePage(
              receivePage(nothingLoaded, "tail", [compactionEntry(1, "loading", "a")]),
              "after",
              [compactionEntry(2, "cancelled", "a")],
            )
          : receivePage(
              receivePage(nothingLoaded, "tail", [compactionEntry(2, "cancelled", "a")]),
              "before",
              [compactionEntry(1, "loading", "a")],
            );

      expect(
        [...loaded.tail, ...loaded.head].some(
          (item) => item.kind === "compaction" && item.status === "loading",
        ),
      ).toBe(false);
    },
  );

  describe.each([
    ["without message IDs", undefined],
    ["with one message ID", "message-1"],
  ])("replies of two turns next to each other, %s", (_name, messageId) => {
    const reply = (seq: number, text: string, turnId: string): TimelineResponseEntry => ({
      ...makeTimelineEntry(seq, text),
      item: { type: "assistant_message", text, ...(messageId ? { messageId } : {}) },
      turnId,
    });
    const first = reply(1, "Done checking", "a");
    const second = reply(2, "Done", "b");
    const texts = (loaded: Loaded) => getAssistantTexts([...loaded.tail, ...loaded.head]);

    it("stay apart when the older one loads later", () => {
      const newest = receivePage(nothingLoaded, "tail", [second]);
      expect(texts(receivePage(newest, "before", [first]))).toEqual(["Done checking", "Done"]);
    });

    it("stay apart when the newer one arrives on a page or live", () => {
      const loaded = receivePage(nothingLoaded, "tail", [first]);
      expect(texts(receivePage(loaded, "after", [second]))).toEqual(["Done checking", "Done"]);
      expect(texts(receiveLive(loaded, second))).toEqual(["Done checking", "Done"]);
    });
  });

  it("pairs a live completion with a start that loads later", () => {
    const tail = receivePage(nothingLoaded, "tail", [toolCall(7, "a")]);
    const completed = receiveLive(tail, compactionEntry(8, "completed", "a"));

    const loaded = receivePage(completed, "before", [
      compactionEntry(5, "loading", "a"),
      toolCall(6),
    ]);

    expect(compactionRows(loaded)).toEqual([{ status: "completed", anchorSeq: 5, seq: 8 }]);
  });

  it.each([
    { name: "another turn's id", later: [compactionEntry(3, "completed", "b")] },
    {
      name: "a prompt between unlabelled turns",
      later: [prompt(3), compactionEntry(4, "completed")],
    },
  ])("leaves an abandoned start open when a later completion has $name", ({ later }) => {
    const abandoned = later[0].turnId ? "a" : undefined;
    const completedSeq = later[later.length - 1].seqStart;
    const tail = receivePage(nothingLoaded, "tail", [compactionEntry(2, "loading", abandoned)]);
    const expected = [
      { status: "loading", anchorSeq: 2, seq: 2 },
      { status: "completed", anchorSeq: completedSeq, seq: completedSeq },
    ];

    expect(compactionRows(receivePage(tail, "after", later))).toEqual(expected);
    expect(compactionRows(later.reduce(receiveLive, tail))).toEqual(expected);
  });

  it.each(["live", "after"] as const)(
    "does not give a %s completion to a start across unloaded history",
    (delivery) => {
      const tail = receivePage(nothingLoaded, "tail", [toolCall(55, "a")]);
      const window = receivePage(tail, "window", [
        prompt(4, "a"),
        compactionEntry(5, "loading", "a"),
      ]);
      const completion = compactionEntry(56, "completed", "a");
      const completed =
        delivery === "live"
          ? receiveLive(window, completion)
          : receivePage(window, "after", [completion]);

      expect(compactionRows(completed)).toEqual([
        { status: "loading", anchorSeq: 5, seq: 5 },
        { status: "completed", anchorSeq: 56, seq: 56 },
      ]);

      const gap = receivePage(completed, "before", [
        { ...toolCall(6, "a"), seqEnd: 49 },
        compactionEntry(50, "loading", "a"),
        { ...toolCall(51, "a"), seqEnd: 54 },
      ]);
      expect(compactionRows(gap)).toEqual([
        { status: "loading", anchorSeq: 5, seq: 5 },
        { status: "completed", anchorSeq: 50, seq: 56 },
      ]);
    },
  );

  it("does not close a replaced start across a prompt retained from the live overlay", () => {
    const overlay = hydrateStreamState(
      [
        {
          event: {
            type: "timeline",
            provider: "claude",
            item: { type: "user_message", text: "next", messageId: "next" },
          },
          timestamp: new Date(1003),
          timelineCursor: { epoch: "epoch-1", seq: 3, anchorSeq: 3 },
        },
        {
          event: {
            type: "timeline",
            provider: "claude",
            item: { type: "compaction", status: "completed" },
          },
          timestamp: new Date(1004),
          timelineCursor: { epoch: "epoch-1", seq: 4, anchorSeq: 4 },
        },
      ],
      { source: "canonical" },
    );

    const loaded = receivePage({ ...nothingLoaded, head: overlay }, "tail", [
      compactionEntry(2, "loading"),
    ]);

    expect(compactionRows(loaded)).toEqual([
      { status: "loading", anchorSeq: 2, seq: 2 },
      { status: "completed", anchorSeq: 4, seq: 4 },
    ]);
  });

  it("keeps a start and another turn's completion apart across a page boundary", () => {
    const tail = receivePage(nothingLoaded, "tail", [compactionEntry(5, "completed", "b")]);

    const loaded = receivePage(tail, "before", [compactionEntry(4, "loading", "a")]);

    expect(compactionRows(loaded)).toEqual([
      { status: "loading", anchorSeq: 4, seq: 4 },
      { status: "completed", anchorSeq: 5, seq: 5 },
    ]);
  });

  it("does not give a replacement's retained live completion to another turn's start", () => {
    const live = hydrateStreamState([
      {
        event: {
          type: "timeline",
          provider: "claude",
          item: { type: "compaction", status: "completed" },
          turnId: "b",
        },
        timestamp: new Date(1004),
        timelineCursor: { epoch: "epoch-1", seq: 4, anchorSeq: 4 },
      },
    ]);

    const loaded = receivePage({ ...nothingLoaded, head: live }, "tail", [
      compactionEntry(2, "loading", "a"),
      prompt(3, "b"),
    ]);

    expect(compactionRows(loaded)).toEqual([
      { status: "loading", anchorSeq: 2, seq: 2 },
      { status: "completed", anchorSeq: 4, seq: 4 },
    ]);
  });

  it.each(["tail", "after", "before"] as const)(
    "pairs around a prompt steered into the same turn (%s page)",
    (page) => {
      const start = [compactionEntry(2, "loading", "a")];
      const rest = [prompt(3, "a"), compactionEntry(4, "completed", "a")];
      let loaded: Loaded;
      if (page === "tail") loaded = receivePage(nothingLoaded, "tail", [...start, ...rest]);
      else if (page === "after") {
        loaded = receivePage(receivePage(nothingLoaded, "tail", start), "after", rest);
      } else loaded = receivePage(receivePage(nothingLoaded, "tail", rest), "before", start);

      expect(compactionRows(loaded)).toEqual([{ status: "completed", anchorSeq: 2, seq: 4 }]);
    },
  );

  it("does not let a paired completion take a second, older start", () => {
    const tail = receivePage(nothingLoaded, "tail", [compactionEntry(8, "completed", "a")]);
    const paired = receivePage(tail, "before", [compactionEntry(5, "loading", "a"), toolCall(7)]);

    const loaded = receivePage(paired, "before", [compactionEntry(4, "loading", "a")]);

    expect(compactionRows(loaded)).toEqual([
      { status: "loading", anchorSeq: 4, seq: 4 },
      { status: "completed", anchorSeq: 5, seq: 8 },
    ]);
  });

  it("does not pair a completion that has no timeline position", () => {
    const tail = receivePage(nothingLoaded, "tail", [toolCall(7)]);
    const unpositioned = hydrateStreamState([
      {
        event: {
          type: "timeline",
          provider: "claude",
          item: { type: "compaction", status: "completed" },
        },
        timestamp: new Date(1008),
      },
    ]);

    const loaded = receivePage({ ...tail, tail: [...tail.tail, ...unpositioned] }, "before", [
      compactionEntry(5, "loading"),
      toolCall(6),
    ]);

    expect(compactionRows(loaded)).toEqual([
      { status: "loading", anchorSeq: 5, seq: 5 },
      { status: "completed", anchorSeq: undefined, seq: undefined },
    ]);
  });

  it("does not add a second row when a window repeats a paired start", () => {
    const tail = receivePage(nothingLoaded, "tail", [
      compactionEntry(5, "loading", "a"),
      toolCall(6, "a"),
      compactionEntry(8, "completed", "a"),
    ]);

    const loaded = receivePage(tail, "window", [
      prompt(3, "a"),
      compactionEntry(5, "loading", "a"),
    ]);

    expect(compactionRows(loaded)).toEqual([{ status: "completed", anchorSeq: 5, seq: 8 }]);
  });

  it("does not pair across history that is still unloaded", () => {
    const tail = receivePage(nothingLoaded, "tail", [compactionEntry(55, "completed", "a")]);
    const window = receivePage(tail, "window", [
      prompt(4, "a"),
      compactionEntry(5, "loading", "a"),
    ]);

    expect(compactionRows(window)).toEqual([
      { status: "loading", anchorSeq: 5, seq: 5 },
      { status: "completed", anchorSeq: 55, seq: 55 },
    ]);

    const gap = { ...toolCall(6, "a"), seqEnd: 54 };
    expect(compactionRows(receivePage(window, "before", [gap]))).toEqual([
      { status: "completed", anchorSeq: 5, seq: 55 },
    ]);
  });
});

describe("projected page rows", () => {
  type Payload = ProcessTimelineResponseInput["payload"];
  type PageDir = "replace" | "after" | "before" | "mergeWindow";
  const dirs: PageDir[] = ["replace", "after", "before", "mergeWindow"];
  const pos = (seq: number, anchorSeq = seq) => ({ epoch: "epoch-1", seq, anchorSeq });
  const range = (startSeq: number, endSeq: number, epoch = "epoch-1") => ({
    epoch,
    startSeq,
    endSeq,
  });
  const span = (start: number, end: number) => ({
    startCursor: { seq: start },
    endCursor: { seq: end },
  });
  const loadedByDir: Record<PageDir, TimelineCursor> = {
    replace: range(1, 12),
    after: range(1, 12),
    before: range(15, 30),
    mergeWindow: range(1, 30),
  };
  const replyRow = (
    text: string,
    seq: number,
    anchorSeq = seq,
    extra: Partial<Extract<StreamItem, { kind: "assistant_message" }>> = {},
  ) => ({
    ...makeAssistantItem(text, extra.id ?? "m"),
    timelineCursor: pos(seq, anchorSeq),
    ...extra,
  });
  const replyEntry = (seq: number, text: string, seqEnd = seq, messageId?: string) => {
    const entry = makeTimelineEntry(seq, text, "assistant_message", seqEnd);
    if (messageId && entry.item.type === "assistant_message") entry.item.messageId = messageId;
    return entry;
  };
  const wireDir = {
    replace: "tail",
    after: "after",
    before: "before",
    mergeWindow: "before",
  } as const;
  const applyPage = (
    dir: PageDir,
    tail: StreamItem[],
    entries: TimelineResponseEntry[],
    payload?: Partial<Payload>,
    cursor = loadedByDir[dir],
    sendingClientMessageIds?: readonly string[],
  ) =>
    processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: dir === "replace",
      hasActiveInitDeferred: dir === "replace",
      currentTail: tail,
      currentCursor: cursor,
      ...(sendingClientMessageIds ? { sendingClientMessageIds } : {}),
      payload: {
        ...baseTimelineInput.payload,
        direction: wireDir[dir],
        ...(dir === "mergeWindow" ? { mergeWindow: true } : {}),
        ...span(10, 20),
        window: { minSeq: 1, maxSeq: 30, nextSeq: 31 },
        entries,
        ...payload,
      } as Payload,
    });

  it.each(dirs)("upserts newer, ignores older, and keeps adjacent replies apart (%s)", (dir) => {
    const newer = applyPage(dir, [replyRow("Answer", 11, 10)], [replyEntry(10, "Answer 42", 20)]);
    expect([...newer.tail, ...newer.head]).toEqual([
      expect.objectContaining({ id: "m", text: "Answer 42", timelineCursor: pos(20, 10) }),
    ]);

    const older = applyPage(dir, [replyRow("Answer 42", 25, 10)], [replyEntry(10, "Answer", 20)]);
    expect(getAssistantTexts([...older.tail, ...older.head])).toEqual(["Answer 42"]);

    const adj = applyPage(
      dir,
      [replyRow("One.", 10, 10, { id: "first", messageId: "r" })],
      [
        replyEntry(10, "One.", 10, "r"),
        replyEntry(11, "Two.", 14, "r"),
        replyEntry(15, "Three.", 20),
      ],
    );
    const replies = [...adj.tail, ...adj.head];
    expect(getAssistantTexts(replies)).toEqual(["One.", "Two.", "Three."]);
    expect(new Set(replies.map((item) => item.id)).size).toBe(3);
    expect(replies[0]?.id).toBe("first");
  });

  it("keeps separate replies apart across older-page and legacy canonical boundaries", () => {
    const loaded = replyRow("Newer.", 15, 15, { id: "newer" });
    const proj = applyPage("before", [loaded], [replyEntry(10, "Older.", 14)], {
      endCursor: { seq: 14 },
    });
    expect(getAssistantTexts(proj.tail)).toEqual(["Older.", "Newer."]);
    expect(proj.tail[1]).toBe(loaded);

    for (const [o, n] of [
      [{ turnId: "t1" }, { turnId: "t2" }],
      [{ messageId: "a" }, { messageId: "b" }],
    ] as const) {
      const e = replyEntry(14, "Older.", 14, "messageId" in o ? o.messageId : undefined);
      const leg = applyPage(
        "before",
        [replyRow("Newer.", 15, 15, n)],
        ["turnId" in o ? { ...e, turnId: o.turnId } : e],
        { projection: "canonical", endCursor: { seq: 14 } },
      );
      expect(getAssistantTexts(leg.tail)).toEqual(["Older.", "Newer."]);
    }
  });

  it("does not show a row anchored in unloaded history", () => {
    const tool = makeToolCallTimelineEntry(5, "early", "completed", {
      type: "read",
      filePath: "/a",
    });
    const res = applyPage(
      "after",
      [replyRow("Loaded.", 30)],
      [{ ...tool, seqEnd: 31 }, replyEntry(32, "New.")],
      span(31, 32),
      range(20, 30),
    );
    expect(getAssistantTexts(res.tail)).toEqual(["Loaded.", "New."]);
    expect(res.tail).toHaveLength(2);
    expect(res.cursor).toMatchObject({ startSeq: 20, endSeq: 32 });
  });

  it("reconciles a submitted provider switch without matching an older switch", () => {
    const sw = { fromProvider: "claude", toProvider: "codex" } as const;
    const pending = createPendingProviderSwitchItem({
      clientMessageId: "sw",
      ...sw,
      timestamp: new Date(1000),
    });
    const entry = {
      ...makeTimelineEntry(13, ""),
      item: {
        type: "provider_switch" as const,
        ...sw,
        context: { includedItems: 0, truncated: false, charCount: 0, budgetChars: 0 },
      },
    };
    const tail = [pending, makeSubmittedUserMessage("Go on", "sw")];
    const committed = applyPage("after", tail, [entry]);
    expect(committed.tail.map((item) => item.id)).toEqual([pending.id, "sw"]);
    expect(committed.tail[0]?.timelineCursor).toEqual(pos(13));
    const older = applyPage("mergeWindow", tail, [entry]);
    expect(older.tail.map((item) => item.id)).toEqual([
      "provider_switch:epoch-1:13",
      pending.id,
      "sw",
    ]);
  });

  it("loads the gap between a prompt-jump window and the latest history", () => {
    const latest = createUserMessage({
      messageId: "latest",
      text: "latest",
      timestamp: new Date(1000),
      timelineCursor: pos(100),
    });
    const jump = applyPage(
      "mergeWindow",
      [latest],
      [makeTimelineEntry(40, "target", "user_message")],
      span(1, 40),
      range(80, 100),
    );
    expect(jump.older).toBe("available");
    const between = applyPage(
      "before",
      jump.tail,
      [makeTimelineEntry(60, "between", "user_message")],
      { ...span(41, 79), hasOlder: true },
      jump.cursor ?? undefined,
    );
    expect(getUserTexts(between.tail)).toEqual(["target", "between", "latest"]);
    expect(between.cursor).toEqual(range(1, 100));
    expect(between.older).toBe("none");
  });

  it("acknowledges an attachment-only prompt on reset replace and drops unmatched empty prompts", () => {
    const image = {
      id: "i1",
      mimeType: "image/png",
      storageType: "web-indexeddb" as const,
      storageKey: "i1",
      createdAt: 1000,
    };
    const local = createUserMessage({
      clientMessageId: "img",
      text: "",
      timestamp: new Date(1000),
      images: [image],
    });
    const empty = (seq: number, clientMessageId: string): TimelineResponseEntry => ({
      ...makeTimelineEntry(seq, "", "user_message"),
      item: { type: "user_message", text: "", clientMessageId },
    });
    const res = applyPage(
      "replace",
      [local],
      [empty(1, "img"), empty(2, "other")],
      { reset: true, ...span(1, 2) },
      range(1, 1, "epoch-0"),
      ["img"],
    );
    expect(res.acknowledgedClientMessageIds).toEqual(["img"]);
    expect(res.tail).toEqual([
      expect.objectContaining({ id: "img", images: [image], timelineCursor: pos(1) }),
    ]);
  });

  it.each([
    { name: "distinct provider IDs", snapshotMessageId: "msg-a" },
    { name: "anonymous snapshot and identified live reply", snapshotMessageId: undefined },
  ])(
    "keeps a distinct in-flight live reply in head ($name) and clears covered earlier prefix replies",
    ({ snapshotMessageId }) => {
      const inFlight = processTimelineResponse({
        ...baseTimelineInput,
        isInitializing: true,
        hasActiveInitDeferred: true,
        currentTail: [],
        currentHead: [replyRow("Done again", 11, 11, { id: "live-b", messageId: "msg-b" })],
        currentCursor: range(1, 9),
        payload: {
          ...baseTimelineInput.payload,
          direction: "tail",
          startCursor: { seq: 10 },
          endCursor: { seq: 10 },
          window: { minSeq: 1, maxSeq: 10, nextSeq: 11 },
          entries: [replyEntry(10, "Done", 10, snapshotMessageId)],
        },
      });
      expect(getAssistantTexts(inFlight.tail)).toEqual(["Done"]);
      expect(getAssistantTexts(inFlight.head)).toEqual(["Done again"]);
      expect(inFlight.head[0]).toMatchObject({
        id: "live-b",
        messageId: "msg-b",
        timelineCursor: pos(11),
      });

      const covered = processTimelineResponse({
        ...baseTimelineInput,
        isInitializing: true,
        hasActiveInitDeferred: true,
        currentTail: [],
        currentHead: [replyRow("Done again", 9, 9, { id: "live-b", messageId: "msg-b" })],
        currentCursor: range(1, 8),
        payload: {
          ...baseTimelineInput.payload,
          direction: "tail",
          startCursor: { seq: 9 },
          endCursor: { seq: 10 },
          window: { minSeq: 1, maxSeq: 10, nextSeq: 11 },
          entries: [
            replyEntry(9, "Done again", 9, "msg-b"),
            replyEntry(10, "Done", 10, snapshotMessageId),
          ],
        },
      });
      expect(getAssistantTexts(covered.tail)).toEqual(["Done again", "Done"]);
      expect(covered.head).toEqual([]);
    },
  );
});

describe("live updates that name their row", () => {
  const position = (seq: number, anchorSeq = seq) => ({ epoch: "epoch-1", seq, anchorSeq });
  const liveEvent = (
    seq: number,
    seqStart: number | undefined,
    item: AgentTimelineItem,
  ): AgentStreamReducerEvent => ({
    ...makeStreamReducerEvent(
      { type: "timeline", provider: "claude", turnId: "turn-1", item },
      seq,
    ),
    seqStart,
  });
  const text = (type: "assistant_message" | "reasoning", value: string): AgentTimelineItem => ({
    type,
    text: value,
  });

  it.each(["assistant_message", "reasoning"] as const)(
    "keeps streamed %s chunks in one row around a prompt",
    (type) => {
      const result = processAgentStreamEvents({
        events: [
          liveEvent(2, 2, text(type, "One ")),
          liveEvent(3, 2, text(type, "two ")),
          liveEvent(4, 4, { type: "user_message", text: "And three?", messageId: "steer" }),
          liveEvent(5, 2, text(type, "three ")),
          liveEvent(6, 2, text(type, "four.")),
        ],
        currentTail: [],
        currentHead: [],
        currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
      });

      const rows = [...result.tail, ...result.head];
      expect(rows).toEqual([
        expect.objectContaining({ text: "One two three four.", timelineCursor: position(6, 2) }),
        expect.objectContaining({ text: "And three?" }),
      ]);
    },
  );

  it.each(["assistant_message", "reasoning"] as const)(
    "starts a new row when the host splits long %s",
    (type) => {
      const result = processAgentStreamEvents({
        events: [
          liveEvent(2, 2, text(type, "Part one.")),
          liveEvent(3, 3, text(type, "Part ")),
          liveEvent(4, 3, text(type, "two.")),
        ],
        currentTail: [],
        currentHead: [],
        currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
      });

      expect([...result.tail, ...result.head]).toEqual([
        expect.objectContaining({ text: "Part one.", timelineCursor: position(2) }),
        expect.objectContaining({ text: "Part two.", timelineCursor: position(4, 3) }),
      ]);
    },
  );

  it.each(["assistant_message", "reasoning"] as const)(
    "keeps %s rows that start with the same text at the same time after the turn ends",
    (type) => {
      const timestamp = new Date(1000);
      const { tail, head } = processAgentStreamEvents({
        events: [
          { ...liveEvent(2, 2, text(type, "Checking.")), timestamp },
          { ...liveEvent(3, 3, text(type, "Checking.")), timestamp },
          { ...liveEvent(4, 3, text(type, " Again.")), timestamp },
          makeStreamReducerEvent({ type: "turn_completed", provider: "claude" }, 5),
        ],
        currentTail: [],
        currentHead: [],
        currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 1 },
      });

      expect(head).toEqual([]);
      expect(tail).toEqual([
        expect.objectContaining({ text: "Checking.", timelineCursor: position(2) }),
        expect.objectContaining({ text: "Checking. Again.", timelineCursor: position(4, 3) }),
      ]);
      expect(tail[0]?.id).not.toBe(tail[1]?.id);
    },
  );

  it.each([
    { missing: "seq", seq: undefined, epoch: "epoch-1" },
    { missing: "epoch", seq: 3, epoch: undefined },
  ])("infers the row when an event names its start without $missing", ({ seq, epoch }) => {
    const chunk = (value: string) => ({
      ...liveEvent(3, 2, text("assistant_message", value)),
      seq,
      epoch,
    });
    const { tail, head } = processAgentStreamEvents({
      events: [chunk("One "), chunk("reply.")],
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
    });

    expect(getAssistantTexts([...tail, ...head])).toEqual(["One reply."]);
  });

  it.each(["assistant_message", "reasoning"] as const)(
    "extends a settled %s row above a prompt the host has not acknowledged",
    (type) => {
      const cursor = { epoch: "epoch-1", startSeq: 1, endSeq: 1 };
      const settled = processAgentStreamEvents({
        events: [
          liveEvent(2, 2, text(type, "Checking ")),
          liveEvent(3, 3, { type: "todo", items: [] }),
        ],
        currentTail: [],
        currentHead: [],
        currentCursor: cursor,
      });
      expect(settled.head).toEqual([]);
      const submitted = makeSubmittedUserMessage("And the tests?", "pending");
      const streaming = processAgentStreamEvents({
        events: [liveEvent(4, 2, text(type, "the ")), liveEvent(5, 2, text(type, "logs."))],
        currentTail: [...settled.tail, submitted],
        currentHead: [],
        currentCursor: settled.cursor ?? undefined,
      });
      const completed = processAgentStreamEvents({
        events: [makeStreamReducerEvent({ type: "turn_completed", provider: "claude" }, 6)],
        currentTail: streaming.tail,
        currentHead: streaming.head,
        currentCursor: streaming.cursor ?? undefined,
      });

      for (const { tail, head } of [streaming, completed]) {
        expect([...tail, ...head]).toEqual([
          expect.objectContaining({ text: "Checking the logs.", timelineCursor: position(5, 2) }),
          submitted,
        ]);
      }
    },
  );

  it("updates a row that is shown even though it starts outside the loaded history", () => {
    const detail = { type: "read" as const, filePath: "/tmp/example.ts" };
    const running = makeToolCallTimelineEntry(5, "early", "running", detail, "turn-1");
    const completed = makeToolCallTimelineEntry(5, "early", "completed", detail, "turn-1");
    const [shown] = hydrateStreamState([
      {
        event: {
          type: "timeline",
          provider: "claude",
          turnId: "turn-1",
          item: running.item,
        } as AgentStreamEventPayload,
        timestamp: new Date(1000),
        timelineCursor: position(19, 5),
      },
    ]);
    const { tail } = processAgentStreamEvents({
      events: [liveEvent(21, 5, completed.item)],
      currentTail: [shown!],
      currentHead: [],
      currentCursor: { epoch: "epoch-1", startSeq: 20, endSeq: 20 },
    });

    expect(tail).toMatchObject([
      { id: shown!.id, kind: "tool_call", payload: { data: { status: "completed" } } },
    ]);
  });

  it("resumes the settled row a chunk belongs to", () => {
    const settled: StreamItem = {
      kind: "thought",
      id: "settled",
      turnId: "turn-1",
      text: "Checking ",
      status: "ready",
      timestamp: new Date(1000),
      timelineCursor: position(12, 10),
    };
    const result = processAgentStreamEvents({
      events: [liveEvent(15, 10, text("reasoning", "the logs."))],
      currentTail: [settled],
      currentHead: [],
      currentCursor: { epoch: "epoch-1", startSeq: 1, endSeq: 14 },
    });

    expect(result.tail).toEqual([]);
    expect(result.head).toEqual([
      expect.objectContaining({ id: "settled", text: "Checking the logs.", status: "loading" }),
    ]);
  });

  it("leaves an update to unloaded history for the page that holds the row", () => {
    const tail: StreamItem[] = [{ ...makeAssistantItem("Working."), timelineCursor: position(20) }];
    const detail = { type: "read" as const, filePath: "/tmp/example.ts" };
    const completed = makeToolCallTimelineEntry(5, "early", "completed", detail, "turn-1");
    const live = processAgentStreamEvents({
      events: [liveEvent(21, 5, completed.item)],
      currentTail: tail,
      currentHead: [],
      currentCursor: { epoch: "epoch-1", startSeq: 20, endSeq: 20 },
    });

    expect(live.tail).toBe(tail);
    expect(live.head).toEqual([]);
    expect(live.cursor).toEqual({ epoch: "epoch-1", startSeq: 20, endSeq: 21 });
    expect(live.missingAfter).toBeNull();

    const older = processTimelineResponse({
      ...baseTimelineInput,
      currentTail: live.tail,
      currentHead: live.head,
      currentCursor: live.cursor ?? undefined,
      payload: {
        ...baseTimelineInput.payload,
        direction: "before",
        startCursor: { seq: 1 },
        endCursor: { seq: 19 },
        entries: [{ ...completed, seqEnd: 21 }],
      },
    });
    expect(older.tail).toMatchObject([
      { kind: "tool_call", payload: { data: { status: "completed" } } },
      { kind: "assistant_message" },
    ]);
    expect(older.tail[0]?.timelineCursor).toEqual(position(21, 5));
  });
});
