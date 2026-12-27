import { assert, describe, expect, it } from "vitest";
import { prepareGroupedHistory } from "@/tool-calls/detail-level/grouping";
import { stampCompletedTurnMetrics, stampTimelineTurnMetrics } from "@/timeline/turn-metrics";
import { resolveAssistantTurnForkBoundary } from "./turn-boundary";
import { deriveStreamTurnTiming, type TurnTiming } from "@/timeline/turn-time";
import type { TimelineItemTransform } from "@/plugins/timeline";
import { projectPluginTimelineItems } from "@/plugins/timeline/projection";
import type { StreamItem } from "@/types/stream";
import { SPACING } from "@/styles/theme";
import {
  orderHeadForStreamRenderStrategy,
  orderTailForStreamRenderStrategy,
  type StreamStrategy,
} from "./strategy";
import { resolveStreamRenderStrategy } from "./strategy-resolver";
import { layoutStream, type StreamLayout, type StreamLayoutItem } from "./layout";

function timestamp(seed: number): Date {
  return new Date(`2026-01-01T00:00:${seed.toString().padStart(2, "0")}.000Z`);
}

function userMessage(id: string, seed: number): Extract<StreamItem, { kind: "user_message" }> {
  return {
    kind: "user_message",
    id,
    text: id,
    timestamp: timestamp(seed),
  };
}

function assistantMessage(
  id: string,
  seed: number,
  _block?: { groupId: string; index: number },
  turnId?: string,
): Extract<StreamItem, { kind: "assistant_message" }> {
  return {
    kind: "assistant_message",
    id,
    text: id,
    timestamp: timestamp(seed),
    ...(turnId ? { turnId } : {}),
  };
}

function toolCall(
  id: string,
  seed: number,
  turnId?: string,
): Extract<StreamItem, { kind: "tool_call" }> {
  return {
    kind: "tool_call",
    id,
    timestamp: timestamp(seed),
    ...(turnId ? { turnId } : {}),
    payload: {
      source: "orchestrator",
      data: {
        toolCallId: id,
        toolName: "Shell",
        arguments: "echo hi",
        result: null,
        status: "completed",
      },
    },
  };
}

function thought(id: string, seed: number): Extract<StreamItem, { kind: "thought" }> {
  return {
    kind: "thought",
    id,
    text: id,
    timestamp: timestamp(seed),
    status: "ready",
  };
}

function timingFor(...ids: string[]): Map<string, TurnTiming> {
  const timing = {
    completedAt: timestamp(9),
    durationMs: 8000,
  };
  return new Map(ids.map((id) => [id, timing]));
}

function strategyFor(platform: "web" | "android"): StreamStrategy {
  return resolveStreamRenderStrategy({
    platform,
    isMobileBreakpoint: false,
  });
}

function layoutFor(input: {
  platform: "web" | "android";
  isTurnActive?: boolean;
  tail: StreamItem[];
  head?: StreamItem[];
  timingIds?: string[];
}): StreamLayout {
  const strategy = strategyFor(input.platform);
  return layoutStream({
    strategy,
    isTurnActive: input.isTurnActive ?? false,
    history: orderTailForStreamRenderStrategy({
      strategy,
      streamItems: input.tail,
    }),
    liveHead: orderHeadForStreamRenderStrategy({
      strategy,
      streamHead: input.head ?? [],
    }),
    timingByItemId: timingFor(...(input.timingIds ?? [])),
  });
}

function footerOwners(layout: StreamLayout): string[] {
  const owners = [
    ...layout.history.flatMap((item) => (item.completedFooter ? [item.item.id] : [])),
    ...layout.liveHead.flatMap((item) => (item.completedFooter ? [item.item.id] : [])),
    ...(layout.auxiliaryTurnFooter ? [layout.auxiliaryTurnFooter.itemId] : []),
  ];
  return owners;
}

function footerAssistantIds(layout: StreamLayout): string[] {
  return [
    ...layout.history.flatMap((item) =>
      item.completedFooter ? [item.completedFooter.itemId] : [],
    ),
    ...layout.liveHead.flatMap((item) =>
      item.completedFooter ? [item.completedFooter.itemId] : [],
    ),
    ...(layout.auxiliaryTurnFooter ? [layout.auxiliaryTurnFooter.itemId] : []),
  ];
}

