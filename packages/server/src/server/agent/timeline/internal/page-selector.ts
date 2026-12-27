import { continuesTimelineTurn } from "@getpaseo/protocol/timeline-turn";
import {
  coalesceTimelineRetirements,
  type ProjectedTimelineRow,
  type TimelineLimitDirection,
  type TimelineRetirement,
  type TimelineSeqRange,
} from "../../timeline-projection.js";

/** Lightweight row metadata inspected during page selection without hydrating row payloads. */
export interface TimelinePageRowShape {
  readonly seqStart: number;
  readonly turnId: string | undefined;
  readonly turnTrigger: boolean;
}

export interface TimelineSourceRange {
  readonly startSeq: number;
  readonly endSeq: number;
  /** Active row anchor covering this range, or null for retired rows and retirements. */
  readonly rowSeqStart: number | null;
}

/**
 * Index-walk interface over a projected timeline, implemented by SQLite and Memory backends.
 * Page selection scans shapes and source ranges only, hydrating full rows for the chosen page.
 */
export interface TimelinePageSource {
  readonly hasActiveRows: boolean;
  hasSourceRanges(): boolean;
  firstActiveSeqStart(): number;
  nthActiveSeqStartFromEnd(n: number, atOrBefore?: number): number | undefined;
  spanStartAtOrBefore(seqStart: number): number;
  shapesAtOrBefore(atOrBefore: number): Iterable<TimelinePageRowShape>;
  shapesAfter(afterSeq: number): Iterable<TimelinePageRowShape>;
  sourceRangesFrom(startSeq: number): Iterable<TimelineSourceRange>;
  hasActiveAnchorIn(startSeq: number, endSeq: number): boolean;
  retirementAt(seq: number): TimelineRetirement | undefined;
  retirementsInRange(startSeq: number, endSeq: number): readonly TimelineRetirement[];
  readActiveRows(range: { fromSeq: number; beforeSeq?: number }): ProjectedTimelineRow[];
  readRowAt(seqStart: number): ProjectedTimelineRow;
}

export interface ProjectedTimelinePageOptions {
  wholeTurns?: boolean;
  /** Allow right-extension past `cursorSeq - 1` on whole-turn `before` requests (prompt jumps). */
  mergeWindow?: boolean;
  bounds: { minSeq: number; maxSeq: number };
  direction: TimelineLimitDirection;
  cursorSeq?: number;
  limit: number;
}

export interface ProjectedTimelinePageSelection {
  entries: ProjectedTimelineRow[];
  startSeq: number | null;
  endSeq: number | null;
  hasOlder: boolean;
  hasNewer: boolean;
  retirements: TimelineRetirement[];
}

function continuesShape(previous: TimelinePageRowShape, next: TimelinePageRowShape): boolean {
  return continuesTimelineTurn(previous.turnId, next.turnId, next.turnTrigger);
}

function firstOf<T>(iterable: Iterable<T>): T | undefined {
  for (const item of iterable) return item;
  return undefined;
}

function retirementsInSpan(
  source: TimelinePageSource,
  startSeq: number,
  endSeq: number,
): TimelineRetirement[] {
  return coalesceTimelineRetirements(
    source.retirementsInRange(startSeq, endSeq),
    (rangeStart, rangeEnd) => source.hasActiveAnchorIn(rangeStart, rangeEnd),
  );
}

function wholeTurnWindowStart(source: TimelinePageSource, requested: number): number {
  let start = requested;
  for (;;) {
    let next: TimelinePageRowShape | undefined;
    for (const row of source.shapesAtOrBefore(start)) {
      if (next === undefined) {
        next = row;
        continue;
      }
      if (!continuesShape(row, next)) break;
      start = row.seqStart;
      next = row;
    }
    // Source coverage can pull in an earlier tool and therefore its entire run.
    const covered = source.spanStartAtOrBefore(start);
    if (covered === start) return start;
    start = covered;
  }
}

/** Advances only through source seqs covered without a gap from `startSeq`. */
function contiguousCoverageEnd(
  entries: readonly ProjectedTimelineRow[],
  covered: readonly TimelineSeqRange[],
  startSeq: number,
  maxSeq: number,
): number | null {
  if (entries.length === 0 && covered.length === 0) return null;
  const ranges = [...entries.flatMap((entry) => entry.sourceSeqRanges), ...covered].sort(
    (left, right) => left.startSeq - right.startSeq || left.endSeq - right.endSeq,
  );
  let endSeq = startSeq - 1;
  for (const range of ranges) {
    if (range.endSeq <= endSeq) continue;
    if (range.startSeq > endSeq + 1) break;
    endSeq = Math.min(range.endSeq, maxSeq);
  }
  return endSeq >= startSeq ? endSeq : null;
}

function requestedWindowStart(
  source: TimelinePageSource,
  limit: number,
  atOrBefore?: number,
): number {
  return (
    (limit > 0 ? source.nthActiveSeqStartFromEnd(limit, atOrBefore) : undefined) ??
    source.firstActiveSeqStart()
  );
}

function selectTail(
  source: TimelinePageSource,
  input: ProjectedTimelinePageOptions,
): ProjectedTimelinePageSelection {
  const requested = requestedWindowStart(source, input.limit);
  const covered = source.spanStartAtOrBefore(requested);
  const start = input.wholeTurns ? wholeTurnWindowStart(source, covered) : covered;
  return {
    entries: source.readActiveRows({ fromSeq: start }),
    startSeq: start,
    endSeq: input.bounds.maxSeq,
    hasOlder: source.hasActiveAnchorIn(Number.MIN_SAFE_INTEGER, start),
    hasNewer: false,
    retirements: retirementsInSpan(source, start, input.bounds.maxSeq),
  };
}

