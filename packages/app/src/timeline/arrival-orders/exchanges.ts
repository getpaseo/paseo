import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";

/** One thing the daemon does during a turn, in the order it does it. */
export type DaemonEvent =
  | { kind: "row"; says: string; turnId: string; item: AgentTimelineItem }
  | { kind: "turn_started"; says: string; turnId: string }
  | { kind: "turn_completed"; says: string; turnId: string };

export type RowKind = "prompt" | "thought" | "reply" | "tool" | "agent message";

/** One row as a person reads it. */
export interface ReadableRow {
  kind: RowKind;
  text: string;
}

export interface Exchange {
  name: string;
  events: DaemonEvent[];
  /** Written by hand: what the chat reads once the exchange is over. */
  expected: ReadableRow[];
}

// Every chunk ends in a space, so a word in a row always belongs to exactly one chunk.
function chunk(text: string): string {
  return `${text} `;
}

function prompt(turnId: string, text: string): DaemonEvent {
  return {
    kind: "row",
    says: `prompt "${text}"`,
    turnId,
    item: { type: "user_message", text, messageId: `prompt-${text}` },
  };
}

function starts(turnId: string): DaemonEvent {
  return { kind: "turn_started", says: "turn starts", turnId };
}

function ends(turnId: string): DaemonEvent {
  return { kind: "turn_completed", says: "turn ends", turnId };
}

function thinks(turnId: string, ...texts: string[]): DaemonEvent[] {
  return texts.map((text) => ({
    kind: "row",
    says: `thought chunk "${text}"`,
    turnId,
    item: { type: "reasoning", text: chunk(text) },
  }));
}

function replies(turnId: string, messageId: string | null, ...texts: string[]): DaemonEvent[] {
  return texts.map((text) => ({
    kind: "row",
    says: `reply chunk ${JSON.stringify(text)}`,
    turnId,
    item: {
      type: "assistant_message",
      text: text.trim() ? chunk(text) : text,
      ...(messageId ? { messageId } : {}),
    },
  }));
}

function runsTool(turnId: string, callId: string): DaemonEvent[] {
  const detail = { type: "read", filePath: `/repo/${callId}.ts` } as const;
  return [
    {
      kind: "row",
      says: `tool ${callId} starts`,
      turnId,
      item: { type: "tool_call", callId, name: "Read", status: "running", detail, error: null },
    },
    {
      kind: "row",
      says: `tool ${callId} finishes`,
      turnId,
      item: { type: "tool_call", callId, name: "Read", status: "completed", detail, error: null },
    },
  ];
}

function agentMessage(turnId: string, text: string): DaemonEvent {
  return {
    kind: "row",
    says: `agent message "${text}"`,
    turnId,
    item: {
      type: "tool_call",
      callId: `paseo-agent-message:${text}`,
      name: "agent_message",
      status: "completed",
      detail: { type: "plain_text", text },
      error: null,
      agentMessage: { event: "message", sender: { id: "agent-2", title: "Another agent" }, text },
    },
  };
}

const said = (kind: RowKind, ...words: string[]): ReadableRow => ({
  kind,
  text: words.map(chunk).join(""),
});
const asked = (text: string): ReadableRow => ({ kind: "prompt", text });
const ran = (callId: string): ReadableRow => ({ kind: "tool", text: `${callId} completed` });
const heard = (text: string): ReadableRow => ({ kind: "agent message", text });

function messageIds(withIds: boolean) {
  return {
    label: withIds ? "with message IDs" : "without message IDs",
    id: (name: string) => (withIds ? name : null),
  };
}

function conversation(withIds: boolean): Exchange[] {
  const { label, id } = messageIds(withIds);
  return [
    {
      name: `one reply, ${label}`,
      events: [
        prompt("t1", "go"),
        starts("t1"),
        ...replies("t1", id("m1"), "alpha", "beta", "gamma"),
        ends("t1"),
      ],
      expected: [asked("go"), said("reply", "alpha", "beta", "gamma")],
    },
    {
      name: `a thought then a reply, ${label}`,
      events: [
        prompt("t1", "go"),
        starts("t1"),
        ...thinks("t1", "hmm", "well"),
        ...replies("t1", id("m1"), "alpha", "beta", "gamma"),
        ends("t1"),
      ],
      expected: [
        asked("go"),
        said("thought", "hmm", "well"),
        said("reply", "alpha", "beta", "gamma"),
      ],
    },
    {
      name: `two replies around a tool call, ${label}`,
      events: [
        prompt("t1", "go"),
        starts("t1"),
        ...thinks("t1", "hmm"),
        ...replies("t1", id("m1"), "done", "alpha"),
        ...runsTool("t1", "lookup"),
        ...replies("t1", id("m2"), "done", "omega"),
        ends("t1"),
      ],
      expected: [
        asked("go"),
        said("thought", "hmm"),
        said("reply", "done", "alpha"),
        ran("lookup"),
        said("reply", "done", "omega"),
      ],
    },
    {
      name: `two turns with the same reply, ${label}`,
      events: [
        prompt("t1", "go"),
        starts("t1"),
        ...replies("t1", id("m1"), "all", "done"),
        ends("t1"),
        prompt("t2", "again"),
        starts("t2"),
        ...replies("t2", id("m2"), "all", "done"),
        ends("t2"),
      ],
      expected: [
        asked("go"),
        said("reply", "all", "done"),
        asked("again"),
        said("reply", "all", "done"),
      ],
    },
    {
      name: `a user message during a reply, ${label}`,
      events: [
        prompt("t1", "go"),
        starts("t1"),
        ...replies("t1", id("m1"), "alpha", "beta"),
        prompt("t1", "wait"),
        ...replies("t1", id("m1"), "gamma", "delta"),
        ends("t1"),
      ],
      expected: [
        asked("go"),
        said("reply", "alpha", "beta"),
        asked("wait"),
        said("reply", "gamma", "delta"),
      ],
    },
    {
      name: `an agent message during a reply, ${label}`,
      events: [
        prompt("t1", "go"),
        starts("t1"),
        ...replies("t1", id("m1"), "alpha", "beta"),
        agentMessage("t1", "report"),
        ...replies("t1", id("m1"), "gamma", "delta"),
        ends("t1"),
      ],
      expected: [
        asked("go"),
        said("reply", "alpha", "beta"),
        heard("report"),
        said("reply", "gamma", "delta"),
      ],
    },
  ];
}

/**
 * The shape one real daemon stored on 2026-12-26, with made-up text: an agent message opens the
 * turn, a second one lands inside a reply and is stored twice, both halves of that reply keep the
 * same message ID, and the last reply is only whitespace. The app never shows such a reply.
 */
const splitReply: Exchange = {
  name: "recorded: one message ID in two rows, then a whitespace-only reply",
  events: [
    agentMessage("t1", "first"),
    starts("t1"),
    ...thinks("t1", "hmm"),
    ...replies("t1", "m1", "alpha"),
    agentMessage("t1", "second"),
    agentMessage("t1", "second"),
    ...replies("t1", "m1", "beta", "gamma"),
    ...thinks("t1", "well"),
    ...replies("t1", "m2", "\n\n\n"),
    ends("t1"),
  ],
  expected: [
    heard("first"),
    said("thought", "hmm"),
    said("reply", "alpha"),
    heard("second"),
    said("reply", "beta", "gamma"),
    said("thought", "well"),
  ],
};

export const exchanges: Exchange[] = [...conversation(true), ...conversation(false), splitReply];