function inlineFooterPlacementByItemId(layout: StreamLayout): Record<string, string> {
  return Object.fromEntries(
    [...layout.history, ...layout.liveHead].flatMap((item) =>
      item.completedFooter ? [[item.item.id, item.completedFooter.itemId]] : [],
    ),
  );
}

function findLayoutItem(layout: StreamLayout, id: string): StreamLayoutItem {
  const item = [...layout.history, ...layout.liveHead].find(
    (candidate) => candidate.item.id === id,
  );
  if (!item) {
    throw new Error(`Missing layout item ${id}`);
  }
  return item;
}

describe("layoutStream", () => {
  const fixtureMetrics = [{ label: "Tokens", value: "42" }];
  const card: StreamItem = {
    kind: "plugin",
    id: "card",
    timestamp: timestamp(8),
    pluginId: "test",
    pluginItemId: "card",
    itemKind: "status",
    version: 1,
    data: {},
  };
  function turnRows(last: StreamItem): StreamItem[] {
    const rows: StreamItem[] = [
      { ...userMessage("one", 1), turnId: "first" },
      { ...thought("before", 2), turnId: "first" },
      { ...toolCall("read", 3), turnId: "first" },
      last,
    ];
    for (const [i, item] of rows.entries())
      item.timelineCursor = { epoch: "e", seq: i + 1, anchorSeq: i + 1 };
    return rows;
  }
  const thoughts = turnRows({ ...thought("after", 8), turnId: "first" });
  const plugins = turnRows(card);
  function grouped(work: StreamItem[]) {
    return prepareGroupedHistory({ tail: work, buildGroup: (run) => run }).tail;
  }
  function hydrated(rows: StreamItem[], seq: number) {
    return stampTimelineTurnMetrics(rows, "e", [
      { seqStart: seq, seqEnd: seq, turnMetrics: fixtureMetrics },
    ]);
  }
  const liveThoughts = stampCompletedTurnMetrics(thoughts, fixtureMetrics, "first");
  const hydratedThoughts = hydrated(thoughts, 4);
  it.each([
    { name: "live grouped", tail: grouped(liveThoughts), hostId: "before" },
    { name: "hydrated grouped", tail: grouped(hydratedThoughts), hostId: "before" },
    { name: "live ungrouped", tail: liveThoughts, hostId: "after" },
    { name: "hydrated ungrouped", tail: hydratedThoughts, hostId: "after" },
    {
      name: "live plugin",
      tail: stampCompletedTurnMetrics(plugins, fixtureMetrics, "first"),
      hostId: "card",
    },
    { name: "hydrated plugin", tail: hydrated(plugins, 3), hostId: "card" },
  ])("keeps timing, metrics and Fork above the next prompt for $name work", ({ tail, hostId }) => {
    const next = { ...userMessage("two", 9), turnId: "second" };
    const head = [next];
    const timing = deriveStreamTurnTiming({
      tail,
      head,
      isTurnActive: true,
      activeTurnStartedAt: next.timestamp,
    });
    const layout = layoutStream({
      strategy: strategyFor("web"),
      history: tail,
      liveHead: head,
      isTurnActive: true,
      timingByItemId: timing.byItemId,
    });
    const host = findLayoutItem(layout, hostId).completedFooter;
    expect(host).toMatchObject({ timing: { durationMs: 7000 }, turnMetrics: fixtureMetrics });
    assert.isNotNull(host);
    expect(resolveAssistantTurnForkBoundary({ ...host, supportsTimelineCursor: true })).toEqual({
      boundaryCursor: { epoch: "e", seq: 4 },
    });
    expect(
      resolveAssistantTurnForkBoundary({ ...host, supportsTimelineCursor: false }),
    ).toBeUndefined();
  });

  it("keeps the reply as the bottom source when the final thought is in the live head", () => {
    const layout = layoutFor({
      platform: "web",
      tail: [userMessage("one", 1), assistantMessage("answer", 2)],
      head: [thought("after", 3)],
      timingIds: ["answer"],
    });
    expect(footerOwners(layout)).toEqual(["answer"]);
  });

  it("leaves consecutive prompts without footers", () => {
    expect(
      footerOwners(
        layoutFor({ platform: "web", tail: [userMessage("one", 1), userMessage("two", 2)] }),
      ),
    ).toEqual([]);
  });

  it("keeps separate footers for an assistant turn and an adjacent tool-only turn", () => {
    const priorAssistant = assistantMessage("prior", 1, undefined, "turn-1");
    const nextTool = toolCall("next-tool", 2, "turn-2");
    const layout = layoutFor({
      platform: "web",
      tail: [priorAssistant, nextTool],
      timingIds: [priorAssistant.id],
    });

    expect(layout.auxiliaryTurnFooter?.itemId).toBe(nextTool.id);
    expect(footerOwners(layout)).toEqual([priorAssistant.id, nextTool.id]);
  });

  it("recomputes cached history layout when only the live boundary turn changes", () => {
    const priorAssistant = assistantMessage("prior", 1, undefined, "turn-1");
    const history = [priorAssistant];
    const liveHead: StreamItem[] = [assistantMessage("live-reply", 2, undefined, "turn-1")];
    const strategy = strategyFor("web");
    const first = layoutStream({
      strategy,
      isTurnActive: true,
      history,
      liveHead,
      timingByItemId: timingFor(priorAssistant.id),
    });

    liveHead[0] = { ...liveHead[0]!, turnId: "turn-2" };
    const second = layoutStream({
      strategy,
      isTurnActive: true,
      history,
      liveHead,
      timingByItemId: timingFor(priorAssistant.id),
    });

    expect(footerOwners(first)).toEqual([]);
    expect(footerOwners(second)).toEqual([priorAssistant.id]);
  });
  it.each(["web", "android"] as const)(
    "marks only the active live-head assistant block as streaming on %s",
    (platform) => {
      const completed = assistantMessage("turn:block:0", 2, { groupId: "turn", index: 0 });
      const live = assistantMessage("turn:block:1", 3, { groupId: "turn", index: 1 });
      const active = layoutFor({
        platform,
        isTurnActive: true,
        tail: [userMessage("u1", 1), completed],
        head: [live],
      });
      const complete = layoutFor({
        platform,
        isTurnActive: false,
        tail: [userMessage("u1", 1), completed],
        head: [live],
      });

      expect(findLayoutItem(active, completed.id).phase).toBe("complete");
      expect(findLayoutItem(active, live.id).phase).toBe("streaming");
      expect(findLayoutItem(complete, live.id).phase).toBe("complete");
    },
  );

  it.each(["web", "android"] as const)(
    "keeps split assistant block spacing identical to unsplit history on %s",
    (platform) => {
      const firstBlock = assistantMessage("turn:block:0", 2, { groupId: "turn", index: 0 });
      const secondBlock = assistantMessage("turn:block:1", 3, { groupId: "turn", index: 1 });
      const thirdBlock = assistantMessage("turn:block:2", 4, { groupId: "turn", index: 2 });
      const splitLayout = layoutFor({
        platform,
        isTurnActive: true,
        tail: [userMessage("u1", 1), firstBlock],
        head: [secondBlock, thirdBlock],
        timingIds: [firstBlock.id, secondBlock.id, thirdBlock.id],
      });
      const unsplitLayout = layoutFor({
        platform,
        isTurnActive: true,
        tail: [userMessage("u1", 1), firstBlock, secondBlock, thirdBlock],
        timingIds: [firstBlock.id, secondBlock.id, thirdBlock.id],
      });

      expect(findLayoutItem(splitLayout, firstBlock.id).belowItem?.id).toBe(secondBlock.id);
      expect(findLayoutItem(splitLayout, secondBlock.id).aboveItem?.id).toBe(firstBlock.id);
      expect(findLayoutItem(splitLayout, firstBlock.id).assistantSpacing).toBe(
        findLayoutItem(unsplitLayout, firstBlock.id).assistantSpacing,
      );
      expect(findLayoutItem(splitLayout, secondBlock.id).assistantSpacing).toBe(
        findLayoutItem(unsplitLayout, secondBlock.id).assistantSpacing,
      );
      expect(findLayoutItem(splitLayout, firstBlock.id).gapBelow).toBe(
        findLayoutItem(unsplitLayout, firstBlock.id).gapBelow,
      );
      expect(findLayoutItem(splitLayout, secondBlock.id).gapBelow).toBe(
        findLayoutItem(unsplitLayout, secondBlock.id).gapBelow,
      );
    },
  );

  it("does not duplicate footers when a native assistant turn spans history and live head", () => {
    const historyBlock = assistantMessage("turn:block:0", 2, { groupId: "turn", index: 0 });
    const headBlock = assistantMessage("turn:head", 3, { groupId: "turn", index: 1 });
    const layout = layoutFor({
      platform: "android",
      tail: [userMessage("u1", 1), historyBlock],
      head: [headBlock],
      timingIds: [historyBlock.id, headBlock.id],
    });

    expect(footerOwners(layout)).toEqual([headBlock.id]);
    expect(findLayoutItem(layout, historyBlock.id).belowItem?.id).toBe(headBlock.id);
    expect(findLayoutItem(layout, historyBlock.id).completedFooter).toBeNull();
  });

  it("does not duplicate footers when a web assistant turn spans history and live head", () => {
    const historyBlock = assistantMessage("turn:block:0", 2, { groupId: "turn", index: 0 });
    const headBlock = assistantMessage("turn:head", 3, { groupId: "turn", index: 1 });
    const layout = layoutFor({
      platform: "web",
      tail: [userMessage("u1", 1), historyBlock],
      head: [headBlock],
      timingIds: [historyBlock.id, headBlock.id],
    });

    expect(footerOwners(layout)).toEqual([headBlock.id]);
    expect(findLayoutItem(layout, historyBlock.id).belowItem?.id).toBe(headBlock.id);
    expect(findLayoutItem(layout, headBlock.id).aboveItem?.id).toBe(historyBlock.id);
  });

  it("keeps the completed footer visually after the assistant after a native user reply", () => {
    const assistant = assistantMessage("a1", 2);
    const layout = layoutFor({
      platform: "android",
      tail: [userMessage("u1", 1), assistant, userMessage("u2", 3)],
      timingIds: [assistant.id],
    });
    const assistantRow = findLayoutItem(layout, assistant.id);

    expect(layout.auxiliaryTurnFooter).toBeNull();
    expect(assistantRow.completedFooter?.itemId).toBe(assistant.id);
    expect(assistantRow.belowItem?.id).toBe("u2");
    expect(assistantRow.frameOrder).toBe("content-then-footer");
  });

  it("renders a completed footer above an accepted steer even while its runtime turn is active", () => {
    const assistant = { ...assistantMessage("a1", 2), turnId: "turn-1" };
    const steer = { ...userMessage("u2", 3), turnId: "turn-1" };
    const layout = layoutFor({
      platform: "web",
      isTurnActive: true,
      tail: [{ ...userMessage("u1", 1), turnId: "turn-1" }, assistant, steer],
      timingIds: [assistant.id],
    });
    expect(footerOwners(layout)).toEqual([assistant.id]);
  });

  it("keeps forward stream content before its completed footer", () => {
    const assistant = assistantMessage("a1", 2);
    const layout = layoutFor({
      platform: "web",
      tail: [userMessage("u1", 1), assistant, userMessage("u2", 3)],
      timingIds: [assistant.id],
    });
    const assistantRow = findLayoutItem(layout, assistant.id);

    expect(assistantRow.completedFooter?.itemId).toBe(assistant.id);
    expect(assistantRow.frameOrder).toBe("content-then-footer");
  });

  it("keeps separate messages spaced across history and the live head", () => {
    const historyBlock = assistantMessage("turn:block:0", 2, { groupId: "turn", index: 0 });
    const headBlock = assistantMessage("turn:head", 3, { groupId: "turn", index: 1 });
    const layout = layoutFor({
      platform: "android",
      tail: [userMessage("u1", 1), historyBlock],
      head: [headBlock],
      timingIds: [historyBlock.id, headBlock.id],
    });

    expect(findLayoutItem(layout, historyBlock.id).assistantSpacing).toBe("default");
    expect(findLayoutItem(layout, headBlock.id).assistantSpacing).toBe("compactBottom");
  });

  it.each(["web", "android"] as const)(
    "keeps split tool sequencing and gapBelow identical to unsplit history on %s",
    (platform) => {
      const shell = toolCall("tool-1", 2);
      const thinking = thought("thought-1", 3);
      const assistant = assistantMessage("a1", 4);
      const splitLayout = layoutFor({
        platform,
        tail: [userMessage("u1", 1), shell],
        head: [thinking, assistant],
      });
      const unsplitLayout = layoutFor({
        platform,
        tail: [userMessage("u1", 1), shell, thinking, assistant],
      });

      expect(findLayoutItem(splitLayout, shell.id).belowItem?.id).toBe(thinking.id);
      expect(findLayoutItem(splitLayout, thinking.id).aboveItem?.id).toBe(shell.id);
      expect(findLayoutItem(splitLayout, shell.id).toolSequence).toBe(
        findLayoutItem(unsplitLayout, shell.id).toolSequence,
      );
      expect(findLayoutItem(splitLayout, thinking.id).toolSequence).toBe(
        findLayoutItem(unsplitLayout, thinking.id).toolSequence,
      );
      expect(findLayoutItem(splitLayout, shell.id).gapBelow).toBe(
        findLayoutItem(unsplitLayout, shell.id).gapBelow,
      );
      expect(findLayoutItem(splitLayout, thinking.id).gapBelow).toBe(
        findLayoutItem(unsplitLayout, thinking.id).gapBelow,
      );
    },
  );

  it("keeps layout item identity for rows whose layout did not change", () => {
    const user = userMessage("u1", 1);
    const first = toolCall("tool-1", 2);
    const second = toolCall("tool-2", 3);
    const before = layoutFor({ platform: "android", tail: [user, first, second] });

    const third = toolCall("tool-3", 4);
    const after = layoutFor({ platform: "android", tail: [user, first, second, third] });

    // A newest-first list shifts every index, but only the rows next to the insertion change.
    expect(findLayoutItem(after, user.id)).toBe(findLayoutItem(before, user.id));
    expect(findLayoutItem(after, first.id)).toBe(findLayoutItem(before, first.id));
    expect(findLayoutItem(after, second.id)).not.toBe(findLayoutItem(before, second.id));
    expect(findLayoutItem(after, second.id).isLastInToolSequence).toBe(false);
    expect(findLayoutItem(after, third.id).isLastInToolSequence).toBe(true);
  });

  it("computes tool sequence position from strategy-aware neighbors", () => {
    const shell = toolCall("tool-1", 2);
    const thinking = thought("thought-1", 3);
    const layout = layoutFor({
      platform: "android",
      tail: [userMessage("u1", 1), shell, thinking, assistantMessage("a1", 4)],
    });

    expect(findLayoutItem(layout, shell.id).toolSequence).toBe("first");
    expect(findLayoutItem(layout, thinking.id).toolSequence).toBe("last");
  });

  it.each(["web", "android"] as const)(
    "carries turn metrics from the footer's source row on %s",
    (platform) => {
      const metrics = [{ label: "Model", value: "opus" }];
      const earlier = { ...assistantMessage("a1", 2), turnMetrics: metrics };
      const latest = { ...toolCall("tool-2", 5), turnMetrics: [{ label: "Steps", value: "2" }] };
      const layout = layoutFor({
        platform,
        tail: [userMessage("u1", 1), earlier, toolCall("tool-1", 3), userMessage("u2", 4), latest],
      });

      expect(findLayoutItem(layout, "tool-1").completedFooter?.turnMetrics).toBe(metrics);
      expect(layout.auxiliaryTurnFooter?.turnMetrics).toBe(latest.turnMetrics);
    },
  );

  it("lays out the footer again when its source row gains turn metrics", () => {
    const assistant = assistantMessage("a1", 2);
    const trailing = toolCall("tool-2", 4);
    const tail = [userMessage("u1", 1), assistant, toolCall("tool-1", 3), trailing];
    const next = userMessage("u2", 5);
    const before = layoutFor({ platform: "android", tail: [...tail, next] });

    const metrics = [{ label: "Model", value: "opus" }];
    const stamped = [...tail];
    stamped[1] = { ...assistant, turnMetrics: metrics };
    const after = layoutFor({ platform: "android", tail: [...stamped, next] });

    expect(findLayoutItem(before, trailing.id).completedFooter?.turnMetrics).toBeUndefined();
    expect(findLayoutItem(after, trailing.id).completedFooter?.turnMetrics).toBe(metrics);
    expect(findLayoutItem(after, next.id)).toBe(findLayoutItem(before, next.id));
  });

  it.each(["web", "android"] as const)(
    "keeps plugin-replaced work rows in the tool sequence on %s",
    (platform) => {
      const replaceThoughts: TimelineItemTransform = ({ item }) =>
        item.type === "reasoning"
          ? [{ type: "plugin", id: "card", pluginId: "test", kind: "card", version: 1, data: {} }]
          : undefined;
      const rows = projectPluginTimelineItems(
        [
          userMessage("u1", 1),
          thought("first", 2),
          toolCall("native", 3),
          thought("last", 4),
          assistantMessage("a1", 5),
        ],
        replaceThoughts,
      );
      const layout = layoutFor({ platform, tail: rows });

      expect(
        rows.slice(1, 4).map((row) => {
          const { toolSequence, isLastInToolSequence, gapBelow } = findLayoutItem(layout, row.id);
          return { toolSequence, isLastInToolSequence, gapBelow };
        }),
      ).toEqual([
        { toolSequence: "first", isLastInToolSequence: false, gapBelow: 0 },
        { toolSequence: "middle", isLastInToolSequence: false, gapBelow: 0 },
        { toolSequence: "last", isLastInToolSequence: true, gapBelow: SPACING[1] },
      ]);
    },
  );

  it("breaks the tool sequence at a row a plugin appended", () => {
    const before = toolCall("before", 1);
    const after = toolCall("after", 9);
    const layout = layoutFor({ platform: "web", tail: [before, card, after] });

    expect(findLayoutItem(layout, before.id).toolSequence).toBe("single");
    expect(findLayoutItem(layout, before.id).gapBelow).toBe(SPACING[4]);
    expect(findLayoutItem(layout, card.id).toolSequence).toBe("none");
    expect(findLayoutItem(layout, card.id).gapBelow).toBe(SPACING[4]);
    expect(findLayoutItem(layout, after.id).toolSequence).toBe("single");
  });

  it("keeps bottom and inline footer ownership mutually exclusive", () => {
    const assistant = assistantMessage("a1", 2);
    const layout = layoutFor({
      platform: "web",
      tail: [userMessage("u1", 1), assistant],
      timingIds: [assistant.id],
    });

    expect(layout.auxiliaryTurnFooter?.itemId).toBe(assistant.id);
    expect(findLayoutItem(layout, assistant.id).completedFooter).toBeNull();
    expect(footerOwners(layout)).toEqual([assistant.id]);
  });

  it.each(["web", "android"] as const)(
    "places inline footer after trailing visible tool rows before the next user on %s",
    (platform) => {
      const assistant = assistantMessage("a1", 2);
      const tool = toolCall("tool-1", 3);
      const layout = layoutFor({
        platform,
        tail: [userMessage("u1", 1), assistant, tool, userMessage("u2", 4)],
        timingIds: [assistant.id],
      });

      expect(layout.auxiliaryTurnFooter).toBeNull();
      expect(findLayoutItem(layout, assistant.id).completedFooter).toBeNull();
      expect(findLayoutItem(layout, tool.id).completedFooter?.itemId).toBe(assistant.id);
      expect(footerOwners(layout)).toEqual([tool.id]);
      expect(footerAssistantIds(layout)).toEqual([assistant.id]);
    },
  );

  it.each(["web", "android"] as const)(
    "places split live-head tool footer using the assistant from history on %s",
    (platform) => {
      const assistant = assistantMessage("a1", 2);
      const tool = toolCall("tool-1", 3);
      const layout = layoutFor({
        platform,
        tail: [userMessage("u1", 1), assistant],
        head: [tool, userMessage("u2", 4)],
        timingIds: [assistant.id],
      });

      expect(layout.auxiliaryTurnFooter).toBeNull();
      expect(findLayoutItem(layout, assistant.id).completedFooter).toBeNull();
      expect(findLayoutItem(layout, tool.id).completedFooter?.itemId).toBe(assistant.id);
      expect(inlineFooterPlacementByItemId(layout)).toEqual({
        [tool.id]: assistant.id,
      });
    },
  );

  it.each(["web", "android"] as const)(
    "uses the latest assistant for footer content while placing after the visible turn end on %s",
    (platform) => {
      const firstAssistant = assistantMessage("a1", 2);
      const firstTool = toolCall("tool-1", 3);
      const latestAssistant = assistantMessage("a2", 4);
      const latestTool = toolCall("tool-2", 5);
      const layout = layoutFor({
        platform,
        tail: [
          userMessage("u1", 1),
          firstAssistant,
          firstTool,
          latestAssistant,
          latestTool,
          userMessage("u2", 6),
        ],
        timingIds: [firstAssistant.id, latestAssistant.id],
      });

      expect(layout.auxiliaryTurnFooter).toBeNull();
      expect(findLayoutItem(layout, firstAssistant.id).completedFooter).toBeNull();
      expect(findLayoutItem(layout, latestAssistant.id).completedFooter).toBeNull();
      expect(findLayoutItem(layout, latestTool.id).completedFooter?.itemId).toBe(
        latestAssistant.id,
      );
      expect(footerOwners(layout)).toEqual([latestTool.id]);
      expect(footerAssistantIds(layout)).toEqual([latestAssistant.id]);
    },
  );

  it.each(["web", "android"] as const)(
    "keeps every completed turn footer while placing each one after that turn's last visible item on %s",
    (platform) => {
      const firstAssistant = assistantMessage("a1", 2);
      const secondAssistant = assistantMessage("a2", 4);
      const secondTool = toolCall("tool-2", 5);
      const layout = layoutFor({
        platform,
        tail: [
          userMessage("u1", 1),
          firstAssistant,
          userMessage("u2", 3),
          secondAssistant,
          secondTool,
          userMessage("u3", 6),
        ],
        timingIds: [firstAssistant.id, secondAssistant.id],
      });

      expect(layout.auxiliaryTurnFooter).toBeNull();
      expect(findLayoutItem(layout, firstAssistant.id).completedFooter?.itemId).toBe(
        firstAssistant.id,
      );
      expect(findLayoutItem(layout, secondAssistant.id).completedFooter).toBeNull();
      expect(findLayoutItem(layout, secondTool.id).completedFooter?.itemId).toBe(
        secondAssistant.id,
      );
      expect(inlineFooterPlacementByItemId(layout)).toEqual({
        [firstAssistant.id]: firstAssistant.id,
        [secondTool.id]: secondAssistant.id,
      });
    },
  );

  it.each(["web", "android"] as const)(
    "keeps bottom footer on the latest assistant turn when trailing tool rows end the turn on %s",
    (platform) => {
      const assistant = assistantMessage("a1", 2);
      const tool = toolCall("tool-1", 3);
      const layout = layoutFor({
        platform,
        tail: [userMessage("u1", 1), assistant, tool],
        timingIds: [assistant.id],
      });

      expect(layout.auxiliaryTurnFooter?.itemId).toBe(assistant.id);
      expect(findLayoutItem(layout, assistant.id).completedFooter).toBeNull();
      expect(footerOwners(layout)).toEqual([assistant.id]);
    },
  );

  it.each(["web", "android"] as const)(
    "does not render a completed footer before tool rows while the turn is running on %s",
    (platform) => {
      const assistant = assistantMessage("a1", 2);
      const tool = toolCall("tool-1", 3);
      const layout = layoutFor({
        platform,
        isTurnActive: true,
        tail: [userMessage("u1", 1), assistant, tool],
        timingIds: [assistant.id],
      });

      expect(layout.auxiliaryTurnFooter).toBeNull();
      expect(findLayoutItem(layout, assistant.id).completedFooter).toBeNull();
      expect(footerOwners(layout)).toEqual([]);
    },
  );

  it.each(["web", "android"] as const)(
    "attaches the turn footer to the final card of a plugin-split reply on %s",
    (platform) => {
      const metrics = [{ label: "Model", value: "opus" }];
      const first = { ...assistantMessage("a1", 2), turnMetrics: [{ label: "Steps", value: "1" }] };
      const latest = { ...assistantMessage("a2", 4), turnMetrics: metrics };
      const splitIntoCards: TimelineItemTransform = ({ item, sourceId }) =>
        item.type !== "assistant_message"
          ? undefined
          : ["text", "card"].map((part) => ({
              type: "plugin",
              id: `${sourceId}/${part}`,
              pluginId: "genui",
              kind: `genui-${part}`,
              version: 1,
              data: {},
            }));
      const tail = projectPluginTimelineItems(
        [userMessage("u1", 1), first, userMessage("u2", 3), latest],
        splitIntoCards,
      );

      const footerCardIds = tail
        .filter((item) => item.kind === "plugin" && item.itemKind === "genui-card")
        .map((item) => item.id);
      expect(footerCardIds).toHaveLength(2);

      const layout = layoutFor({ platform, tail, timingIds: footerCardIds });

      expect(footerOwners(layout)).toEqual(footerCardIds);
      expect(findLayoutItem(layout, footerCardIds[0]).completedFooter?.turnMetrics).toBe(
        first.turnMetrics,
      );
      expect(layout.auxiliaryTurnFooter?.turnMetrics).toBe(metrics);
    },
  );
});