function selectAfter(
  source: TimelinePageSource,
  input: ProjectedTimelinePageOptions,
): ProjectedTimelinePageSelection {
  const startSeq = Math.max(input.bounds.minSeq, (input.cursorSeq ?? input.bounds.minSeq - 1) + 1);
  const anchors = new Set<number>();
  const covered: TimelineSeqRange[] = [];
  const retirements: TimelineRetirement[] = [];
  for (const range of source.sourceRangesFrom(startSeq)) {
    if (range.startSeq > input.bounds.maxSeq) break;
    if (range.rowSeqStart !== null) {
      anchors.add(range.rowSeqStart);
    } else {
      covered.push({ startSeq: Math.max(range.startSeq, startSeq), endSeq: range.endSeq });
      const retirement =
        range.startSeq >= startSeq ? source.retirementAt(range.startSeq) : undefined;
      if (retirement) retirements.push(retirement);
    }
    // Each retirement counts toward the limit, so a page stays bounded however many it crosses.
    if (input.limit > 0 && anchors.size + retirements.length >= input.limit) break;
  }
  const entries = [...anchors]
    .sort((left, right) => left - right)
    .map((anchor) => source.readRowAt(anchor));
  const endSeq = contiguousCoverageEnd(entries, covered, startSeq, input.bounds.maxSeq);
  return {
    entries,
    startSeq: endSeq === null ? null : startSeq,
    endSeq,
    hasOlder: startSeq > input.bounds.minSeq,
    hasNewer: endSeq !== null && endSeq < input.bounds.maxSeq,
    retirements:
      endSeq === null
        ? []
        : coalesceTimelineRetirements(
            retirements.filter((retirement) => retirement.seq <= endSeq),
            (rangeStart, rangeEnd) => source.hasActiveAnchorIn(rangeStart, rangeEnd),
          ),
  };
}

function selectBefore(
  source: TimelinePageSource,
  input: ProjectedTimelinePageOptions,
): ProjectedTimelinePageSelection {
  const endSeq = Math.min(input.bounds.maxSeq, (input.cursorSeq ?? input.bounds.maxSeq + 1) - 1);
  const lastInPage =
    endSeq >= input.bounds.minSeq ? firstOf(source.shapesAtOrBefore(endSeq)) : undefined;
  // No active row starts by `endSeq`, as when a rewind retired everything before the cursor.
  if (!lastInPage) {
    return {
      entries: [],
      startSeq: null,
      endSeq: null,
      hasOlder: false,
      hasNewer: true,
      retirements: [],
    };
  }
  const requested = requestedWindowStart(source, input.limit, endSeq);
  const start = input.wholeTurns ? wholeTurnWindowStart(source, requested) : requested;
  let selectedEnd = endSeq;
  if (input.wholeTurns && input.mergeWindow) {
    // Choose the window before extending right, so a prompt jump cannot lose its target turn.
    let previous = lastInPage;
    selectedEnd = input.bounds.maxSeq;
    for (const row of source.shapesAfter(endSeq)) {
      if (!continuesShape(previous, row)) {
        selectedEnd = row.seqStart - 1;
        break;
      }
      previous = row;
    }
  }
  return {
    entries: source.readActiveRows({ fromSeq: start, beforeSeq: selectedEnd + 1 }),
    startSeq: start,
    endSeq: selectedEnd,
    hasOlder: source.hasActiveAnchorIn(Number.MIN_SAFE_INTEGER, start),
    hasNewer: selectedEnd < input.bounds.maxSeq,
    retirements: retirementsInSpan(source, start, selectedEnd),
  };
}

/** The single projected timeline page selector shared by SQLite and Memory backends. */
export function selectTimelinePage(
  source: TimelinePageSource,
  input: ProjectedTimelinePageOptions,
): ProjectedTimelinePageSelection {
  const normalized: ProjectedTimelinePageOptions = {
    ...input,
    limit: Math.max(0, Math.floor(input.limit)),
  };
  if (!source.hasActiveRows && source.hasSourceRanges()) {
    // Every row is retired. Forward pages still advance; a tail covers the whole window.
    if (normalized.direction === "after") return selectAfter(source, normalized);
    if (normalized.direction === "tail") {
      return {
        entries: [],
        startSeq: normalized.bounds.minSeq,
        endSeq: normalized.bounds.maxSeq,
        hasOlder: false,
        hasNewer: false,
        retirements: retirementsInSpan(source, normalized.bounds.minSeq, normalized.bounds.maxSeq),
      };
    }
  }
  if (!source.hasActiveRows) {
    const cursor =
      normalized.cursorSeq ??
      (normalized.direction === "before"
        ? normalized.bounds.maxSeq + 1
        : normalized.bounds.minSeq - 1);
    return {
      entries: [],
      startSeq: null,
      endSeq: null,
      hasOlder:
        normalized.direction === "after"
          ? cursor >= normalized.bounds.minSeq
          : normalized.direction === "before" && cursor > normalized.bounds.minSeq,
      hasNewer:
        normalized.direction === "after"
          ? cursor < normalized.bounds.maxSeq
          : normalized.direction === "before" && cursor <= normalized.bounds.maxSeq,
      retirements: [],
    };
  }
  switch (normalized.direction) {
    case "tail":
      return selectTail(source, normalized);
    case "after":
      return selectAfter(source, normalized);
    case "before":
      return selectBefore(source, normalized);
  }
}
