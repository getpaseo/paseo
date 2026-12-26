import { continuesTimelineTurn } from "@getpaseo/protocol/timeline-turn";
import {
  coalesceTimelineRetirements,
  type ProjectedTimelineRow,
  type TimelineLimitDirection,
  type TimelineRetirement,
  type TimelineSeqRange,
} from "../../timeline-projection.js";

/** Row-count and UTF-8 JSON byte cap shared by every timeline page request. */
export interface TimelinePageBudget {
  readonly maxRows: number;
  readonly maxBytes: number;
}

/**
 * Single uniform page budget enforced across SQLite and Memory for every direction
 * (`tail`, `before`, `after`, `mergeWindow`, and provider-child transcripts).
 * Always returns at least one whole projected row even if that row exceeds `maxBytes`.
 */
export const TIMELINE_PAGE_BUDGET: TimelinePageBudget = {
  maxRows: 200,
  maxBytes: 512 * 1024,
};

/** Lightweight row metadata inspected during page selection without hydrating row payloads. */
export interface TimelinePageRowShape {
  readonly seqStart: number;
  readonly turnId: string | undefined;
  readonly turnTrigger: boolean;
  /** Serialized UTF-8 JSON byte length of the projected row (including streamed text). */
  readonly bytes: number;
}

export interface TimelineSourceRange {
  readonly startSeq: number;
  readonly endSeq: number;
  /** Active row anchor covering this range, or null for retired rows and retirements. */
  readonly rowSeqStart: number | null;
}

/**
 * Index-walk interface over a projected timeline, implemented by SQLite and Memory backends.
 * Page selection scans shapes, byte lengths, and source ranges only, hydrating full rows for
 * the chosen page.
 */
