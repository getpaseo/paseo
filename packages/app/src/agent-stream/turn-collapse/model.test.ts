import { createProviderImageMessageId } from "@getpaseo/protocol/timeline-turn";
import { describe, expect, it } from "vitest";
import type {
  PluginTimelineStreamItem,
  StreamItem,
  ThoughtItem,
  ToolCallItem,
} from "@/types/stream";
import { collapseTurns, type CollapseTurnsInput } from "./model";

const at = new Date("2026-01-01T00:00:00.000Z");

function user(id: string): StreamItem {
  return { kind: "user_message", id, text: id, timestamp: at };
}

function reply(id: string, text = id, messageId?: string): StreamItem {
  return {
    kind: "assistant_message",
    id,
    ...(messageId !== undefined ? { messageId } : {}),
    text,
    timestamp: at,
  };
}

function pluginReply(sourceId: string, part = "0", text = sourceId): PluginTimelineStreamItem {
  return {
    kind: "plugin",
    id: `math/${sourceId}/${part}`,
    source: reply(sourceId, text),
    timestamp: at,
    pluginId: "math",
    pluginItemId: `${sourceId}/${part}`,
    itemKind: "formula",
    version: 1,
    data: { text: "$$x^2$$" },
  };
}

function turnTrigger(
  id: string,
  name:
    | "heartbeat"
    | "agent_finished"
    | "agent_errored"
    | "agent_needs_permission"
    | "agent_closed",
): ToolCallItem {
  return {
    kind: "tool_call",
    id,
    timestamp: at,
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        callId: id,
        name,
        status: "completed",
        error: null,
        detail: {
          type: "plain_text",
          label: id,
          text: `${name}: ${id}`,
          icon: "bot",
        },
      },
    },
  };
}

function planTool(id: string, text = "1. Step one\n2. Step two"): ToolCallItem {
  return {
    kind: "tool_call",
    id,
    timestamp: at,
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        callId: id,
        name: "plan_approval",
        status: "completed",
        error: null,
        detail: { type: "plan", text },
      },
    },
  };
}

function notification(id: string, level: "info" | "warning" | "error", message = id): StreamItem {
  return {
    kind: "notification",
    sourceType: level === "error" ? "error" : "notification",
    id,
    level,
    message,
    timestamp: at,
  };
}

function compactionMarker(id: string): StreamItem {
  return {
    kind: "compaction",
    id,
    status: "completed",
    timestamp: at,
  };
}

function withTurnId<T extends StreamItem>(turnId: string, items: T[]): T[] {
  return items.map((item) => Object.assign({}, item, { turnId }));
}

function repeatSentence(seed: string, minLength: number): string {
  const sentence = `${seed} `;
  return sentence.repeat(Math.ceil(minLength / sentence.length)).slice(0, minLength);
}

function thought(id: string): ThoughtItem {
  return { kind: "thought", id, text: id, timestamp: at, status: "ready" };
}

function shell(id: string): ToolCallItem {
  return {
    kind: "tool_call",
    id,
    timestamp: at,
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        callId: id,
        name: "Bash",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "ls" },
      },
    },
  };
}

function collapse(tail: StreamItem[], options: Partial<CollapseTurnsInput> = {}) {
  return collapseTurns({
    tail,
    isLatestTurnOpen: false,
    expandedHostIds: new Set(),
    unfoldedCallIds: new Set(),
    getGroupedCalls: () => undefined,
    previousSummaryRowsByHostId: new Map(),
    ...options,
  });
}

const ids = (items: StreamItem[]) => items.map((item) => item.id);

