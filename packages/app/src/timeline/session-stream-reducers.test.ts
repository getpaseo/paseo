import { normalizeChunk } from "@/types/stream";
import { describe, expect, it } from "vitest";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import type { AgentTimelineItem, ToolCallDetail } from "@getpaseo/protocol/agent-types";
import {
  appendSubmittedUserMessage,
  createUserMessage,
  hydrateStreamState,
  isAgentToolCallItem,
  mergeAgentToolCallItem,
  streamTimelineItemIdentity,
  upsertUserMessageAcrossStream,
  type AgentToolCallItem,
  type AssistantMessageItem,
  type StreamItem,
} from "@/types/stream";
import {
  collectStreamItemIds,
  createAgentStreamReducerQueue,
  deriveAgentStreamTurnLiveness,
  mergeTimelineItemsBySeq,
  processTimelineResponse,
  processAgentStreamEvent,
  processAgentStreamEvents,
  reconcileOverlappingProjectedStreamItems,
  reconcilePromptWindowItems,
  retireForPage,
  type ProcessTimelineResponseInput,
  type ProcessAgentStreamEventInput,
  type AgentStreamReducerEvent,
  type TimelineCursor,
  type TimelineRetirement,
  type TimelineUnit,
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
      hasAuthoritativeBaseline: true,
      isDetached: true,
    });

    expect(result.tail).toBe(currentTail);
    expect(result.changedTail).toBe(false);
    expect(result.sideEffects).toEqual([]);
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

  it("replaces destructively when the same epoch rewinds behind the local cursor", () => {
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
        entries: [makeTimelineEntry(10, "rewound history")],
      },
    });

    expect(getAssistantTexts(result.tail)).toEqual(["rewound history"]);
    expect(result.cursor).toEqual({ epoch: "epoch-1", startSeq: 1, endSeq: 10 });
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

  const compactionEntry = (
    seq: number,
    status: "loading" | "completed",
  ): TimelineResponseEntry => ({
    seqStart: seq,
    seqEnd: seq,
    provider: "codex",
    item: { type: "compaction", status, trigger: "auto" },
    timestamp: new Date(1000 + seq).toISOString(),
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

    expect(getAssistantTexts(result.tail)).toEqual(["new onenew twonew threenew fournew five"]);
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

  it("keeps an active assistant head live when an incremental fetch accepts same-turn assistant text", () => {
    const existingCursor: TimelineCursor = {
      epoch: "epoch-1",
      startSeq: 1,
      endSeq: 2,
    };
    const currentHead = [makeAssistantItem("This is a par")];

    const result = processTimelineResponse({
      ...baseTimelineInput,
      currentHead,
      currentCursor: existingCursor,
      payload: {
        ...baseTimelineInput.payload,
        epoch: "epoch-1",
        entries: [makeTimelineEntry(3, "agraph")],
      },
    });

    expect(getAssistantTexts(result.tail)).toEqual([]);
    expect(getAssistantTexts(result.head)).toEqual(["This is a paragraph"]);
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
      currentHead: [makeAssistantItem("Hel")],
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
    const currentHead = [makeAssistantItem("ABC")];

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
    expect(result.older).toBe("none");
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

  it("drops a stale before page anchored before a resume-tail replacement", () => {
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
        entries: [makeTimelineEntry(39, "stale older page", "user_message")],
      },
    });

    expect(result.tail).toBe(currentTail);
    expect(result.cursor).toBe(existingCursor);
    expect(result.cursorChanged).toBe(false);
    expect(result.older).toBe("unchanged");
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

  it("merges assistant chunks across the older-page prepend boundary", () => {
    const currentTail = [
      {
        ...makeAssistantItem("newer chunk", "assistant-newer"),
        timelineCursor: { epoch: "epoch-1", seq: 3, anchorSeq: 3 },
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
        startCursor: { seq: 1 },
        endCursor: { seq: 2 },
        entries: [makeTimelineEntry(1, "older chunk ")],
      },
    });

    expect(getAssistantTexts(result.tail)).toEqual(["older chunk newer chunk"]);
    expect(result.tail[0]).toEqual(
      expect.objectContaining({
        id: "assistant-newer",
        timelineCursor: { epoch: "epoch-1", seq: 3, anchorSeq: 3 },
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
        text: "older chunk current chunk",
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
    expect(result.sideEffects).toEqual([]);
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

    expect(getAssistantTexts(initTailHydration.tail)).toEqual([]);
    expect(getAssistantTexts(initTailHydration.head)).toEqual([seq186Text]);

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
      handleSideEffects: () => {},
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
      handleSideEffects: () => {},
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
      handleSideEffects: () => {},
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
      handleSideEffects: () => {},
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
      hasAuthoritativeBaseline: true,
    });
    return {
      tail: result.tail,
      head: result.head,
      cursor: result.cursor ?? state.cursor,
      sideEffects: result.sideEffects,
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
    expect(rewound.sideEffects).toEqual([]);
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
    expect(gapped.sideEffects).toEqual([
      { type: "catch_up", cursor: { epoch: "epoch-1", endSeq: 4 } },
    ]);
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

  it("keeps C from the live overlay when the first page brings the retirement C followed", () => {
    const overlay = processAgentStreamEvents({
      events: [rewindEvent(rewindB), ...promptC],
      currentTail: [],
      currentHead: [],
      currentCursor: undefined,
      hasAuthoritativeBaseline: false,
    });

    const initialized = processTimelineResponse({
      ...baseTimelineInput,
      isInitializing: true,
      hasActiveInitDeferred: true,
      currentTail: overlay.tail,
      currentHead: overlay.head,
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

    expect(conversation(initialized)).toEqual(["A", "reply A", "C", "reply C"]);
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
      hasAuthoritativeBaseline: true,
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

describe("mergeTimelineItemsBySeq and collectStreamItemIds", () => {
  function baselineMerge(tail: readonly StreamItem[], page: readonly StreamItem[]): StreamItem[] {
    return [...tail, ...page]
      .map((item, order) => ({ item, order }))
      .sort((left, right) => {
        const leftSeq = left.item.timelineCursor?.anchorSeq ?? Number.POSITIVE_INFINITY;
        const rightSeq = right.item.timelineCursor?.anchorSeq ?? Number.POSITIVE_INFINITY;
        return leftSeq - rightSeq || left.order - right.order;
      })
      .map(({ item }) => item);
  }

  function makeSeqItem(id: string, seq?: number): StreamItem {
    return {
      kind: "user_message",
      id,
      text: id,
      timestamp: new Date(1000),
      ...(seq !== undefined ? { timelineCursor: { epoch: "epoch-1", seq, anchorSeq: seq } } : {}),
    };
  }

  it("collects unique item ids across one or two lanes without mutating inputs", () => {
    const tail = [makeSeqItem("a", 1), makeSeqItem("b", 2)];
    const head = [makeSeqItem("b", 3), makeSeqItem("c", 4)];

    expect(collectStreamItemIds([])).toEqual(new Set());
    expect(collectStreamItemIds(tail)).toEqual(new Set(["a", "b"]));
    expect(collectStreamItemIds(tail, head)).toEqual(new Set(["a", "b", "c"]));
    expect(collectStreamItemIds([], head)).toEqual(new Set(["b", "c"]));
  });

  it("fast-paths non-overlapping prepend including trailing items without cursors", () => {
    const tail = [makeSeqItem("t1", 100), makeSeqItem("t2", 110), makeSeqItem("t-pending")];
    const page = [makeSeqItem("p1", 10), makeSeqItem("p2", 20)];

    const result = mergeTimelineItemsBySeq(tail, page);
    expect(result.map((item) => item.id)).toEqual(["p1", "p2", "t1", "t2", "t-pending"]);
    expect(result).toEqual(baselineMerge(tail, page));
  });

  it("fast-paths non-overlapping append including equal boundary seq where tail precedes page", () => {
    const tail = [makeSeqItem("t1", 10), makeSeqItem("t2", 20)];
    const page = [makeSeqItem("p1", 20), makeSeqItem("p2", 30)];

    const result = mergeTimelineItemsBySeq(tail, page);
    expect(result.map((item) => item.id)).toEqual(["t1", "t2", "p1", "p2"]);
    expect(result).toEqual(baselineMerge(tail, page));
  });

  it("preserves tail-before-page tie-breaking when pageLast equals tailFirst", () => {
    const tail = [makeSeqItem("t1", 20), makeSeqItem("t2", 30)];
    const page = [makeSeqItem("p1", 10), makeSeqItem("p2", 20)];

    const result = mergeTimelineItemsBySeq(tail, page);
    expect(result.map((item) => item.id)).toEqual(["p1", "t1", "p2", "t2"]);
    expect(result).toEqual(baselineMerge(tail, page));
  });

  it("merges overlapping interleaved monotonic pages with exact tie-breaking", () => {
    const tail = [
      makeSeqItem("t1", 10),
      makeSeqItem("t2", 20),
      makeSeqItem("t3", 20),
      makeSeqItem("t4", 40),
      makeSeqItem("t-no-cursor-1"),
      makeSeqItem("t-no-cursor-2"),
    ];
    const page = [
      makeSeqItem("p0", 5),
      makeSeqItem("p1", 10),
      makeSeqItem("p2", 20),
      makeSeqItem("p3", 30),
      makeSeqItem("p4", 50),
      makeSeqItem("p-no-cursor"),
    ];

    const result = mergeTimelineItemsBySeq(tail, page);
    expect(result.map((item) => item.id)).toEqual([
      "p0",
      "t1",
      "p1",
      "t2",
      "t3",
      "p2",
      "p3",
      "t4",
      "p4",
      "t-no-cursor-1",
      "t-no-cursor-2",
      "p-no-cursor",
    ]);
    expect(result).toEqual(baselineMerge(tail, page));
  });

  it("handles empty tail or page including non-monotonic single-sided inputs", () => {
    const nonMonotonic = [makeSeqItem("a", 30), makeSeqItem("b", 10), makeSeqItem("c", 20)];

    expect(mergeTimelineItemsBySeq([], [])).toEqual([]);
    expect(mergeTimelineItemsBySeq(nonMonotonic, []).map((item) => item.id)).toEqual([
      "b",
      "c",
      "a",
    ]);
    expect(mergeTimelineItemsBySeq([], nonMonotonic).map((item) => item.id)).toEqual([
      "b",
      "c",
      "a",
    ]);
  });

  it("falls back to stable sort when either side is non-monotonic or has mid-stream missing/NaN cursors", () => {
    const nonMonotonicTail = [
      makeSeqItem("t1", 30),
      makeSeqItem("t-missing"),
      makeSeqItem("t2", 10),
      makeSeqItem("t3", 10),
    ];
    const monotonicPage = [makeSeqItem("p1", 10), makeSeqItem("p2", 20), makeSeqItem("p-missing")];
    expect(mergeTimelineItemsBySeq(nonMonotonicTail, monotonicPage)).toEqual(
      baselineMerge(nonMonotonicTail, monotonicPage),
    );

    const monotonicTail = [makeSeqItem("t1", 10), makeSeqItem("t2", 30)];
    const nonMonotonicPage = [makeSeqItem("p1", 25), makeSeqItem("p2", 15)];
    expect(mergeTimelineItemsBySeq(monotonicTail, nonMonotonicPage)).toEqual(
      baselineMerge(monotonicTail, nonMonotonicPage),
    );

    const nanTail = [makeSeqItem("t-nan", Number.NaN), makeSeqItem("t1", 10)];
    const normalPage = [makeSeqItem("p1", 5), makeSeqItem("p2", 20)];
    expect(mergeTimelineItemsBySeq(nanTail, normalPage)).toEqual(
      baselineMerge(nanTail, normalPage),
    );
  });

  it("matches baseline exactly across deterministic pseudo-random workloads", () => {
    let seed = 0x5eed1234;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    for (let trial = 0; trial < 100; trial += 1) {
      const tailLen = Math.floor(nextRand() * 25);
      const pageLen = Math.floor(nextRand() * 25);
      const mode = trial % 5;

      const buildSeqs = (len: number, base: number, stepMax: number, allowNonMono: boolean) => {
        const items: StreamItem[] = [];
        let seq = base;
        for (let i = 0; i < len; i += 1) {
          if (allowNonMono && nextRand() < 0.25) {
            seq = Math.floor(nextRand() * 30);
          } else {
            seq += Math.floor(nextRand() * stepMax);
          }
          const missing = nextRand() < 0.1;
          items.push(makeSeqItem(`${trial}-${base}-${i}`, missing ? undefined : seq));
        }
        return items;
      };

      let tail: StreamItem[];
      let page: StreamItem[];
      if (mode === 0) {
        // Non-overlapping prepend
        tail = buildSeqs(tailLen, 1000, 3, false);
        page = buildSeqs(pageLen, 1, 3, false);
      } else if (mode === 1) {
        // Non-overlapping append
        tail = buildSeqs(tailLen, 1, 3, false);
        page = buildSeqs(pageLen, 1000, 3, false);
      } else if (mode === 2) {
        // Overlapping monotonic with frequent ties
        tail = buildSeqs(tailLen, 1, 2, false);
        page = buildSeqs(pageLen, 1, 2, false);
      } else if (mode === 3) {
        // Non-monotonic tail
        tail = buildSeqs(tailLen, 1, 3, true);
        page = buildSeqs(pageLen, 1, 3, false);
      } else {
        // Both non-monotonic
        tail = buildSeqs(tailLen, 1, 3, true);
        page = buildSeqs(pageLen, 1, 3, true);
      }

      const actual = mergeTimelineItemsBySeq(tail, page);
      const expected = baselineMerge(tail, page);
      expect(actual).toEqual(expected);
    }
  });
});

describe("reconcilePromptWindowItems equivalence", () => {
  function baselineMatchesProjectedRow(existing: StreamItem, incoming: StreamItem): boolean {
    const incomingIdentity = streamTimelineItemIdentity(incoming);
    if (incomingIdentity !== null) {
      return streamTimelineItemIdentity(existing) === incomingIdentity;
    }
    if (existing.kind === "assistant_message" && incoming.kind === "assistant_message") {
      return (
        existing.messageId === incoming.messageId &&
        existing.text === incoming.text &&
        existing.timestamp.getTime() === incoming.timestamp.getTime()
      );
    }
    return (
      existing.kind === "thought" &&
      incoming.kind === "thought" &&
      existing.text === incoming.text &&
      existing.timestamp.getTime() === incoming.timestamp.getTime()
    );
  }

  function baselineReconcilePromptWindowItems(input: {
    hydrated: StreamItem[];
    tail: StreamItem[];
    head: StreamItem[];
  }) {
    let tail = input.tail;
    let head = input.head;
    const page: StreamItem[] = [];
    const acknowledgedClientMessageIds: string[] = [];
    for (const item of input.hydrated) {
      if (item.kind !== "user_message") {
        const tailIndex = tail.findIndex((candidate) =>
          baselineMatchesProjectedRow(candidate, item),
        );
        const headIndex =
          tailIndex < 0
            ? head.findIndex((candidate) => baselineMatchesProjectedRow(candidate, item))
            : -1;
        const lane = tailIndex >= 0 ? tail : head;
        const index = tailIndex >= 0 ? tailIndex : headIndex;
        const existing = lane[index];
        if (index >= 0 && existing) {
          const next = [...lane];
          next[index] =
            isAgentToolCallItem(existing) && isAgentToolCallItem(item)
              ? mergeAgentToolCallItem(
                  existing,
                  item.payload.data,
                  item.timestamp,
                  item.timelineCursor,
                )
              : { ...item, id: existing.id };
          if (tailIndex >= 0) tail = next;
          else head = next;
          continue;
        }
        page.push(item);
        continue;
      }
      const reconciled = upsertUserMessageAcrossStream({
        tail,
        head,
        message: item,
        insert: "none",
        presentation: "existing",
      });
      const location = reconciled.location;
      if (!location?.matched) {
        page.push(item);
        continue;
      }
      page.push(location.message);
      if (item.clientMessageId !== undefined) {
        acknowledgedClientMessageIds.push(item.clientMessageId);
      }
      tail = reconciled.tail;
      head = reconciled.head;
      if (location.lane === "tail") {
        tail = [...tail.slice(0, location.index), ...tail.slice(location.index + 1)];
      } else {
        head = [...head.slice(0, location.index), ...head.slice(location.index + 1)];
      }
    }
    return { page, tail, head, acknowledgedClientMessageIds };
  }

  const makeTool = (
    id: string,
    callId: string,
    seq: number,
    status: "running" | "completed" = "running",
    turnId?: string,
  ): AgentToolCallItem => ({
    kind: "tool_call",
    id,
    ...(turnId ? { turnId } : {}),
    timelineCursor: { epoch: "epoch-1", seq, anchorSeq: seq },
    timestamp: new Date(1_700_000_000_000 + seq * 1000),
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        callId,
        name: "read_file",
        status,
        error: null,
        detail: { type: "unknown", input: { callId }, output: null },
      },
    },
  });

  it("preserves duplicate identity tie-breaking and tail-before-head precedence", () => {
    const ts = new Date(1_700_000_001_000);
    const tail: StreamItem[] = [
      makeTool("tool-dup-1", "call-dup", 1, "running", "turn-1"),
      makeTool("tool-dup-2", "call-dup", 2, "running", "turn-1"),
      {
        kind: "plugin",
        id: "plug-1",
        pluginId: "p",
        pluginItemId: "item-1",
        itemKind: "card",
        version: 1,
        data: { v: 1 },
        timestamp: ts,
      },
      {
        kind: "plugin",
        id: "plug-2",
        pluginId: "p",
        pluginItemId: "item-1",
        itemKind: "card",
        version: 1,
        data: { v: 2 },
        timestamp: ts,
      },
      { kind: "assistant_message", id: "asst-1", messageId: "m1", text: "hi", timestamp: ts },
      { kind: "assistant_message", id: "asst-2", messageId: "m1", text: "hi", timestamp: ts },
      { kind: "thought", id: "th-1", text: "thinking", timestamp: ts, status: "ready" },
      { kind: "thought", id: "th-2", text: "thinking", timestamp: ts, status: "ready" },
    ];
    const head: StreamItem[] = [
      makeTool("head-tool-dup", "call-dup", 3, "running", "turn-1"),
      makeTool("head-only-tool", "call-head", 4, "running"),
    ];
    const hydrated: StreamItem[] = [
      makeTool("hyd-tool-1", "call-dup", 5, "completed", "turn-1"),
      makeTool("hyd-tool-head", "call-head", 6, "completed"),
      {
        kind: "plugin",
        id: "hyd-plug",
        pluginId: "p",
        pluginItemId: "item-1",
        itemKind: "card",
        version: 1,
        data: { v: 3 },
        timestamp: ts,
      },
      { kind: "assistant_message", id: "hyd-asst", messageId: "m1", text: "hi", timestamp: ts },
      { kind: "thought", id: "hyd-th", text: "thinking", timestamp: ts, status: "ready" },
      {
        kind: "assistant_message",
        id: "hyd-unmatched",
        messageId: "m2",
        text: "other",
        timestamp: ts,
      },
    ];

    const tailCopy = tail.slice();
    const headCopy = head.slice();
    const expected = baselineReconcilePromptWindowItems({ hydrated, tail, head });
    const actual = reconcilePromptWindowItems({ hydrated, tail, head });

    expect(actual).toEqual(expected);
    expect(tail).toEqual(tailCopy);
    expect(head).toEqual(headCopy);
  });

  it("matches user message upserts across tail and head including clientId, messageId, and legacy fallbacks", () => {
    const ts = new Date(1_700_000_002_000);
    const tail: StreamItem[] = [
      createUserMessage({
        id: "u-client-1",
        clientMessageId: "c-1",
        text: "first",
        timestamp: ts,
      }),
      createUserMessage({
        id: "u-legacy-text",
        clientMessageId: "c-legacy",
        text: "legacy prompt",
        timestamp: ts,
      }),
      createUserMessage({
        id: "u-msg-only",
        messageId: "m-only",
        text: "msg only",
        timestamp: ts,
      }),
      makeTool("t-keep", "call-keep", 10, "running"),
    ];
    const head: StreamItem[] = [
      createUserMessage({
        id: "u-head-dup-1",
        clientMessageId: "c-head",
        text: "head prompt",
        timestamp: ts,
      }),
      createUserMessage({
        id: "u-head-dup-2",
        clientMessageId: "c-head",
        text: "head prompt dup",
        timestamp: ts,
      }),
    ];
    const hydrated: StreamItem[] = [
      createUserMessage({
        id: "hyd-c1",
        clientMessageId: "c-1",
        messageId: "srv-1",
        text: "first",
        timestamp: ts,
      }),
      createUserMessage({
        id: "hyd-legacy",
        messageId: "srv-legacy",
        text: "legacy prompt",
        timestamp: ts,
      }),
      createUserMessage({
        id: "hyd-msg-only",
        clientMessageId: "c-new",
        messageId: "m-only",
        text: "msg only",
        timestamp: ts,
      }),
      createUserMessage({
        id: "hyd-head-1",
        clientMessageId: "c-head",
        messageId: "srv-head-1",
        text: "head prompt",
        timestamp: ts,
      }),
      createUserMessage({
        id: "hyd-head-2",
        clientMessageId: "c-head",
        messageId: "srv-head-2",
        text: "head prompt dup",
        timestamp: ts,
      }),
      createUserMessage({
        id: "hyd-unmatched",
        clientMessageId: "c-unmatched",
        text: "brand new",
        timestamp: ts,
      }),
    ];

    const expected = baselineReconcilePromptWindowItems({ hydrated, tail, head });
    const actual = reconcilePromptWindowItems({ hydrated, tail, head });
    expect(actual).toEqual(expected);
  });

  it("returns original tail and head references when nothing matches", () => {
    const ts = new Date(1_700_000_003_000);
    const tail: StreamItem[] = [makeTool("t1", "c1", 1, "running")];
    const head: StreamItem[] = [makeTool("h1", "c2", 2, "running")];
    const hydrated: StreamItem[] = [
      { kind: "assistant_message", id: "new-1", text: "hello", timestamp: ts },
    ];

    const actual = reconcilePromptWindowItems({ hydrated, tail, head });
    expect(actual.tail).toBe(tail);
    expect(actual.head).toBe(head);
    expect(actual.page).toEqual(hydrated);
  });

  it("matches baseline identically on a large 1,000-item mixed merge", () => {
    const tail: StreamItem[] = [];
    const head: StreamItem[] = [];
    const hydrated: StreamItem[] = [];
    for (let i = 0; i < 1_000; i += 1) {
      const ts = new Date(1_700_000_000_000 + i * 1000);
      if (i % 4 === 0) {
        tail.push(makeTool(`t-tool-${i}`, `call-${i}`, i + 1, "running", `turn-${i % 5}`));
        hydrated.push(makeTool(`h-tool-${i}`, `call-${i}`, i + 1, "completed", `turn-${i % 5}`));
      } else if (i % 4 === 1) {
        tail.push(
          createUserMessage({
            id: `t-u-${i}`,
            clientMessageId: `c-${i}`,
            text: `msg-${i}`,
            timestamp: ts,
          }),
        );
        hydrated.push(
          createUserMessage({
            id: `h-u-${i}`,
            clientMessageId: `c-${i}`,
            messageId: `m-${i}`,
            text: `msg-${i}`,
            timestamp: ts,
          }),
        );
      } else if (i % 4 === 2) {
        head.push({
          kind: "plugin",
          id: `head-p-${i}`,
          pluginId: "plug",
          pluginItemId: `item-${i}`,
          itemKind: "card",
          version: 1,
          data: { i },
          timestamp: ts,
        });
        hydrated.push({
          kind: "plugin",
          id: `hyd-p-${i}`,
          pluginId: "plug",
          pluginItemId: `item-${i}`,
          itemKind: "card",
          version: 1,
          data: { i, updated: true },
          timestamp: ts,
        });
      } else {
        tail.push({
          kind: "thought",
          id: `t-th-${i}`,
          text: `th-${i}`,
          timestamp: ts,
          status: "ready",
        });
        hydrated.push({
          kind: "thought",
          id: `h-th-${i}`,
          text: `th-${i}`,
          timestamp: ts,
          status: "ready",
        });
      }
    }

    const expected = baselineReconcilePromptWindowItems({ hydrated, tail, head });
    const actual = reconcilePromptWindowItems({ hydrated, tail, head });
    expect(actual).toEqual(expected);
  });
});

describe("reconcileOverlappingProjectedStreamItems equivalence", () => {
  function baselineReconcileAssistant(params: {
    tail: StreamItem[];
    head: StreamItem[];
    unit: TimelineUnit;
    epoch: string;
    currentEndSeq: number;
  }): { tail: StreamItem[]; head: StreamItem[]; reconciled: boolean } {
    const { unit, currentEndSeq, epoch } = params;
    const unchanged = { tail: params.tail, head: params.head, reconciled: false };
    if (unit.event.type !== "timeline" || unit.event.item.type !== "assistant_message") {
      return unchanged;
    }
    const projectedText = unit.event.item.text;
    const projectedMessageId = unit.event.item.messageId;
    const crossesCursor = unit.sourceSeqRanges.some(
      (range) => range.startSeq <= currentEndSeq && range.endSeq > currentEndSeq,
    );
    const coversItem = (item: AssistantMessageItem) => {
      const cursor = item.timelineCursor;
      return (
        cursor?.epoch === epoch &&
        unit.sourceSeqRanges.some(
          (range) => range.startSeq <= cursor.seq && cursor.seq <= range.endSeq,
        )
      );
    };
    const bridgesSteer =
      unit.sourceSeqRanges.length > 1 &&
      projectedMessageId !== undefined &&
      unit.seqEnd > currentEndSeq &&
      unit.sourceSeqRanges.some((range) => range.endSeq <= currentEndSeq);
    if (!crossesCursor && !bridgesSteer) return unchanged;

    const matches = (item: StreamItem) => {
      if (item.kind !== "assistant_message") return false;
      if (bridgesSteer) return item.messageId === projectedMessageId && coversItem(item);
      if (projectedMessageId && item.messageId) return item.messageId === projectedMessageId;
      return projectedText.startsWith(item.text);
    };
    const findMatch = (items: StreamItem[]) => {
      const index = items.findLastIndex(matches);
      const current = items[index];
      return current?.kind === "assistant_message" ? { current, index } : null;
    };
    const headMatch = findMatch(params.head);
    const tailMatch = findMatch(params.tail);
    const match = bridgesSteer ? (tailMatch ?? headMatch) : (headMatch ?? tailMatch);
    if (!match) return unchanged;

    const messageId = projectedMessageId ?? match.current.messageId;
    const replacement: AssistantMessageItem = {
      ...match.current,
      ...(messageId !== undefined ? { messageId } : {}),
      text: projectedText,
      timestamp: unit.timestamp,
      timelineCursor: { epoch, seq: unit.seqEnd, anchorSeq: unit.seq },
    };
    const replaceMatch = (items: StreamItem[], index: number) => {
      const next = [...items];
      next[index] = replacement;
      return next;
    };
    const removeMatch = (items: StreamItem[], index: number) => [
      ...items.slice(0, index),
      ...items.slice(index + 1),
    ];
    if (bridgesSteer && tailMatch) {
      return {
        tail: replaceMatch(params.tail, tailMatch.index),
        head: headMatch ? removeMatch(params.head, headMatch.index) : params.head,
        reconciled: true,
      };
    }
    if (headMatch) {
      return {
        tail:
          tailMatch && coversItem(tailMatch.current)
            ? removeMatch(params.tail, tailMatch.index)
            : params.tail,
        head: replaceMatch(params.head, headMatch.index),
        reconciled: true,
      };
    }
    return { tail: replaceMatch(params.tail, match.index), head: params.head, reconciled: true };
  }

  function baselineReconcileReasoning(params: {
    tail: StreamItem[];
    head: StreamItem[];
    unit: TimelineUnit;
    epoch: string;
    currentEndSeq: number;
  }): { tail: StreamItem[]; head: StreamItem[]; reconciled: boolean } {
    const { unit, epoch, tail, head } = params;
    if (
      unit.event.type !== "timeline" ||
      unit.event.item.type !== "reasoning" ||
      !unit.sourceSeqRanges.some(
        (range) => range.startSeq <= params.currentEndSeq && range.endSeq >= params.currentEndSeq,
      )
    )
      return { tail, head, reconciled: false };
    const { chunk: text } = normalizeChunk(unit.event.item.text);
    const covered = (item: StreamItem) => {
      const cursor = item.timelineCursor;
      return (
        item.kind === "thought" &&
        cursor?.epoch === epoch &&
        unit.sourceSeqRanges.some(
          (range) => range.startSeq <= cursor.seq && cursor.seq <= range.endSeq,
        )
      );
    };
    const legacy = (item: StreamItem) =>
      item.kind === "thought" && !item.timelineCursor && text.startsWith(item.text);
    const target =
      tail.find(covered) ?? head.find(covered) ?? head.findLast(legacy) ?? tail.findLast(legacy);
    if (target?.kind !== "thought") return { tail, head, reconciled: false };
    const replace = (items: StreamItem[]): StreamItem[] => {
      if (!items.some((item) => item === target || covered(item))) return items;
      return items.flatMap((item): StreamItem[] => {
        if (item !== target) return covered(item) ? [] : [item];
        return [
          {
            ...target,
            text,
            timelineCursor: { epoch, seq: unit.seqEnd, anchorSeq: unit.seq },
            timestamp: unit.timestamp,
            status: items === tail ? "ready" : target.status,
          },
        ];
      });
    };
    return { tail: replace(tail), head: replace(head), reconciled: true };
  }

  function baselineReconcileOverlappingProjectedStreamItems(params: {
    tail: StreamItem[];
    head: StreamItem[];
    units: TimelineUnit[];
    epoch: string;
    currentEndSeq: number | undefined;
  }): { tail: StreamItem[]; head: StreamItem[]; reconciledUnits: Set<TimelineUnit> } {
    let tail = params.tail;
    let head = params.head;
    const reconciledUnits = new Set<TimelineUnit>();
    if (params.currentEndSeq === undefined) return { tail, head, reconciledUnits };

    for (const unit of params.units) {
      let reconciled = baselineReconcileAssistant({
        tail,
        head,
        unit,
        epoch: params.epoch,
        currentEndSeq: params.currentEndSeq,
      });
      if (!reconciled.reconciled) {
        reconciled = baselineReconcileReasoning({
          tail,
          head,
          unit,
          epoch: params.epoch,
          currentEndSeq: params.currentEndSeq,
        });
      }
      tail = reconciled.tail;
      head = reconciled.head;
      if (reconciled.reconciled) reconciledUnits.add(unit);
    }
    return { tail, head, reconciledUnits };
  }

  it("matches baseline on large overlapping unit windows (N=1,200) without mutating inputs", () => {
    const epoch = "epoch-overlap-large";
    const count = 1_200;
    const currentEndSeq = count * 4;
    const tail: StreamItem[] = [];
    const head: StreamItem[] = [];
    const units: TimelineUnit[] = [];

    for (let i = 0; i < count; i += 1) {
      const seq = i * 2 + 1;
      const ts = new Date(1_700_000_000_000 + seq * 1000);
      const bucket = i % 5;
      if (bucket === 0) {
        const msgId = `msg-${i}`;
        tail.push({
          kind: "assistant_message",
          id: `t-a-${i}`,
          messageId: msgId,
          text: `Chunk ${i}`,
          timestamp: ts,
          timelineCursor: { epoch, seq, anchorSeq: seq },
        });
        if (i % 10 === 0) {
          head.push({
            kind: "assistant_message",
            id: `h-a-${i}`,
            messageId: msgId,
            text: `Chunk ${i} live`,
            timestamp: new Date(ts.getTime() + 100),
            timelineCursor: { epoch, seq: currentEndSeq + 1, anchorSeq: seq },
          });
        }
        units.push({
          seq,
          seqEnd: currentEndSeq + i + 1,
          sourceSeqRanges: [{ startSeq: seq, endSeq: currentEndSeq + i + 1 }],
          event: {
            type: "timeline",
            provider: "claude",
            item: { type: "assistant_message", messageId: msgId, text: `Chunk ${i} live final` },
          },
          timestamp: new Date(ts.getTime() + 200),
        });
      } else if (bucket === 1) {
        const prefix =
          i % 2 === 0
            ? `Short ${i}`
            : `Long streaming prefix #${i} exceeding sixty-four characters to exercise long prefix buckets`;
        tail.push({
          kind: "assistant_message",
          id: `t-anoid-${i}`,
          text: prefix,
          timestamp: ts,
          timelineCursor: { epoch, seq, anchorSeq: seq },
        });
        units.push({
          seq,
          seqEnd: currentEndSeq + i + 1,
          sourceSeqRanges: [{ startSeq: seq, endSeq: currentEndSeq + i + 1 }],
          event: {
            type: "timeline",
            provider: "claude",
            item: { type: "assistant_message", text: `${prefix} + more` },
          },
          timestamp: new Date(ts.getTime() + 200),
        });
      } else if (bucket === 2) {
        const msgId = `steer-${i}`;
        tail.push({
          kind: "assistant_message",
          id: `t-steer-${i}`,
          messageId: msgId,
          text: `Pre ${i}`,
          timestamp: ts,
          timelineCursor: { epoch, seq, anchorSeq: seq },
        });
        head.push({
          kind: "assistant_message",
          id: `h-steer-${i}`,
          messageId: msgId,
          text: `Post ${i}`,
          timestamp: new Date(ts.getTime() + 100),
          timelineCursor: { epoch, seq: currentEndSeq + i + 2, anchorSeq: seq },
        });
        units.push({
          seq,
          seqEnd: currentEndSeq + i + 2,
          sourceSeqRanges: [
            { startSeq: seq, endSeq: seq + 1 },
            { startSeq: currentEndSeq + i + 1, endSeq: currentEndSeq + i + 2 },
          ],
          event: {
            type: "timeline",
            provider: "claude",
            item: { type: "assistant_message", messageId: msgId, text: `Pre ${i} + Post ${i}` },
          },
          timestamp: new Date(ts.getTime() + 200),
        });
      } else if (bucket === 3) {
        const prefix =
          i % 2 === 0
            ? `Think ${i}`
            : `Long reasoning prefix #${i} exceeding sixty-four characters to exercise thought prefix buckets`;
        tail.push({
          kind: "thought",
          id: `t-th-${i}`,
          text: prefix,
          timestamp: ts,
          status: "loading",
          timelineCursor: { epoch, seq, anchorSeq: seq },
        });
        units.push({
          seq,
          seqEnd: currentEndSeq + i + 1,
          sourceSeqRanges: [{ startSeq: seq, endSeq: currentEndSeq + i + 1 }],
          event: {
            type: "timeline",
            provider: "claude",
            item: { type: "reasoning", text: `${prefix} done` },
          },
          timestamp: new Date(ts.getTime() + 200),
        });
      } else {
        tail.push(createUserMessage({ id: `t-u-${i}`, text: `Prompt ${i}`, timestamp: ts }));
      }
    }

    const tailBefore = tail.slice();
    const headBefore = head.slice();
    const expected = baselineReconcileOverlappingProjectedStreamItems({
      tail,
      head,
      units,
      epoch,
      currentEndSeq,
    });
    const actual = reconcileOverlappingProjectedStreamItems({
      tail,
      head,
      units,
      epoch,
      currentEndSeq,
    });

    expect(tail).toEqual(tailBefore);
    expect(head).toEqual(headBefore);
    expect(actual.tail).toEqual(expected.tail);
    expect(actual.head).toEqual(expected.head);
    expect(actual.reconciledUnits).toEqual(expected.reconciledUnits);
  });

  it("preserves exact last-match precedence for duplicate assistant and reasoning items", () => {
    const epoch = "epoch-dups";
    const currentEndSeq = 100;
    const t0 = new Date(1_700_000_000_000);
    const longPrefix =
      "Shared long reasoning and assistant prefix that is comfortably longer than sixty-four bytes";

    const tail: StreamItem[] = [
      // Duplicate messageId items in tail (only the second is in range [20, 30])
      {
        kind: "assistant_message",
        id: "dup-msg-1",
        messageId: "dup-id",
        text: "first",
        timestamp: t0,
        timelineCursor: { epoch, seq: 5, anchorSeq: 5 },
      },
      {
        kind: "assistant_message",
        id: "dup-msg-2",
        messageId: "dup-id",
        text: "second",
        timestamp: t0,
        timelineCursor: { epoch, seq: 25, anchorSeq: 25 },
      },
      // MessageId match followed by a later assistant_message WITHOUT messageId whose text is a prefix
      {
        kind: "assistant_message",
        id: "has-id-earlier",
        messageId: "prefer-later-prefix",
        text: "unrelated",
        timestamp: t0,
        timelineCursor: { epoch, seq: 40, anchorSeq: 40 },
      },
      {
        kind: "assistant_message",
        id: "no-id-later",
        text: "Hel",
        timestamp: t0,
        timelineCursor: { epoch, seq: 45, anchorSeq: 45 },
      },
      // Duplicate thoughts (short, empty, and long)
      {
        kind: "thought",
        id: "th-short-1",
        text: "step",
        timestamp: t0,
        status: "loading",
        timelineCursor: { epoch, seq: 50, anchorSeq: 50 },
      },
      {
        kind: "thought",
        id: "th-short-2",
        text: "step",
        timestamp: t0,
        status: "loading",
        timelineCursor: { epoch, seq: 55, anchorSeq: 55 },
      },
      {
        kind: "thought",
        id: "th-long-1",
        text: longPrefix,
        timestamp: t0,
        status: "loading",
        timelineCursor: { epoch, seq: 60, anchorSeq: 60 },
      },
      {
        kind: "thought",
        id: "th-long-2",
        text: longPrefix,
        timestamp: t0,
        status: "loading",
        timelineCursor: { epoch, seq: 65, anchorSeq: 65 },
      },
    ];

    const head: StreamItem[] = [
      {
        kind: "assistant_message",
        id: "head-steer-dup",
        messageId: "dup-id",
        text: "live suffix",
        timestamp: t0,
        timelineCursor: { epoch, seq: 110, anchorSeq: 25 },
      },
    ];

    const units: TimelineUnit[] = [
      // 1. Steer bridge matches dup-msg-2 in tail and removes head-steer-dup in head
      {
        seq: 25,
        seqEnd: 112,
        sourceSeqRanges: [
          { startSeq: 20, endSeq: 30 },
          { startSeq: 105, endSeq: 112 },
        ],
        event: {
          type: "timeline",
          provider: "claude",
          item: { type: "assistant_message", messageId: "dup-id", text: "second + live" },
        },
        timestamp: new Date(t0.getTime() + 1000),
      },
      // 2. Truthy projectedMessageId must still pick later no-id-later because its text is a prefix
      {
        seq: 45,
        seqEnd: 120,
        sourceSeqRanges: [{ startSeq: 40, endSeq: 120 }],
        event: {
          type: "timeline",
          provider: "claude",
          item: {
            type: "assistant_message",
            messageId: "prefer-later-prefix",
            text: "Hello world",
          },
        },
        timestamp: new Date(t0.getTime() + 2000),
      },
      // 3. Follow-up unit updates the same slot now carrying messageId "prefer-later-prefix"
      {
        seq: 45,
        seqEnd: 125,
        sourceSeqRanges: [{ startSeq: 40, endSeq: 125 }],
        event: {
          type: "timeline",
          provider: "claude",
          item: {
            type: "assistant_message",
            messageId: "prefer-later-prefix",
            text: "Hello world!!!",
          },
        },
        timestamp: new Date(t0.getTime() + 3000),
      },
      // 4. Short thought matches the LAST "step" (th-short-2)
      {
        seq: 55,
        seqEnd: 130,
        sourceSeqRanges: [{ startSeq: 50, endSeq: 130 }],
        event: {
          type: "timeline",
          provider: "claude",
          item: { type: "reasoning", text: "step 2 completed" },
        },
        timestamp: new Date(t0.getTime() + 4000),
      },
      // 5. Subsequent short thought "step 1" must NOT match th-short-2 (now "step 2 completed"), so falls back to th-short-1
      {
        seq: 50,
        seqEnd: 131,
        sourceSeqRanges: [{ startSeq: 50, endSeq: 131 }],
        event: {
          type: "timeline",
          provider: "claude",
          item: { type: "reasoning", text: "step 1 completed" },
        },
        timestamp: new Date(t0.getTime() + 4500),
      },
      // 6. Long thought matches the LAST longPrefix (th-long-2)
      {
        seq: 65,
        seqEnd: 135,
        sourceSeqRanges: [{ startSeq: 60, endSeq: 135 }],
        event: {
          type: "timeline",
          provider: "claude",
          item: { type: "reasoning", text: `${longPrefix} -> final` },
        },
        timestamp: new Date(t0.getTime() + 5000),
      },
    ];

    const expected = baselineReconcileOverlappingProjectedStreamItems({
      tail,
      head,
      units,
      epoch,
      currentEndSeq,
    });
    const actual = reconcileOverlappingProjectedStreamItems({
      tail,
      head,
      units,
      epoch,
      currentEndSeq,
    });

    expect(actual.tail).toEqual(expected.tail);
    expect(actual.head).toEqual(expected.head);
    expect(actual.reconciledUnits).toEqual(expected.reconciledUnits);

    // No-op call preserves exact input array references
    const noop = reconcileOverlappingProjectedStreamItems({
      tail,
      head,
      units: [],
      epoch,
      currentEndSeq,
    });
    expect(noop.tail).toBe(tail);
    expect(noop.head).toBe(head);
  });
});

describe("retireForPage equivalence", () => {
  function baselineRetireForPage(input: {
    payload: { epoch: string; retirements?: TimelineRetirement[] };
    tail: StreamItem[];
    head: StreamItem[];
  }): { tail: StreamItem[]; head: StreamItem[] } {
    let tail = input.tail;
    let head = input.head;
    for (const retirement of input.payload.retirements ?? []) {
      const isRetired = (item: StreamItem) => {
        const position = item.timelineCursor;
        return (
          position?.epoch === input.payload.epoch &&
          position.anchorSeq >= retirement.retireFromSeq &&
          position.anchorSeq < retirement.seq
        );
      };
      const nextTail = tail.filter((item) => !isRetired(item));
      const nextHead = head.filter((item) => !isRetired(item));
      tail = nextTail.length === tail.length ? tail : nextTail;
      head = nextHead.length === head.length ? head : nextHead;
    }
    return { tail, head };
  }

  it("matches baseline on multi-retirement pages with overlapping, adjacent, unsorted, and empty ranges", () => {
    const epoch = "epoch-retire-multi";
    const tail: StreamItem[] = [];
    const head: StreamItem[] = [];

    for (let i = 0; i < 1_200; i += 1) {
      const seq = i * 2 + 1;
      const itemEpoch = i > 0 && i % 17 === 0 ? "other-epoch" : epoch;
      tail.push({
        kind: "assistant_message",
        id: `r-tail-${i}`,
        text: `Tail ${i}`,
        timestamp: new Date(1_700_000_000_000 + seq * 1000),
        ...(i > 0 && i % 23 === 0
          ? {}
          : { timelineCursor: { epoch: itemEpoch, seq: seq + 10, anchorSeq: seq } }),
      });
    }
    for (let i = 0; i < 120; i += 1) {
      const seq = 2_400 + i * 2 + 1;
      head.push({
        kind: "assistant_message",
        id: `r-head-${i}`,
        text: `Head ${i}`,
        timestamp: new Date(1_700_000_000_000 + seq * 1000),
        timelineCursor: { epoch, seq, anchorSeq: seq },
      });
    }

    const retirements: TimelineRetirement[] = [
      // Empty & inverted ranges (should be ignored)
      { retireFromSeq: 50, seq: 50 },
      { retireFromSeq: 90, seq: 80 },
      // Overlapping & adjacent ranges
      { retireFromSeq: 100, seq: 140 },
      { retireFromSeq: 120, seq: 160 },
      { retireFromSeq: 160, seq: 200 },
      // Exact boundary checks around anchorSeq 1 and 3
      { retireFromSeq: 1, seq: 3 },
      // Many disjoint unsorted ranges across tail and head
      ...Array.from({ length: 45 }, (_, idx) => ({
        retireFromSeq: 2_500 - idx * 50,
        seq: 2_500 - idx * 50 + 15,
      })),
    ];

    const expected = baselineRetireForPage({
      payload: { epoch, retirements },
      tail,
      head,
    });
    const actual = retireForPage({
      payload: { epoch, retirements },
      tail,
      head,
    });

    expect(actual).toEqual(expected);
    // Boundary check: anchorSeq === 1 retired, anchorSeq === 3 kept
    expect(actual.tail.some((item) => item.id === "r-tail-0")).toBe(false);
    expect(actual.tail.some((item) => item.id === "r-tail-1")).toBe(true);
  });

  it("preserves exact array identity when nothing is retired", () => {
    const epoch = "epoch-retire-noop";
    const tail: StreamItem[] = [
      {
        kind: "assistant_message",
        id: "t-1",
        text: "Keep",
        timestamp: new Date(1_700_000_000_000),
        timelineCursor: { epoch, seq: 10, anchorSeq: 10 },
      },
      {
        kind: "user_message",
        id: "t-local",
        text: "Local send without cursor",
        timestamp: new Date(1_700_000_001_000),
      },
    ];
    const head: StreamItem[] = [
      {
        kind: "assistant_message",
        id: "h-1",
        text: "Keep head",
        timestamp: new Date(1_700_000_002_000),
        timelineCursor: { epoch, seq: 20, anchorSeq: 20 },
      },
    ];

    const cases: Array<TimelineRetirement[] | undefined> = [
      undefined,
      [],
      [{ retireFromSeq: 10, seq: 10 }],
      [{ retireFromSeq: 11, seq: 20 }],
      [
        { retireFromSeq: 1, seq: 10 },
        { retireFromSeq: 11, seq: 20 },
        { retireFromSeq: 21, seq: 30 },
      ],
    ];

    for (const retirements of cases) {
      const res = retireForPage({ payload: { epoch, retirements }, tail, head });
      expect(res.tail).toBe(tail);
      expect(res.head).toBe(head);
    }

    const wrongEpoch = retireForPage({
      payload: { epoch: "other-epoch", retirements: [{ retireFromSeq: 0, seq: 100 }] },
      tail,
      head,
    });
    expect(wrongEpoch.tail).toBe(tail);
    expect(wrongEpoch.head).toBe(head);
  });
});