export interface TimelinePageSource {
  readonly hasActiveRows: boolean;
  hasSourceRanges(): boolean;
  shapesAtOrBefore(atOrBefore: number): Iterable<TimelinePageRowShape>;
  shapesAfter(afterSeq: number): Iterable<TimelinePageRowShape>;
  sourceRangesFrom(startSeq: number): Iterable<TimelineSourceRange>;
  rowBytesAt(seqStart: number): number;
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

function resolveEffectiveLimit(limit: number, budget: TimelinePageBudget): number {
  return limit > 0 ? Math.min(limit, budget.maxRows) : budget.maxRows;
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

interface BackwardWindowSelection {
  first: TimelinePageRowShape;
  last: TimelinePageRowShape;
  count: number;
  arrayBytes: number;
  rowCap: number;
}

/**
 * Walks backward strictly by row start (`seqStart <= ceiling`) without chasing updated rows across
 * earlier history. Normal requests cap at `min(limit, R)` rows and `B` bytes; `wholeTurns: true`
 * extends backward to the turn start best-effort inside `(R, B)`. Always takes at least 1 whole
 * row even when that single row exceeds `B`.
 */
function selectBackwardWindow(
  source: TimelinePageSource,
  ceiling: number,
  input: ProjectedTimelinePageOptions,
  budget: TimelinePageBudget,
): BackwardWindowSelection | null {
  const targetRows = resolveEffectiveLimit(input.limit, budget);
  const rowCap = input.wholeTurns ? budget.maxRows : targetRows;
  let first: TimelinePageRowShape | undefined;
  let last: TimelinePageRowShape | undefined;
  let count = 0;
  let arrayBytes = 2; // "[]"
  for (const row of source.shapesAtOrBefore(ceiling)) {
    if (first !== undefined) {
      if (count >= targetRows && (!input.wholeTurns || !continuesShape(row, first))) {
        break;
      }
      if (count >= rowCap || arrayBytes + 1 + row.bytes > budget.maxBytes) {
        break;
      }
    }
    arrayBytes += (count === 0 ? 0 : 1) + row.bytes;
    count += 1;
    first = row;
    last ??= row;
  }
  if (!first || !last) return null;
  return { first, last, count, arrayBytes, rowCap };
}

function selectTail(
  source: TimelinePageSource,
  input: ProjectedTimelinePageOptions,
  budget: TimelinePageBudget,
): ProjectedTimelinePageSelection {
  const selected = selectBackwardWindow(source, input.bounds.maxSeq, input, budget)!;
  const start = selected.first.seqStart;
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
  budget: TimelinePageBudget,
): ProjectedTimelinePageSelection {
  const startSeq = Math.max(input.bounds.minSeq, (input.cursorSeq ?? input.bounds.minSeq - 1) + 1);
  const effectiveLimit = resolveEffectiveLimit(input.limit, budget);
  const anchors = new Set<number>();
  const covered: TimelineSeqRange[] = [];
  const retirements: TimelineRetirement[] = [];
  let arrayBytes = 2; // "[]"
  for (const range of source.sourceRangesFrom(startSeq)) {
    if (range.startSeq > input.bounds.maxSeq) break;
    if (range.rowSeqStart !== null) {
      if (!anchors.has(range.rowSeqStart)) {
        const rowBytes = source.rowBytesAt(range.rowSeqStart);
        const itemCount = anchors.size + retirements.length;
        const comma = anchors.size === 0 ? 0 : 1;
        if (
          itemCount > 0 &&
          (itemCount >= effectiveLimit || arrayBytes + comma + rowBytes > budget.maxBytes)
        ) {
          break;
        }
        arrayBytes += comma + rowBytes;
        anchors.add(range.rowSeqStart);
      }
    } else {
      // Each retirement counts toward the limit, so a page stays bounded however many it crosses.
      if (anchors.size + retirements.length >= effectiveLimit) break;
      covered.push({ startSeq: Math.max(range.startSeq, startSeq), endSeq: range.endSeq });
      const retirement =
        range.startSeq >= startSeq ? source.retirementAt(range.startSeq) : undefined;
      if (retirement) retirements.push(retirement);
    }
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
  budget: TimelinePageBudget,
): ProjectedTimelinePageSelection {
  const endSeq = Math.min(input.bounds.maxSeq, (input.cursorSeq ?? input.bounds.maxSeq + 1) - 1);
  const selected =
    endSeq >= input.bounds.minSeq ? selectBackwardWindow(source, endSeq, input, budget) : null;
  // No active row starts by `endSeq`, as when a rewind retired everything before the cursor.
  if (!selected) {
    return {
      entries: [],
      startSeq: null,
      endSeq: null,
      hasOlder: false,
      hasNewer: true,
      retirements: [],
    };
  }
  const start = selected.first.seqStart;
  let selectedEnd = endSeq;
  if (input.wholeTurns && input.mergeWindow) {
    // Choose the backward window first so a prompt jump cannot lose its target turn, then spend
    // remaining (R, B) budget extending right to complete that turn.
    let previous = selected.last;
    let count = selected.count;
    let arrayBytes = selected.arrayBytes;
    selectedEnd = input.bounds.maxSeq;
    for (const row of source.shapesAfter(endSeq)) {
      if (
        !continuesShape(previous, row) ||
        count >= selected.rowCap ||
        arrayBytes + 1 + row.bytes > budget.maxBytes
      ) {
        selectedEnd = row.seqStart - 1;
        break;
      }
      arrayBytes += 1 + row.bytes;
      count += 1;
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
  budget: TimelinePageBudget = TIMELINE_PAGE_BUDGET,
): ProjectedTimelinePageSelection {
  const normalized: ProjectedTimelinePageOptions = {
    ...input,
    limit: Math.max(0, Math.floor(input.limit)),
  };
  if (!source.hasActiveRows && source.hasSourceRanges()) {
    // Every row is retired. Forward pages still advance; a tail covers the whole window.
    if (normalized.direction === "after") return selectAfter(source, normalized, budget);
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
      return selectTail(source, normalized, budget);
    case "after":
      return selectAfter(source, normalized, budget);
    case "before":
      return selectBefore(source, normalized, budget);
  }
}
