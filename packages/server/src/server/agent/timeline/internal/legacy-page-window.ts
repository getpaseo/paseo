// COMPAT(boundedTimelinePages): added in v0.23.0, remove after 2027-06-27 once client floor >= v0.23.0.
// Delete this file, `legacyPages`, and `TimelinePageSource.spanStartAtOrBefore`.
import { continuesTimelineTurn } from "@getpaseo/protocol/timeline-turn";
import type {
  ProjectedTimelinePageOptions,
  TimelinePageBudget,
  TimelinePageRowShape,
  TimelinePageSource,
} from "./page-selector.js";

/** Clients without `bounded_timeline_pages` expect `limit: 0` and whole turns to be complete. */
export const LEGACY_TIMELINE_PAGE_BUDGET: TimelinePageBudget = {
  maxRows: Number.POSITIVE_INFINITY,
  maxBytes: Number.POSITIVE_INFINITY,
};

/**
 * Moves a page start back so the page also holds every earlier row that was updated inside it.
 * Older clients cannot join a tool call or reply to a row that is on another page.
 */
export function legacyPageStart(
  source: TimelinePageSource,
  requested: number,
  input: Pick<ProjectedTimelinePageOptions, "direction" | "wholeTurns">,
): number {
  if (input.wholeTurns) return wholeTurnStart(source, requested);
  return input.direction === "tail" ? source.spanStartAtOrBefore(requested) : requested;
}

function wholeTurnStart(source: TimelinePageSource, requested: number): number {
  let start = requested;
  for (;;) {
    let next: TimelinePageRowShape | undefined;
    for (const row of source.shapesAtOrBefore(start)) {
      if (next && !continuesTimelineTurn(row.turnId, next.turnId, next.turnTrigger)) break;
      start = row.seqStart;
      next = row;
    }
    // An earlier tool updated inside the page brings its whole turn with it.
    const covered = source.spanStartAtOrBefore(start);
    if (covered === start) return start;
    start = covered;
  }
}
