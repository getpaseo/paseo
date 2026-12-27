import type { AgentTimelineCursorState } from "@/stores/session-store";
import type { CachedTimeline } from "./index";

/**
 * Pure leaf helper that trims a cached timeline down to its newest `maxItems` entries while
 * preserving a valid contiguous cursor range anchored at `firstKept.anchorSeq`.
 *
 * Kept in its own leaf module so `viewed-timeline-sync.ts` can trim evicted timelines without
 * runtime-importing `replica-cache/index.ts`.
 */
export function trimCachedTimelineTail(timeline: CachedTimeline, maxItems: number): CachedTimeline {
  if (maxItems <= 0) {
    return {
      agentId: timeline.agentId,
      items: [],
      range: null,
      hasOlder: timeline.hasOlder || timeline.items.length > 0,
      ...(timeline.unsettledTurn ? { unsettledTurn: timeline.unsettledTurn } : {}),
    };
  }
  if (timeline.items.length <= maxItems) return timeline;

  const items = timeline.items.slice(-maxItems);
  const prevRange = timeline.range;
  let range: AgentTimelineCursorState | null = null;
  if (prevRange && prevRange.retainedRanges === undefined) {
    const firstCursor = items[0]?.timelineCursor;
    const firstSeq = firstCursor?.anchorSeq;
    if (
      firstCursor &&
      firstCursor.epoch === prevRange.epoch &&
      firstSeq !== undefined &&
      firstSeq >= prevRange.startSeq &&
      firstSeq <= prevRange.endSeq &&
      items.every(
        (item) =>
          item.timelineCursor !== undefined &&
          item.timelineCursor.epoch === prevRange.epoch &&
          item.timelineCursor.anchorSeq >= firstSeq &&
          item.timelineCursor.seq <= prevRange.endSeq,
      ) &&
      items.some((item) => item.timelineCursor?.seq === prevRange.endSeq)
    ) {
      range = {
        epoch: prevRange.epoch,
        startSeq: firstSeq,
        endSeq: prevRange.endSeq,
        ...(prevRange.activeSegmentStartSeq !== undefined &&
        prevRange.activeSegmentStartSeq >= firstSeq
          ? { activeSegmentStartSeq: prevRange.activeSegmentStartSeq }
          : {}),
      };
    }
  }

  return {
    agentId: timeline.agentId,
    items,
    range,
    hasOlder: true,
    ...(timeline.unsettledTurn ? { unsettledTurn: timeline.unsettledTurn } : {}),
  };
}
