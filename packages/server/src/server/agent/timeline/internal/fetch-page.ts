import { limitAgentTimelineItemContent } from "../../agent-timeline-content.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
} from "../../agent-timeline-store-types.js";
import {
  TIMELINE_PAGE_BUDGET,
  selectTimelinePage,
  type TimelinePageSource,
} from "./page-selector.js";

export interface TimelinePageHistory {
  epoch: string;
  /** 0 before any commit. */
  minSeq: number;
  nextSeq: number;
  size: number;
  retirementCount: number;
  activeSegmentStartSeq: number;
}

/**
 * The fetch contract every backend shares: cursor validation, gap and stale-cursor resets,
 * unified page selection, and the served item budget.
 */
export function fetchTimelinePage(input: {
  history: TimelinePageHistory;
  options: AgentTimelineFetchOptions;
  source: TimelinePageSource;
}): AgentTimelineFetchResult {
  const { history, options } = input;
  const direction = options.direction ?? "tail";
  const cursor = options.cursor;
  const hasRows = history.minSeq !== 0;
  const window = {
    minSeq: history.minSeq,
    maxSeq: history.nextSeq - 1,
    nextSeq: history.nextSeq,
  };
  const staleCursor =
    cursor !== undefined &&
    (cursor.epoch !== history.epoch ||
      (cursor.retirementCount !== undefined && cursor.retirementCount !== history.retirementCount));
  // An after cursor is a gap when history it needs was dropped, or when it is ahead of the
  // history (lost commits, a restored database): left alone, the client would drop new rows.
  const gap =
    !staleCursor &&
    direction === "after" &&
    cursor !== undefined &&
    ((hasRows && cursor.seq < history.minSeq - 1) || cursor.seq > window.maxSeq);
  const reset = staleCursor || gap;
  const page = selectTimelinePage(input.source, {
    bounds: window,
    direction: reset ? "tail" : direction,
    cursorSeq: cursor?.seq,
    limit: options.limit ?? TIMELINE_PAGE_BUDGET.maxRows,
    wholeTurns: options.wholeTurns,
    tailOnOverflow: options.tailOnOverflow,
    mergeWindow: options.mergeWindow,
    legacyPages: options.legacyPages,
  });
  return {
    epoch: history.epoch,
    direction: reset ? direction : page.direction,
    reset,
    staleCursor,
    gap,
    window,
    hasOlder: page.hasOlder,
    hasNewer: page.hasNewer,
    startSeq: page.startSeq,
    endSeq: page.endSeq,
    // Stored rows are already within budget; this bounds assistant and reasoning merges.
    rows: page.entries.map((entry) =>
      Object.assign({ seq: entry.seqEnd }, entry, {
        item: limitAgentTimelineItemContent(entry.item),
      }),
    ),
    retirements: page.retirements,
    retirementCount: history.retirementCount,
    activeSegmentStartSeq: history.activeSegmentStartSeq,
    totalCount: history.size,
  };
}
