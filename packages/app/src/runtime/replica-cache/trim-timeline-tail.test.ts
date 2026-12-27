import { describe, expect, it } from "vitest";
import type { StreamItem } from "@/types/stream";
import type { CachedTimeline } from "./index";
import { trimCachedTimelineTail } from "./trim-timeline-tail";

function makeAssistantItem(
  seq: number,
  options: { epoch?: string; anchorSeq?: number; withoutCursor?: boolean } = {},
): StreamItem {
  const epoch = options.epoch ?? "epoch-1";
  return {
    kind: "assistant_message",
    id: `msg-${seq}`,
    text: `message ${seq}`,
    timestamp: new Date(Date.UTC(2026, 7, 26, 10, 0, seq)),
    ...(options.withoutCursor
      ? {}
      : {
          timelineCursor: {
            epoch,
            seq,
            anchorSeq: options.anchorSeq ?? seq,
          },
        }),
  };
}

function makeTimeline(count: number, overrides: Partial<CachedTimeline> = {}): CachedTimeline {
  const items = Array.from({ length: count }, (_, index) => makeAssistantItem(index + 1));
  return {
    agentId: "agent-1",
    items,
    range: count > 0 ? { epoch: "epoch-1", startSeq: 1, endSeq: count } : null,
    hasOlder: false,
    ...overrides,
  };
}

describe("trimCachedTimelineTail", () => {
  it("returns timelines within the item budget unchanged", () => {
    const timeline = makeTimeline(20, { hasOlder: false });
    expect(trimCachedTimelineTail(timeline, 20)).toBe(timeline);
  });

  it("trims to the newest items and preserves a contiguous range anchored at firstKept.anchorSeq", () => {
    const items = Array.from({ length: 30 }, (_, index) => {
      const seq = index + 1;
      // Item 11 (first kept when trimming 30 -> 20) spans anchorSeq 10..11.
      return makeAssistantItem(seq, seq === 11 ? { anchorSeq: 10 } : undefined);
    });
    const unsettledTurn = { turnId: "turn-9", startedAt: new Date("2026-08-26T10:05:00.000Z") };
    const timeline: CachedTimeline = {
      agentId: "agent-1",
      items,
      range: { epoch: "epoch-1", startSeq: 1, endSeq: 30, activeSegmentStartSeq: 22 },
      hasOlder: false,
      unsettledTurn,
    };

    const trimmed = trimCachedTimelineTail(timeline, 20);
    expect(trimmed.items).toHaveLength(20);
    expect(trimmed.items[0]?.id).toBe("msg-11");
    expect(trimmed.items.at(-1)?.id).toBe("msg-30");
    expect(trimmed.range).toEqual({
      epoch: "epoch-1",
      startSeq: 10,
      endSeq: 30,
      activeSegmentStartSeq: 22,
    });
    expect(trimmed.hasOlder).toBe(true);
    expect(trimmed.unsettledTurn).toEqual(unsettledTurn);
  });

  it("drops activeSegmentStartSeq when it falls before the trimmed startSeq", () => {
    const timeline = makeTimeline(30, {
      range: { epoch: "epoch-1", startSeq: 1, endSeq: 30, activeSegmentStartSeq: 5 },
    });

    const trimmed = trimCachedTimelineTail(timeline, 20);
    expect(trimmed.range).toEqual({ epoch: "epoch-1", startSeq: 11, endSeq: 30 });
  });

  it("drops range to null when retainedRanges indicate discontiguous history", () => {
    const timeline = makeTimeline(30, {
      range: {
        epoch: "epoch-1",
        startSeq: 1,
        endSeq: 30,
        retainedRanges: [
          { startSeq: 1, endSeq: 5 },
          { startSeq: 11, endSeq: 30 },
        ],
      },
    });

    const trimmed = trimCachedTimelineTail(timeline, 20);
    expect(trimmed.items).toHaveLength(20);
    expect(trimmed.range).toBeNull();
    expect(trimmed.hasOlder).toBe(true);
  });

  it("drops range to null when kept items lack cursors, have mismatched epochs, or omit endSeq", () => {
    const unanchored = makeTimeline(25);
    unanchored.items[10] = makeAssistantItem(11, { withoutCursor: true });
    expect(trimCachedTimelineTail(unanchored, 20).range).toBeNull();

    const wrongEpoch = makeTimeline(25);
    wrongEpoch.items[10] = makeAssistantItem(11, { epoch: "epoch-2" });
    expect(trimCachedTimelineTail(wrongEpoch, 20).range).toBeNull();

    const missingEndSeq = makeTimeline(25, {
      range: { epoch: "epoch-1", startSeq: 1, endSeq: 26 },
    });
    expect(trimCachedTimelineTail(missingEndSeq, 20).range).toBeNull();
  });
});
