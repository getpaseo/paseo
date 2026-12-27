import { continuesTimelineTurn } from "@getpaseo/protocol/timeline-turn";
import {
  coalesceTimelineRetirements,
  type ProjectedTimelineRow,
  type TimelineLimitDirection,
  type TimelineRetirement,
  type TimelineSeqRange,
} from "../../timeline-projection.js";
import { LEGACY_TIMELINE_PAGE_BUDGET, legacyPageStart } from "./legacy-page-window.js";

/** Row-count and UTF-8 JSON byte cap shared by every timeline page request. */
export interface TimelinePageBudget {
  readonly maxRows: number;
  readonly maxBytes: number;
}

/**
 * Single uniform page budget enforced across SQLite and Memory for every direction
 * (`tail`, `before`, `after`, `mergeWindow`, and provider-child transcripts), except for
 * `legacyPages` requests.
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
  /**
   * Start of the run of rows, ending at the row at or before `seqStart`, whose source seqs overlap.
   * COMPAT(boundedTimelinePages): added in v0.23.0, remove after 2027-06-27 with ./legacy-page-window.
   */
  spanStartAtOrBefore(seqStart: number): number;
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
  /** COMPAT(boundedTimelinePages): added in v0.23.0, remove after 2027-06-27 with ./legacy-page-window. */
  legacyPages?: boolean;
}

export interface ProjectedTimelinePageSelection {
  entries: ProjectedTimelineRow[];
  startSeq: number | null;
  endSeq: number | null;
  hasOlder: boolean;
  hasNewer: boolean;
  retirements: TimelineRetirement[];
}

function firstOf<T>(iterable: Iterable<T>): T | undefined {
  for (const item of iterable) return item;
  return undefined;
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

/**
 * Shared row-count and serialized JSON array byte meter used across backward selection,
 * prompt-jump right-extension, and forward catch-up. Enforces the 1-item progress floor.
 */
class PageBudgetMeter {
  private arrayBytes = 2; // "[]"
  private rowCount = 0;

  constructor(
    private readonly budget: TimelinePageBudget,
    private readonly rowCap: number,
  ) {}

  hasItemCapacity(otherItems = 0): boolean {
    return this.rowCount + otherItems < this.rowCap;
  }

  tryAdmitRow(bytes: number, otherItems = 0): boolean {
    const comma = this.rowCount === 0 ? 0 : 1;
    const totalItems = this.rowCount + otherItems;
    if (
      totalItems > 0 &&
      (totalItems >= this.rowCap || this.arrayBytes + comma + bytes > this.budget.maxBytes)
    ) {
      return false;
    }
    this.arrayBytes += comma + bytes;
    this.rowCount += 1;
    return true;
  }
}

/** A meter that already holds `last`, the newest row of a `tail` or `before` page. */
function meterFrom(
  last: TimelinePageRowShape,
  input: ProjectedTimelinePageOptions,
  budget: TimelinePageBudget,
): PageBudgetMeter {
  const rowCap = input.wholeTurns ? budget.maxRows : resolveEffectiveLimit(input.limit, budget);
  const meter = new PageBudgetMeter(budget, rowCap);
  meter.tryAdmitRow(last.bytes);
  return meter;
}

/**
 * Walks backward from `last` strictly by row start, without chasing updated rows across earlier
 * history, and returns the page's start. Normal requests cap at `min(limit, R)` rows and `B` bytes;
 * `wholeTurns: true` extends to the turn start best-effort inside `(R, B)`.
 */
function extendBackward(
  source: TimelinePageSource,
  last: TimelinePageRowShape,
  meter: PageBudgetMeter,
  input: ProjectedTimelinePageOptions,
  budget: TimelinePageBudget,
): number {
  const targetRows = resolveEffectiveLimit(input.limit, budget);
  let first = last;
  let rows = 1;
  for (const row of source.shapesAtOrBefore(last.seqStart - 1)) {
    if (rows >= targetRows && (!input.wholeTurns || !continuesShape(row, first))) break;
    if (!meter.tryAdmitRow(row.bytes)) break;
    first = row;
    rows += 1;
  }
  return input.legacyPages ? legacyPageStart(source, first.seqStart, input) : first.seqStart;
}

/** Walks forward from `last` to the end of its turn inside `(R, B)` and returns the page's end. */
function extendToTurnEnd(
  source: TimelinePageSource,
  last: TimelinePageRowShape,
  meter: PageBudgetMeter,
  maxSeq: number,
): number {
  let previous = last;
  for (const row of source.shapesAfter(last.seqStart)) {
    if (!continuesShape(previous, row) || !meter.tryAdmitRow(row.bytes)) return row.seqStart - 1;
    previous = row;
  }
  return maxSeq;
}

function selectTail(
  source: TimelinePageSource,
  input: ProjectedTimelinePageOptions,
  budget: TimelinePageBudget,
): ProjectedTimelinePageSelection {
  const last = firstOf(source.shapesAtOrBefore(input.bounds.maxSeq))!;
  const start = extendBackward(source, last, meterFrom(last, input, budget), input, budget);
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
  const meter = new PageBudgetMeter(budget, resolveEffectiveLimit(input.limit, budget));
  const anchors = new Set<number>();
  const covered: TimelineSeqRange[] = [];
  const retirements: TimelineRetirement[] = [];
  for (const range of source.sourceRangesFrom(startSeq)) {
    if (range.startSeq > input.bounds.maxSeq) break;
    if (range.rowSeqStart !== null) {
      if (!anchors.has(range.rowSeqStart)) {
        if (!meter.tryAdmitRow(source.rowBytesAt(range.rowSeqStart), retirements.length)) break;
        anchors.add(range.rowSeqStart);
      }
    } else {
      // Each retirement counts toward the limit, so a page stays bounded however many it crosses.
      if (!meter.hasItemCapacity(retirements.length)) break;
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
  const last = endSeq >= input.bounds.minSeq ? firstOf(source.shapesAtOrBefore(endSeq)) : undefined;
  // No active row starts by `endSeq`, as when a rewind retired everything before the cursor.
  if (!last) {
    return {
      entries: [],
      startSeq: null,
      endSeq: null,
      hasOlder: false,
      hasNewer: true,
      retirements: [],
    };
  }
  const meter = meterFrom(last, input, budget);
  // A prompt jump lands on `last`. Its turn takes the budget first, so a large earlier turn cannot
  // crowd out the reply.
  const selectedEnd =
    input.wholeTurns && input.mergeWindow
      ? extendToTurnEnd(source, last, meter, input.bounds.maxSeq)
      : endSeq;
  const start = extendBackward(source, last, meter, input, budget);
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
  const budget = input.legacyPages ? LEGACY_TIMELINE_PAGE_BUDGET : TIMELINE_PAGE_BUDGET;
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
