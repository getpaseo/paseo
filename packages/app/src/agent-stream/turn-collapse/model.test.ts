import { describe, expect, it } from "vitest";
import type { PluginTimelineStreamItem, StreamItem, ToolCallItem } from "@/types/stream";
import { collapseTurns, type CollapseTurnsInput } from "./model";

const at = new Date("2026-01-01T00:00:00.000Z");

function user(id: string): StreamItem {
  return { kind: "user_message", id, text: id, timestamp: at };
}

function reply(id: string): StreamItem {
  return { kind: "assistant_message", id, text: id, timestamp: at };
}

function pluginReply(sourceId: string, part = "0"): PluginTimelineStreamItem {
  return {
    kind: "plugin",
    id: `math/${sourceId}/${part}`,
    source: reply(sourceId),
    timestamp: at,
    pluginId: "math",
    pluginItemId: `${sourceId}/${part}`,
    itemKind: "formula",
    version: 1,
    data: { text: "$$x^2$$" },
  };
}

function thought(id: string): StreamItem {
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

  it("folds intermediate plugin replies even without tool calls", () => {
    const result = collapse([user("prompt"), pluginReply("intermediate"), pluginReply("final")]);
    expect(ids(result.tail)).toEqual(["prompt", "turn-summary:final", "math/final/0"]);
    expect(result.disclosureKeyByFoldedMessageId.get("intermediate")).toBe("final");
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
      "turn-summary:turn:same-run",
      "finished",
      "compaction",
      "done",
    ]);
    expect(result.summaryRowsByHostId.get("turn:same-run")?.tools).toMatchObject({
      commandCount: 1,
      otherToolCount: 0,
      paseoActions: { "Created agent": 1 },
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
      card("asked", true),
      card("answered", false),
      shell("c1"),
      reply("done"),
    ];

    const folded = collapse(items);
    expect(ids(folded.tail)).toEqual(["u1", "turn-summary:u1", "forms/asked", "done"]);
    expect(folded.hostIdByHiddenRowId.has("forms/asked")).toBe(false);
    expect(folded.hostIdByHiddenRowId.get("forms/answered")).toBe("u1");

    const expanded = collapse(items, { expandedHostIds: new Set(["u1"]) });
    expect(ids(expanded.tail)).toEqual([
      "u1",
      "turn-summary:u1",
      "forms/asked",
      "forms/answered",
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
});