describe("collapseTurns", () => {
  it("keeps every card of the final reply outside the folded turn", () => {
    const items = [
      user("prompt"),
      reply("acknowledgment"),
      shell("call"),
      pluginReply("final", "left"),
      pluginReply("final", "right"),
    ];
    const result = collapse(items);
    expect(ids(result.tail)).toEqual([
      "prompt",
      "turn-summary:final",
      "math/final/left",
      "math/final/right",
    ]);
    expect(result.disclosureKeyByFoldedMessageId.get("acknowledgment")).toBe("final");
    expect(result.disclosureKeyByFoldedMessageId.has("final")).toBe(false);
    const expanded = collapse(items, { expandedHostIds: new Set(["final"]) });
    expect(ids(expanded.tail)).toEqual([
      "prompt",
      "turn-summary:final",
      "acknowledgment",
      "call",
      "math/final/left",
      "math/final/right",
    ]);
    expect([...expanded.nestedItemIds]).toEqual(["acknowledgment", "call"]);
  });

  it("does not fold a zero-tool multi-reply turn behind an empty summary", () => {
    const pluginTurn = [user("prompt"), pluginReply("intermediate"), pluginReply("final")];
    const pluginResult = collapse(pluginTurn);
    expect(pluginResult.tail).toEqual(pluginTurn);
    expect(pluginResult.summaryRowsByHostId.size).toBe(0);

    const steeredZeroTool = [
      user("prompt"),
      reply("cef-analysis", repeatSentence("Detailed CEF architecture analysis.", 3390)),
      thought("t1"),
      reply("cef-followup", repeatSentence("Follow-up on cef-rs bindings.", 1078)),
    ];
    const steeredResult = collapse(steeredZeroTool);
    expect(steeredResult.tail).toEqual(steeredZeroTool);
    expect(steeredResult.summaryRowsByHostId.size).toBe(0);
  });

  it.each([undefined, thought("card"), shell("card")])(
    "does not treat a plugin row replacing %o as a reply",
    (source) => {
      const card = { ...pluginReply("card"), source };
      const items = [user("prompt"), shell("call"), card];
      expect(collapse(items).tail).toEqual(items);
      expect(collapse(items).summaryRowsByHostId.size).toBe(0);
    },
  );

  it("keeps a plugin-rendered reply and its work unfolded while the turn is open", () => {
    const items = [user("prompt"), shell("call"), pluginReply("final")];
    expect(collapse(items, { isLatestTurnOpen: true }).tail).toEqual(items);
  });

  // A mounted row renders again only when its item changes, so a turn whose work and open state
  // are unchanged keeps its summary row object across folds of the same history.
  it("keeps a summary row until its turn's work or open state changes", () => {
    const first = collapse([user("u1"), shell("c1"), reply("r1"), user("u2"), shell("c2")], {
      isLatestTurnOpen: true,
    });
    const closed = collapse(
      [user("u1"), shell("c1"), reply("r1"), user("u2"), shell("c2"), reply("r2")],
      { previousSummaryRowsByHostId: first.summaryRowsByHostId },
    );
    expect(closed.summaryRowsByHostId.get("r1")).toBe(first.summaryRowsByHostId.get("r1"));
    const moreWork = collapse(
      [user("u1"), shell("c1"), reply("r1"), user("u2"), shell("c2"), shell("c3"), reply("r2")],
      { previousSummaryRowsByHostId: closed.summaryRowsByHostId },
    );
    expect(moreWork.summaryRowsByHostId.get("r1")).toBe(closed.summaryRowsByHostId.get("r1"));
    expect(moreWork.summaryRowsByHostId.get("r2")).not.toBe(closed.summaryRowsByHostId.get("r2"));
    const opened = collapse(moreWork.tail, {
      previousSummaryRowsByHostId: moreWork.summaryRowsByHostId,
      expandedHostIds: new Set(["r1"]),
    });
    expect(opened.summaryRowsByHostId.get("r1")).not.toBe(moreWork.summaryRowsByHostId.get("r1"));
  });
  it("stands at its host's timeline position, taking a new row when that position lands", () => {
    const live = collapse([user("u1"), shell("c1"), reply("r1")]);
    expect(live.summaryRowsByHostId.get("r1")).not.toHaveProperty("timelineCursor");
    const cursor = { epoch: "epoch-1", seq: 7, anchorSeq: 7 };
    const placed = [{ ...user("u1"), timelineCursor: cursor }, shell("c1"), reply("r1")];
    const canonical = collapse(placed, { previousSummaryRowsByHostId: live.summaryRowsByHostId });
    expect(canonical.summaryRowsByHostId.get("r1")).not.toBe(live.summaryRowsByHostId.get("r1"));
    expect(canonical.summaryRowsByHostId.get("r1")?.timelineCursor).toEqual(cursor);
    const again = collapse(placed, { previousSummaryRowsByHostId: canonical.summaryRowsByHostId });
    expect(again.summaryRowsByHostId.get("r1")).toBe(canonical.summaryRowsByHostId.get("r1"));
  });
  it("maps hidden rows to their turn's host only while the turn is closed", () => {
    const result = collapse([user("u1"), shell("c1"), reply("final")]);
    expect(result.replacementRowIdByHiddenRowId.get("c1")).toBe("u1");
    const expanded = collapse([user("u1"), shell("c1"), reply("final")], {
      expandedHostIds: new Set(["final"]),
    });
    expect(expanded.replacementRowIdByHiddenRowId.size).toBe(0);
  });
  it("keeps lifecycle events and compaction recognizable beside a semantic action summary", () => {
    const create = shell("create");
    if (create.payload.source !== "agent") throw new Error("Expected agent tool");
    create.payload.data.name = "mcp__paseo__create_agent";
    create.payload.data.detail = { type: "unknown", input: { title: "Side fix" }, output: null };
    const finished = shell("finished");
    if (finished.payload.source !== "agent") throw new Error("Expected agent tool");
    finished.payload.data.name = "agent_finished";
    finished.payload.data.detail = {
      type: "plain_text",
      label: "PR helper",
      text: "Finished",
      icon: "bot",
    };
    const items: StreamItem[] = [
      user("u1"),
      create,
      finished,
      {
        kind: "compaction",
        id: "compaction",
        timestamp: at,
        status: "completed",
      } satisfies StreamItem,
      shell("bash"),
      reply("done"),
    ].map((item) => Object.assign(item, { turnId: "same-run" }));
    const result = collapse(items);
    expect(ids(result.tail)).toEqual([
      "u1",
      "turn-summary:turn:same-run:finished",
      "finished",
      "compaction",
      "turn-summary:turn:same-run",
      "done",
    ]);
    expect(result.summaryRowsByHostId.get("turn:same-run:finished")?.tools).toMatchObject({
      commandCount: 0,
      otherToolCount: 0,
      paseoActions: { "Created agent": 1 },
    });
    expect(result.summaryRowsByHostId.get("turn:same-run")?.tools).toMatchObject({
      commandCount: 1,
      otherToolCount: 0,
      paseoActions: {},
    });
  });

  it("keeps plugin cards that ask to stay visible outside the folded turn", () => {
    const card = (sourceId: string, keepVisible: boolean): StreamItem => ({
      kind: "plugin",
      id: `forms/${sourceId}`,
      source: shell(sourceId),
      timestamp: at,
      pluginId: "forms",
      pluginItemId: sourceId,
      itemKind: "question",
      version: 1,
      data: { prompt: "Pick a color" },
      ...(keepVisible ? { keepVisible } : {}),
    });
    const items = [
      user("u1"),
      card("answered", false),
      card("asked", true),
      shell("c1"),
      reply("done"),
    ];

    const folded = collapse(items);
    expect(ids(folded.tail)).toEqual(["u1", "turn-summary:done", "forms/asked", "done"]);
    expect(folded.replacementRowIdByHiddenRowId.has("forms/asked")).toBe(false);
    expect(folded.replacementRowIdByHiddenRowId.get("forms/answered")).toBe("u1");

    const expanded = collapse(items, { expandedHostIds: new Set(["done"]) });
    expect(ids(expanded.tail)).toEqual([
      "u1",
      "turn-summary:done",
      "forms/answered",
      "forms/asked",
      "c1",
      "done",
    ]);
    expect(expanded.nestedItemIds.has("forms/asked")).toBe(false);
    expect(expanded.nestedItemIds.has("forms/answered")).toBe(true);
  });

  it("keeps compaction and provider switches visible when a plugin replaces them", () => {
    const card = (source: StreamItem): StreamItem => ({ ...pluginReply(source.id), source });
    const compaction = card({
      kind: "compaction",
      id: "compaction",
      timestamp: at,
      status: "completed",
    });
    const providerSwitch = card({
      kind: "provider_switch",
      id: "switch",
      timestamp: at,
      fromProvider: "claude",
      toProvider: "codex",
    });
    const result = collapse([
      user("u1"),
      shell("bash"),
      compaction,
      reply("done"),
      providerSwitch,
      user("u2"),
      reply("next"),
    ]);
    expect(ids(result.tail)).toEqual([
      "u1",
      "turn-summary:done",
      compaction.id,
      "done",
      providerSwitch.id,
      "u2",
      "next",
    ]);
    expect(result.replacementRowIdByHiddenRowId.has(compaction.id)).toBe(false);
  });

  it("folds a finished turn's work into a summary row under its user message and keeps the reply", () => {
    const result = collapse([
      user("u1"),
      thought("t1"),
      reply("early"),
      shell("c1"),
      shell("c2"),
      reply("final"),
    ]);

    expect(ids(result.tail)).toEqual(["u1", "turn-summary:final", "final"]);
    expect(result.tail[1]).toEqual({
      kind: "turn_summary",
      id: "turn-summary:final",
      hostId: "final",
      timestamp: at,
      expanded: false,
      tools: expect.objectContaining({ commandCount: 2 }),
    });
    expect(result.summaryRowsByHostId.get("final")).toBe(result.tail[1]);
    expect(result.disclosureKeyByFoldedMessageId.get("early")).toBe("final");
  });

  it("shows an expanded turn's work as nested rows between the prompt and the reply", () => {
    const result = collapse([user("u1"), thought("t1"), shell("c1"), reply("final")], {
      expandedHostIds: new Set(["final"]),
    });

    expect(ids(result.tail)).toEqual(["u1", "turn-summary:final", "t1", "c1", "final"]);
    expect([...result.nestedItemIds]).toEqual(["t1", "c1"]);
    expect(result.summaryRowsByHostId.get("final")?.expanded).toBe(true);
  });

  it("leaves the latest turn alone while it is still producing output", () => {
    const tail = [user("u1"), shell("c1"), reply("r1"), user("u2"), shell("c2"), reply("r2")];

    const result = collapse(tail, { isLatestTurnOpen: true });

    expect(ids(result.tail)).toEqual(["u1", "turn-summary:r1", "r1", "u2", "c2", "r2"]);
    expect([...result.summaryRowsByHostId.keys()]).toEqual(["r1"]);
  });

  it("keeps rows after the reply, and turns with no work before the reply, as they are", () => {
    const result = collapse([
      user("u1"),
      shell("c1"),
      reply("r1"),
      shell("after"),
      user("u2"),
      reply("r2"),
    ]);

    expect(ids(result.tail)).toEqual(["u1", "turn-summary:r1", "r1", "after", "u2", "r2"]);
    expect([...result.summaryRowsByHostId.keys()]).toEqual(["r1"]);
  });

  it("does not fold a turn that only thought before its reply", () => {
    const tail = [user("u1"), thought("t1"), reply("r1")];

    const result = collapse(tail);

    expect(result.tail).toBe(tail);
    expect(result.summaryRowsByHostId.size).toBe(0);
  });

  it("folds a promptless finished turn with work and leaves a turn without a reply unfolded", () => {
    const tail = [shell("c0"), reply("r0"), user("u1"), shell("c1")];

    const result = collapse(tail);

    expect(ids(result.tail)).toEqual(["turn-summary:r0", "r0", "u1", "c1"]);
    expect([...result.summaryRowsByHostId.keys()]).toEqual(["r0"]);
  });

  it("keeps a completed response folded when a promptless canonical turn starts", () => {
    const first = [user("u1"), shell("c1"), reply("r1")].map((item) =>
      Object.assign(item, { turnId: "first" }),
    );
    const next = { ...shell("heartbeat"), turnId: "second" };
    const result = collapse([...first, next], { isLatestTurnOpen: true });
    expect(ids(result.tail)).toEqual(["u1", "turn-summary:turn:first", "r1", "heartbeat"]);
    expect(result.tail[1]).toMatchObject({ kind: "turn_summary", turnId: "first" });
  });

  it("splits steered user messages into separate visual turns when work is folded", () => {
    const tail = [user("prompt"), shell("work"), user("steer"), shell("more"), reply("done")];
    for (const item of tail) item.turnId = "same-turn";
    const result = collapse(tail);
    expect(ids(result.tail)).toEqual([
      "prompt",
      "work",
      "steer",
      "turn-summary:turn:same-turn",
      "done",
    ]);
    expect(result.disclosureKeyByFoldedMessageId.has("steer")).toBe(false);
  });

  it("reveals every raw call inside an expanded turn", () => {
    const calls = [shell("one"), shell("two")];
    const result = collapse([user("prompt"), calls[0]!, reply("done")], {
      expandedHostIds: new Set(["done"]),
      getGroupedCalls: (id) => (id === "one" ? calls : undefined),
    });
    expect(ids(result.tail)).toEqual(["prompt", "turn-summary:done", "one", "two", "done"]);
    expect([...result.nestedItemIds]).toEqual(["one", "two"]);
  });

  it("counts every call a tool-call group row stands for", () => {
    const group = [shell("c1"), shell("c2"), shell("c3")];
    const result = collapse([user("u1"), group[0]!, reply("final")], {
      getGroupedCalls: (itemId) => (itemId === "c1" ? group : undefined),
    });

    expect(result.summaryRowsByHostId.get("final")?.tools).toMatchObject({ commandCount: 3 });
  });

  it("reports the running turn and the calls inside it, and does not fold it", () => {
    const grouped = shell("g1");
    const result = collapse(
      [user("u1"), shell("c1"), reply("r1"), user("u2"), grouped, shell("g2")],
      {
        isLatestTurnOpen: true,
        getGroupedCalls: (id) => (id === "g1" ? [grouped, shell("g2")] : undefined),
      },
    );

    expect(result.liveTurn).toEqual({ segmentKey: "u2", callIds: ["g1", "g2"] });
    expect(ids(result.tail)).toEqual(["u1", "turn-summary:r1", "r1", "u2", "g1", "g2"]);
    expect(collapse([user("u1"), shell("c1"), reply("r1")]).liveTurn).toBeNull();
  });

  it("folds the prior visual turn and tracks the steered prompt as a distinct live segment", () => {
    const beforeSteer = [user("u1"), shell("c1"), reply("a1")];
    for (const item of beforeSteer) item.turnId = "turn-1";
    expect(collapse(beforeSteer, { isLatestTurnOpen: true }).liveTurn).toEqual({
      segmentKey: "u1",
      callIds: ["c1"],
    });

    const afterSteer = [...beforeSteer, user("u2"), shell("c2")];
    for (const item of afterSteer) item.turnId = "turn-1";

    const result = collapse(afterSteer, { isLatestTurnOpen: true });

    expect(ids(result.tail)).toEqual(["u1", "turn-summary:turn:turn-1:a1", "a1", "u2", "c2"]);
    expect(result.liveTurn).toEqual({ segmentKey: "u2", callIds: ["c2"] });
    expect(result.nestedItemIds.size).toBe(0);

    // Preserving the earlier visual segment's open call ID keeps segment 1 unfolded across
    // steering and later prompt arrival, without preventing segment 2 from folding on finish.
    const keptOpen = collapse(afterSteer, {
      isLatestTurnOpen: true,
      unfoldedCallIds: new Set(["c1"]),
    });
    expect(ids(keptOpen.tail)).toEqual(["u1", "c1", "a1", "u2", "c2"]);
    expect(keptOpen.summaryRowsByHostId.size).toBe(0);
    expect(keptOpen.liveTurn).toEqual({ segmentKey: "u2", callIds: ["c2"] });

    // Starting promptless, steering, then prepending the original prompt keeps segment 1 unfolded
    // while segment 2 folds normally once the runtime turn finishes.
    const promptlessSteered = [
      { ...shell("c1"), turnId: "turn-1" },
      { ...reply("a1"), turnId: "turn-1" },
      { ...user("u2"), turnId: "turn-1" },
      { ...shell("c2"), turnId: "turn-1" },
      { ...reply("a2"), turnId: "turn-1" },
    ];
    const unfoldedByCallId = new Set(["c1"]);
    const beforePromptLoad = collapse(promptlessSteered, {
      hasOlderHistory: true,
      unfoldedCallIds: unfoldedByCallId,
    });
    expect(ids(beforePromptLoad.tail)).toEqual([
      "c1",
      "a1",
      "u2",
      "turn-summary:turn:turn-1",
      "a2",
    ]);

    const afterPromptLoad = collapse(
      [
        { ...user("u1"), turnId: "turn-1" },
        { ...shell("c0"), turnId: "turn-1" },
        ...promptlessSteered,
      ],
      { hasOlderHistory: false, unfoldedCallIds: unfoldedByCallId },
    );
    expect(ids(afterPromptLoad.tail)).toEqual([
      "u1",
      "c0",
      "c1",
      "a1",
      "u2",
      "turn-summary:turn:turn-1",
      "a2",
    ]);
  });

  it("leaves a finished turn as it ran when one of its calls is listed in unfoldedCallIds", () => {
    const tail = [user("u1"), shell("c1"), reply("r1"), user("u2"), shell("c2"), reply("r2")];

    const result = collapse(tail, { unfoldedCallIds: new Set(["c2"]) });

    expect(ids(result.tail)).toEqual(["u1", "turn-summary:r1", "r1", "u2", "c2", "r2"]);
    expect([...result.summaryRowsByHostId.keys()]).toEqual(["r1"]);
  });

  it("folds a finished promptless split turn with a stable ID and marks it partial only when hasOlderHistory is true", () => {
    const splitTail = [
      { ...shell("c1"), turnId: "t1" },
      { ...shell("c2"), turnId: "t1" },
      { ...reply("r1"), turnId: "t1" },
    ];

    const partial = collapse(splitTail, { hasOlderHistory: true });
    expect(ids(partial.tail)).toEqual(["turn-summary:turn:t1", "r1"]);
    expect(partial.tail[0]).toMatchObject({
      kind: "turn_summary",
      id: "turn-summary:turn:t1",
      hostId: "turn:t1",
      isPartial: true,
      expanded: false,
      tools: expect.objectContaining({ commandCount: 2 }),
    });

    // Opening the split turn stays open when older rows and the prompt arrive.
    const expandedSplit = collapse(splitTail, {
      hasOlderHistory: true,
      expandedHostIds: new Set(["turn:t1"]),
    });
    expect(expandedSplit.tail[0]).toMatchObject({
      id: "turn-summary:turn:t1",
      hostId: "turn:t1",
      expanded: true,
      isPartial: true,
    });

    const fullTail = [
      { ...user("u1"), turnId: "t1" },
      { ...shell("c0"), turnId: "t1" },
      ...splitTail,
    ];
    const expandedAfterLoad = collapse(fullTail, {
      hasOlderHistory: true,
      expandedHostIds: new Set(["turn:t1"]),
    });
    expect(ids(expandedAfterLoad.tail)).toEqual([
      "u1",
      "turn-summary:turn:t1",
      "c0",
      "c1",
      "c2",
      "r1",
    ]);
    expect(expandedAfterLoad.tail[1]).toMatchObject({
      id: "turn-summary:turn:t1",
      hostId: "turn:t1",
      expanded: true,
      tools: expect.objectContaining({ commandCount: 3 }),
    });
    expect(expandedAfterLoad.tail[1]).not.toHaveProperty("isPartial");

    // Without older history, a promptless turn is not marked partial.
    const noOlder = collapse(splitTail, { hasOlderHistory: false });
    expect(noOlder.tail[0]).toMatchObject({ id: "turn-summary:turn:t1" });
    expect(noOlder.tail[0]).not.toHaveProperty("isPartial");
  });

  it("keeps disclosure identity stable across older page loads when turnId is absent", () => {
    const splitTail = [shell("c1"), reply("r1")];
    const before = collapse(splitTail, {
      hasOlderHistory: true,
      expandedHostIds: new Set(["r1"]),
    });
    expect(before.tail[0]).toMatchObject({
      kind: "turn_summary",
      id: "turn-summary:r1",
      hostId: "r1",
      expanded: true,
      isPartial: true,
    });

    const after = collapse([user("u1"), shell("c0"), ...splitTail], {
      hasOlderHistory: false,
      expandedHostIds: new Set(["r1"]),
    });
    expect(ids(after.tail)).toEqual(["u1", "turn-summary:r1", "c0", "c1", "r1"]);
    expect(after.tail[1]).toMatchObject({
      kind: "turn_summary",
      id: "turn-summary:r1",
      hostId: "r1",
      expanded: true,
    });
    expect(after.tail[1]).not.toHaveProperty("isPartial");
  });

  it("keeps a promptless turn's first work row inside its summary when an earlier turn prepends", () => {
    const singleCallBefore = [
      { ...shell("b1"), turnId: "turn-b" },
      { ...reply("rb"), turnId: "turn-b" },
    ];
    const expandedBefore = collapse(singleCallBefore, {
      hasOlderHistory: true,
      expandedHostIds: new Set(["turn:turn-b"]),
    });
    expect(ids(expandedBefore.tail)).toEqual(["turn-summary:turn:turn-b", "b1", "rb"]);

    // Prepending an earlier turn's reply changes turnId without a prompt row for turn-b.
    const singleCallAfter = [{ ...reply("ra"), turnId: "turn-a" }, ...singleCallBefore];
    const expandedAfter = collapse(singleCallAfter, {
      hasOlderHistory: true,
      expandedHostIds: new Set(["turn:turn-b"]),
    });
    expect(ids(expandedAfter.tail)).toEqual(["ra", "turn-summary:turn:turn-b", "b1", "rb"]);
    expect(expandedAfter.tail[1]).toMatchObject({
      kind: "turn_summary",
      id: "turn-summary:turn:turn-b",
      hostId: "turn:turn-b",
      expanded: true,
      tools: expect.objectContaining({ commandCount: 1 }),
    });
    expect(expandedAfter.tail[1]).not.toHaveProperty("isPartial");

    // Multiple calls after the boundary are all included in the summary count and stay folded.
    const multiCallAfter = [
      { ...reply("ra"), turnId: "turn-a" },
      { ...shell("b1"), turnId: "turn-b" },
      { ...shell("b2"), turnId: "turn-b" },
      { ...reply("rb"), turnId: "turn-b" },
    ];
    const foldedMulti = collapse(multiCallAfter, { hasOlderHistory: true });
    expect(ids(foldedMulti.tail)).toEqual(["ra", "turn-summary:turn:turn-b", "rb"]);
    expect(foldedMulti.tail[1]).toMatchObject({
      kind: "turn_summary",
      id: "turn-summary:turn:turn-b",
      tools: expect.objectContaining({ commandCount: 2 }),
    });
    expect(foldedMulti.replacementRowIdByHiddenRowId.get("b1")).toBe("turn-summary:turn:turn-b");
    expect(foldedMulti.disclosureKeyByFoldedMessageId.get("b1")).toBe("turn:turn-b");
  });

  it("keeps the full report visible across a heartbeat, steered agent_finished, and back-to-back addendum", () => {
    const reportText = [
      "## Prepared Workflows & Diff Proof",
      repeatSentence("Verified workflow templates and diff coverage across hosts.", 2600),
      "## Runtime Findings",
      repeatSentence("Confirmed blocker reproduction and queue ordering conditions.", 2800),
    ].join("\n\n");
    const addendumText =
      "*(Settlement notification for child-1 arrived — matches the summary reported above; waiting on your call.)*";

    const items = withTurnId("acp:run-1", [
      turnTrigger("hb-177", "heartbeat"),
      shell("t-178"),
      shell("t-179"),
      thought("r-180"),
      shell("t-181"),
      turnTrigger("af-195", "agent_finished"),
      thought("r-197"),
      reply("step-64", reportText, "step-64"),
      reply("step-66", addendumText, "step-66"),
    ]);

    const result = collapse(items);
    expect(ids(result.tail)).toEqual([
      "hb-177",
      "turn-summary:turn:acp:run-1",
      "af-195",
      "r-197",
      "step-64",
      "step-66",
    ]);
    expect(result.summaryRowsByHostId.get("turn:acp:run-1")?.tools).toMatchObject({
      commandCount: 3,
    });
    expect(result.disclosureKeyByFoldedMessageId.has("step-64")).toBe(false);
    expect(result.disclosureKeyByFoldedMessageId.has("step-66")).toBe(false);

    const expanded = collapse(items, { expandedHostIds: new Set(["turn:acp:run-1"]) });
    expect(ids(expanded.tail)).toEqual([
      "hb-177",
      "turn-summary:turn:acp:run-1",
      "t-178",
      "t-179",
      "r-180",
      "t-181",
      "af-195",
      "r-197",
      "step-64",
      "step-66",
    ]);
    expect([...expanded.nestedItemIds]).toEqual(["t-178", "t-179", "r-180", "t-181"]);
  });

  it("ignores whitespace-only and synthetic tool-image assistant messages as reply anchors (Rule 1)", () => {
    const toolImageId = createProviderImageMessageId("read-img", 0)!;
    const withToolImage = [
      user("u1"),
      shell("c1"),
      reply("real-reply", repeatSentence("Found the root cause in the layout pass.", 440)),
      shell("read-img"),
      reply(toolImageId, "![Image](file:///tmp/shot.png)", toolImageId),
    ];
    const imageResult = collapse(withToolImage);
    expect(ids(imageResult.tail)).toEqual([
      "u1",
      "turn-summary:real-reply",
      "real-reply",
      "read-img",
      toolImageId,
    ]);

    const withBlankTrailing = [
      user("u2"),
      shell("c2"),
      reply("real-reply-2", repeatSentence("Checked the daemon log.", 206)),
      shell("c3"),
      reply("blank-step", "\n\n   \n"),
      shell("c4"),
    ];
    const blankResult = collapse(withBlankTrailing);
    expect(ids(blankResult.tail)).toEqual([
      "u2",
      "turn-summary:real-reply-2",
      "real-reply-2",
      "c3",
      "blank-step",
      "c4",
    ]);

    // Only non-replies in a turn: nothing folds.
    const onlyNonReplies = [user("u3"), shell("c5"), reply("blank", "\n\n")];
    expect(collapse(onlyNonReplies).tail).toEqual(onlyNonReplies);
    expect(collapse(onlyNonReplies).summaryRowsByHostId.size).toBe(0);
  });

  it("keeps contiguous multi-card plugin replies intact when an earlier reply is kept", () => {
    const longFormulaSummary = repeatSentence("Derived the closed-form solution cleanly.", 450);
    const items = withTurnId("t-plugin", [
      user("u1"),
      shell("c1"),
      pluginReply("early", "left", longFormulaSummary),
      pluginReply("early", "right", longFormulaSummary),
      shell("c2"),
      pluginReply("final", "only", "Saved the derivation to notes."),
    ]);

    const result = collapse(items);
    expect(ids(result.tail)).toEqual([
      "u1",
      "turn-summary:turn:t-plugin:early",
      "math/early/left",
      "math/early/right",
      "turn-summary:turn:t-plugin",
      "math/final/only",
    ]);
  });

  it("handles back-to-back replies with no tools between them (Rule 3)", () => {
    // Separated only by a thinking block
    const thoughtSeparated = [
      user("u1"),
      shell("c1"),
      reply("report", repeatSentence("Status report across all active tracks.", 2488)),
      thought("t-bg"),
      reply("note", "*(Background PR check finished — no additional blockers found.)*"),
    ];
    expect(ids(collapse(thoughtSeparated).tail)).toEqual([
      "u1",
      "turn-summary:report",
      "report",
      "t-bg",
      "note",
    ]);

    // Short clean check followed by shorter addendum
    const shortCheck = [
      user("u2"),
      shell("c2"),
      reply("check", repeatSentence("All four monitor checks passed cleanly.", 204)),
      reply("bg", "(Monitor run 3/4 completed with zero regressions detected.)"),
    ];
    expect(ids(collapse(shortCheck).tail)).toEqual(["u2", "turn-summary:check", "check", "bg"]);

    // Direction B7: short progress line before longer delivery stays folded when tools ran earlier
    const progressLine = [
      user("u3"),
      shell("c3"),
      reply("progress", "Copying now (88% done)..."),
      reply("delivery", repeatSentence("Finished copying all artifacts to the target.", 282)),
    ];
    expect(ids(collapse(progressLine).tail)).toEqual(["u3", "turn-summary:delivery", "delivery"]);

    // Direction B8: aborted partial retry prefix before full reply stays folded
    const abortedPrefix = [
      user("u4"),
      shell("c4"),
      reply("partial", "That gap hits hard. From a"),
      reply("full", repeatSentence("That gap hits hard. From a systems standpoint,", 811)),
    ];
    expect(ids(collapse(abortedPrefix).tail)).toEqual(["u4", "turn-summary:full", "full"]);

    // Grouped [tool, thought] whose host item is kind "thought" still counts as tool work between replies
    const groupedToolHost = thought("t-host");
    const groupedCall = shell("hidden-shell");
    const withGroupedHost = [
      user("u5"),
      shell("c5"),
      reply("short-before-group", "Checking the failing spec now."),
      groupedToolHost,
      reply("final-after-group", "Fixed."),
    ];
    const groupedResult = collapse(withGroupedHost, {
      getGroupedCalls: (id) => (id === "t-host" ? [groupedCall, groupedToolHost] : undefined),
    });
    expect(ids(groupedResult.tail)).toEqual([
      "u5",
      "turn-summary:final-after-group",
      "final-after-group",
    ]);
  });

  it("keeps a substantive reply before a housekeeping tool and folds each stretch independently (Rule 5)", () => {
    const mainReply = repeatSentence("Here is the full analysis and updated work list.", 2036);
    const items = withTurnId("t-housekeeping", [
      user("u1"),
      shell("c1"),
      reply("r1", mainReply),
      shell("c2"),
      thought("t1"),
      reply("r2", "The plan file now records the dropped rewrite and the short work list above."),
    ]);

    const collapsed = collapse(items);
    expect(ids(collapsed.tail)).toEqual([
      "u1",
      "turn-summary:turn:t-housekeeping:r1",
      "r1",
      "turn-summary:turn:t-housekeeping",
      "r2",
    ]);
    expect(collapsed.summaryRowsByHostId.get("turn:t-housekeeping:r1")?.tools).toMatchObject({
      commandCount: 1,
    });
    expect(collapsed.summaryRowsByHostId.get("turn:t-housekeeping")?.tools).toMatchObject({
      commandCount: 1,
    });
    // Reading anchor replacement for the second stretch points at its own summary row, not u1.
    expect(collapsed.replacementRowIdByHiddenRowId.get("c1")).toBe("u1");
    expect(collapsed.replacementRowIdByHiddenRowId.get("c2")).toBe(
      "turn-summary:turn:t-housekeeping",
    );

    // Expand only the first stretch
    const expandFirst = collapse(items, { expandedHostIds: new Set(["turn:t-housekeeping:r1"]) });
    expect(ids(expandFirst.tail)).toEqual([
      "u1",
      "turn-summary:turn:t-housekeeping:r1",
      "c1",
      "r1",
      "turn-summary:turn:t-housekeeping",
      "r2",
    ]);
    expect([...expandFirst.nestedItemIds]).toEqual(["c1"]);

    // Expand only the second stretch
    const expandSecond = collapse(items, { expandedHostIds: new Set(["turn:t-housekeeping"]) });
    expect(ids(expandSecond.tail)).toEqual([
      "u1",
      "turn-summary:turn:t-housekeeping:r1",
      "r1",
      "turn-summary:turn:t-housekeeping",
      "c2",
      "t1",
      "r2",
    ]);
    expect([...expandSecond.nestedItemIds]).toEqual(["c2", "t1"]);
  });

  it("recognizes every substantive Markdown/paragraph criterion and keeps non-substantive narration folded", () => {
    const checkKept = (text: string) => {
      const result = collapse([
        user("u1"),
        shell("c1"),
        reply("r1", text),
        shell("c2"),
        reply("r2", "Done."),
      ]);
      return ids(result.tail).includes("r1");
    };

    // Kept: >= 400 chars
    expect(checkKept(repeatSentence("Detailed explanation.", 400))).toBe(true);
    // Kept: >= 250 chars with >= 2 paragraphs
    expect(
      checkKept(
        `${repeatSentence("First paragraph detail.", 130)}\n\n${repeatSentence("Second paragraph detail.", 130)}`,
      ),
    ).toBe(true);
    // Folded: 2 paragraphs but < 250 chars
    expect(checkKept("Checking the first module.\n\nMoving to the second module.")).toBe(false);
    // Folded: 375 chars single paragraph without structure (intermediate narration)
    expect(checkKept(repeatSentence("Checking the build log for errors.", 375))).toBe(false);
    // Kept: Markdown heading
    expect(checkKept("## Summary\nAll checks passed.")).toBe(true);
    // Kept: Code fence
    expect(checkKept("Run:\n```sh\nnpm test\n```")).toBe(true);
    // Kept: Markdown table divider
    expect(checkKept("| Metric | Value |\n| --- | --- |\n| Pass | 100% |")).toBe(true);
    // Kept: >= 2 list items
    expect(checkKept("- Fixed timeout\n- Added regression test")).toBe(true);
    // Folded: single list item (< 250 chars)
    expect(checkKept("- Checking one file next")).toBe(false);
  });

  it("keeps Direction B intermediate checkpoints dwarfed by a much larger final report collapsed", () => {
    const items = [
      user("u1"),
      shell("c1"),
      reply("checkpoint-1", repeatSentence("QA pass 1 checked 4 routes.", 650)),
      shell("c2"),
      reply("checkpoint-2", repeatSentence("Benchmark checkpoint intermediate results.", 1320)),
      shell("c3"),
      reply("final-verdict", repeatSentence("Complete QA report and PASS verdict.", 9234)),
    ];

    const result = collapse(items);
    expect(ids(result.tail)).toEqual(["u1", "turn-summary:final-verdict", "final-verdict"]);
    expect(result.disclosureKeyByFoldedMessageId.get("checkpoint-1")).toBe("final-verdict");
    expect(result.disclosureKeyByFoldedMessageId.get("checkpoint-2")).toBe("final-verdict");
  });

  it("keeps multi-reply turns ending in a trailing tool call readable (Direction A14)", () => {
    const items = [
      user("u1"),
      shell("c1"),
      reply("findings", repeatSentence("Root cause confirmed across three services.", 1200)),
      shell("c2"),
      reply("narration", "Running verification check..."),
      shell("trailing-bash"),
    ];

    const result = collapse(items);
    expect(ids(result.tail)).toEqual([
      "u1",
      "turn-summary:findings",
      "findings",
      "turn-summary:narration",
      "narration",
      "trailing-bash",
    ]);
  });

  it("resets supersession scope on steered triggers without jumping summaries above them, and does not reset on compaction (Rule 4)", () => {
    // Steered agent_finished resets scope: 788-char reply is NOT dwarfed by unrelated 7,292-char reply.
    // Also, agent_finished starts the stretch before c2, so the second summary renders BELOW agent_finished.
    const steered = withTurnId("t-steer", [
      user("u1"),
      shell("c1"),
      reply("bundle-answer", repeatSentence("Bundle ID answer for the iOS app.", 788)),
      turnTrigger("af-1", "agent_finished"),
      shell("c2"),
      reply("bun-report", repeatSentence("Unrelated Bun AOT report from child.", 7292)),
    ]);
    const steeredResult = collapse(steered);
    expect(ids(steeredResult.tail)).toEqual([
      "u1",
      "turn-summary:turn:t-steer:bundle-answer",
      "bundle-answer",
      "af-1",
      "turn-summary:turn:t-steer",
      "bun-report",
    ]);

    // A reply >= 200 chars finished right before a steered trigger with no tools after it stays visible,
    // while a short wait line followed by tools before agent_finished (Direction B6) stays folded.
    const preTrigger = withTurnId("t-pre", [
      user("u1"),
      shell("c0"),
      reply("wait-line", "Waiting for GitHub metadata before proceeding..."),
      shell("c1"),
      reply("clean-pre-trigger", repeatSentence("Verified the local diff is clean.", 210)),
      turnTrigger("hb-next", "heartbeat"),
      shell("c2"),
      reply("post-trigger", repeatSentence("Heartbeat audit completed.", 1200)),
    ]);
    expect(ids(collapse(preTrigger).tail)).toEqual([
      "u1",
      "turn-summary:turn:t-pre:clean-pre-trigger",
      "clean-pre-trigger",
      "hb-next",
      "turn-summary:turn:t-pre",
      "post-trigger",
    ]);

    // Compaction does NOT reset supersession scope (Direction B2): both short narration and a
    // smaller checkpoint before compaction stay folded before a much larger final report.
    const compacted = withTurnId("t-compact", [
      user("u1"),
      shell("c1"),
      reply("before-compact-short", "Now the rest of the app code."),
      compactionMarker("cmp-1"),
      shell("c2"),
      reply("before-compact-mid", repeatSentence("Intermediate checkpoint before wrap-up.", 500)),
      compactionMarker("cmp-2"),
      shell("c3"),
      reply("final", repeatSentence("Final consolidated implementation summary.", 4000)),
    ]);
    expect(ids(collapse(compacted).tail)).toEqual([
      "u1",
      "turn-summary:turn:t-compact",
      "cmp-1",
      "cmp-2",
      "final",
    ]);
  });

  it("keeps error/warning notifications and plan tool calls visible inside folded stretches without creating empty summaries", () => {
    const items = [
      user("u1"),
      shell("c1"),
      notification("err-1", "error", "Rate limit hit"),
      notification("warn-1", "warning", "Fallback model used"),
      notification("info-1", "info", "Background sync"),
      planTool("plan-1"),
      reply("done", "Finished."),
    ];

    const result = collapse(items);
    expect(ids(result.tail)).toEqual([
      "u1",
      "turn-summary:done",
      "err-1",
      "warn-1",
      "plan-1",
      "done",
    ]);
    expect(result.summaryRowsByHostId.get("done")?.tools).toMatchObject({
      commandCount: 1,
      otherToolCount: 0,
    });
    expect(result.disclosureKeyByFoldedMessageId.get("info-1")).toBe("done");
    expect(result.disclosureKeyByFoldedMessageId.has("err-1")).toBe(false);
    expect(result.disclosureKeyByFoldedMessageId.has("plan-1")).toBe(false);

    // A turn with ONLY a plan tool call and error notification has zero foldable tools -> no summary.
    const onlyVisible = [
      user("u2"),
      planTool("plan-2"),
      notification("err-2", "error"),
      reply("r2"),
    ];
    const onlyVisibleResult = collapse(onlyVisible);
    expect(onlyVisibleResult.tail).toEqual(onlyVisible);
    expect(onlyVisibleResult.summaryRowsByHostId.size).toBe(0);
  });

  it("preserves #15066 disclosure stability and leading-only isPartial across multi-stretch turns", () => {
    const r1 = reply("r1", repeatSentence("First complete answer.", 500));
    const r2 = reply("r2", repeatSentence("Second follow-up answer.", 500));

    // Page 1 loaded only the second stretch of turn t1
    const page1 = withTurnId("t1", [shell("c2"), r2]);
    const collapsedPage1 = collapse(page1, {
      hasOlderHistory: true,
      expandedHostIds: new Set(["turn:t1"]),
    });
    expect(ids(collapsedPage1.tail)).toEqual(["turn-summary:turn:t1", "c2", "r2"]);
    expect(collapsedPage1.tail[0]).toMatchObject({
      hostId: "turn:t1",
      expanded: true,
      isPartial: true,
    });

    // Page 2 prepends the first stretch (still promptless, hasOlderHistory: true)
    const page2 = withTurnId("t1", [shell("c1"), r1, shell("c2"), r2]);
    const collapsedPage2 = collapse(page2, {
      hasOlderHistory: true,
      expandedHostIds: new Set(["turn:t1"]),
    });
    expect(ids(collapsedPage2.tail)).toEqual([
      "turn-summary:turn:t1:r1",
      "r1",
      "turn-summary:turn:t1",
      "c2",
      "r2",
    ]);
    // Only the first leading summary is partial; the second stretch keeps its turn:t1 key and stays open.
    expect(collapsedPage2.tail[0]).toMatchObject({
      hostId: "turn:t1:r1",
      expanded: false,
      isPartial: true,
    });
    expect(collapsedPage2.tail[2]).toMatchObject({
      hostId: "turn:t1",
      expanded: true,
    });
    expect(collapsedPage2.tail[2]).not.toHaveProperty("isPartial");

    // Page 3 prepends the user prompt (hasOlderHistory: false); both keys remain stable and non-partial.
    const page3 = withTurnId("t1", [user("u1"), shell("c0"), shell("c1"), r1, shell("c2"), r2]);
    const collapsedPage3 = collapse(page3, {
      hasOlderHistory: false,
      expandedHostIds: new Set(["turn:t1:r1", "turn:t1"]),
    });
    expect(ids(collapsedPage3.tail)).toEqual([
      "u1",
      "turn-summary:turn:t1:r1",
      "c0",
      "c1",
      "r1",
      "turn-summary:turn:t1",
      "c2",
      "r2",
    ]);
    expect(collapsedPage3.tail[1]).not.toHaveProperty("isPartial");
    expect(collapsedPage3.tail[5]).not.toHaveProperty("isPartial");

    // Promptless page starting directly on a kept reply: bounded second stretch is NOT partial.
    const boundedSecond = withTurnId("t1", [r1, shell("c2"), r2]);
    const boundedResult = collapse(boundedSecond, { hasOlderHistory: true });
    expect(ids(boundedResult.tail)).toEqual(["r1", "turn-summary:turn:t1", "r2"]);
    expect(boundedResult.tail[1]).not.toHaveProperty("isPartial");
  });

  it("preserves the first fragment when an interleaved steered trigger splits one assistant messageId", () => {
    const items = withTurnId("t-split", [
      user("u1"),
      shell("c1"),
      reply("m1", "The audit chec", "m1"),
      turnTrigger("af-1", "agent_finished"),
      reply("m1:segment:2", "ks passed.", "m1"),
    ]);

    const result = collapse(items);
    expect(ids(result.tail)).toEqual([
      "u1",
      "turn-summary:turn:t-split",
      "m1",
      "af-1",
      "m1:segment:2",
    ]);
    expect(result.disclosureKeyByFoldedMessageId.has("m1")).toBe(false);
    expect(result.disclosureKeyByFoldedMessageId.has("m1:segment:2")).toBe(false);
  });

  it("keeps a thought-only prefix before a steered trigger flat so post-trigger tools do not jump above it", () => {
    const items = withTurnId("t-thought-trigger", [
      user("u1"),
      thought("t1"),
      turnTrigger("af-1", "agent_finished"),
      shell("c1"),
      reply("final", "Done."),
    ]);

    const collapsed = collapse(items);
    expect(ids(collapsed.tail)).toEqual([
      "u1",
      "t1",
      "af-1",
      "turn-summary:turn:t-thought-trigger",
      "final",
    ]);
    expect(collapsed.summaryRowsByHostId.get("turn:t-thought-trigger")?.tools).toMatchObject({
      commandCount: 1,
      thoughtCount: 0,
    });

    const expanded = collapse(items, { expandedHostIds: new Set(["turn:t-thought-trigger"]) });
    expect(ids(expanded.tail)).toEqual([
      "u1",
      "t1",
      "af-1",
      "turn-summary:turn:t-thought-trigger",
      "c1",
      "final",
    ]);
    expect([...expanded.nestedItemIds]).toEqual(["c1"]);
  });
});
