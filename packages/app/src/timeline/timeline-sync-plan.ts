import { TIMELINE_FETCH_PAGE_SIZE } from "@/timeline/timeline-fetch-policy";

// Prompt jumps end at the target prompt and keep a smaller backward context window so
// un-prefetched jumps stay inside fewer TCP round trips while leaving scroll-up context above.
export const TIMELINE_PROMPT_JUMP_PAGE_SIZE = 12;

export interface TimelineSyncCursor {
  epoch: string;
  seq: number;
}

export interface ProjectedTimelineTailFetchPlan {
  direction: "tail";
  limit: number;
  projection: "projected";
  wholeTurns: true;
}

export interface ProjectedTimelineAfterFetchPlan {
  direction: "after";
  cursor: TimelineSyncCursor;
  limit: number;
  projection: "projected";
  wholeTurns: true;
}

export interface ProjectedTimelineBeforeFetchPlan {
  direction: "before";
  cursor: TimelineSyncCursor;
  limit: number;
  projection: "projected";
  wholeTurns: true;
}

export type ProjectedTimelineFetchPlan =
  | ProjectedTimelineTailFetchPlan
  | ProjectedTimelineAfterFetchPlan
  | ProjectedTimelineBeforeFetchPlan;

export type ProjectedTimelineForwardFetchPlan =
  | ProjectedTimelineTailFetchPlan
  | ProjectedTimelineAfterFetchPlan;

export function planTimelineCatchUpAfter(cursor: TimelineSyncCursor) {
  return {
    direction: "after",
    cursor,
    limit: TIMELINE_FETCH_PAGE_SIZE,
    projection: "projected",
    wholeTurns: true,
  } as const;
}

export function planTimelineTailFetch() {
  return {
    direction: "tail",
    limit: TIMELINE_FETCH_PAGE_SIZE,
    projection: "projected",
    wholeTurns: true,
  } as const;
}

export function planTimelineResumeFetch(
  range: { epoch: string; endSeq: number } | null | undefined,
): ProjectedTimelineForwardFetchPlan {
  return range
    ? planTimelineCatchUpAfter({ epoch: range.epoch, seq: range.endSeq })
    : planTimelineTailFetch();
}

/**
 * A catch-up that waited behind another starts after the rows applied meanwhile. A forward
 * page is applied row by row, so asking again for rows the chat already holds repeats them.
 */
export function planTimelineCatchUpPastApplied(
  request: ProjectedTimelineForwardFetchPlan,
  applied: { epoch: string; endSeq: number } | undefined,
): ProjectedTimelineForwardFetchPlan {
  if (request.direction !== "after" || !applied) return request;
  if (applied.epoch !== request.cursor.epoch || applied.endSeq <= request.cursor.seq) {
    return request;
  }
  return planTimelineCatchUpAfter({ epoch: applied.epoch, seq: applied.endSeq });
}

export function planTimelineOlderFetch(cursor: TimelineSyncCursor) {
  return {
    direction: "before",
    cursor,
    limit: TIMELINE_FETCH_PAGE_SIZE,
    projection: "projected",
    wholeTurns: true,
  } as const;
}

// The window ends at the prompt, so it holds the prompt however long the turn after it runs.
export function planTimelinePromptJump(target: TimelineSyncCursor) {
  return {
    direction: "before",
    cursor: { epoch: target.epoch, seq: target.seq + 1 },
    limit: TIMELINE_PROMPT_JUMP_PAGE_SIZE,
    projection: "projected",
    wholeTurns: true,
    mergeWindow: true,
  } as const;
}

export function isTimelineCatchUpComplete(input: {
  direction: "tail" | "before" | "after";
  hasNewer: boolean;
  error: string | null;
}): boolean {
  if (input.error) {
    return false;
  }

  return input.direction !== "after" || !input.hasNewer;
}

export function isTimelineResumeSnapshotAuthoritative(input: {
  direction: "tail" | "before" | "after";
  hasNewer: boolean;
  error: string | null;
}): boolean {
  if (input.error || input.direction === "before") return false;
  return input.direction === "tail" || !input.hasNewer;
}
