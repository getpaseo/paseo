import {
  continuesTimelineTurn,
  findTimelineTurnFooter,
  continuesMetricTurn,
  isTimelineTurnTrigger,
} from "@getpaseo/protocol/timeline-turn";
import type {
  AgentMetric,
  AgentProvider,
  AgentTimelineItem,
  ToolCallDetail,
} from "./agent-sdk-types.js";
import { timelineItemIdentity } from "@getpaseo/protocol/timeline-identity";

import type { AgentTimelineRow } from "./agent-timeline-store-types.js";
import {
  STREAMED_TEXT_TRUNCATED,
  appendStreamedTextState,
  extractStreamedText,
  jsonStringContentBytes,
  limitAgentTimelineItemContent,
} from "./agent-timeline-content.js";
import { continuesAssistantMessage, lastAssistantMessageText } from "./assistant-message.js";

export type TimelineProjectionMode = "canonical" | "projected";

export interface TimelineSeqRange {
  startSeq: number;
  endSeq: number;
}

export type TimelineProjectionKind =
  | "assistant_merge"
  | "reasoning_merge"
  | "tool_lifecycle"
  | "identity";
export type TimelineLimitDirection = "tail" | "before" | "after";

export interface TimelineProjectionEntry {
  item: AgentTimelineItem;
  provider?: AgentProvider;
  turnId?: string;
  providerMessageId?: string;
  providerPromptText?: string;
  rejected?: boolean;
  turnMetrics?: AgentMetric[];
  timestamp: string;
  seqStart: number;
  seqEnd: number;
  sourceSeqRanges: TimelineSeqRange[];
  collapsed: TimelineProjectionKind[];
}

type WorkingEntry = TimelineProjectionEntry;
interface ProjectedWindowSelection {
  projectedEntries: TimelineProjectionEntry[];
  selectedRows: AgentTimelineRow[];
  minSeq: number | null;
  maxSeq: number | null;
}

export interface ProjectedTimelinePageSelection {
  entries: TimelineProjectionEntry[];
  startSeq: number | null;
  endSeq: number | null;
  hasOlder: boolean;
  hasNewer: boolean;
  /** Retirements whose seq lies in the page's span, coalesced; see `TimelineProjection.retire`. */
  retirements: TimelineRetirement[];
}

/**
 * A rewind's record: the rows anchored in `[retireFromSeq, seq)` left the active conversation.
 * `seq` is the retirement's own position in the change sequence.
 */
export interface TimelineRetirement {
  seq: number;
  retireFromSeq: number;
}

function appendSeqToRanges(ranges: TimelineSeqRange[], seq: number): TimelineSeqRange[] {
  if (ranges.length === 0) {
    return [{ startSeq: seq, endSeq: seq }];
  }

  const next = [...ranges];
  const last = next[next.length - 1];
  if (!last) {
    return [{ startSeq: seq, endSeq: seq }];
  }

  if (seq <= last.endSeq + 1) {
    next[next.length - 1] = { ...last, endSeq: Math.max(last.endSeq, seq) };
    return next;
  }

  next.push({ startSeq: seq, endSeq: seq });
  return next;
}

function mergeSeqRanges(
  existing: TimelineSeqRange[],
  incoming: TimelineSeqRange[],
): TimelineSeqRange[] {
  let merged = [...existing];
  for (const range of incoming) {
    for (let seq = range.startSeq; seq <= range.endSeq; seq += 1) {
      merged = appendSeqToRanges(merged, seq);
    }
  }
  return merged;
}

function mergeToolCallDetail(existing: ToolCallDetail, incoming: ToolCallDetail): ToolCallDetail {
  if (existing.type === "unknown" && incoming.type !== "unknown") {
    return incoming;
  }
  if (incoming.type === "unknown" && existing.type !== "unknown") {
    return existing;
  }
  return incoming;
}

/** Fold a later update for the same tool call into the one it follows. */
export function mergeToolCallItems(
  existing: Extract<AgentTimelineItem, { type: "tool_call" }>,
  incoming: Extract<AgentTimelineItem, { type: "tool_call" }>,
): Extract<AgentTimelineItem, { type: "tool_call" }> {
  const mergedDetail = mergeToolCallDetail(existing.detail, incoming.detail);
  const mergedMetadata =
    existing.metadata || incoming.metadata
      ? { ...existing.metadata, ...incoming.metadata }
      : undefined;

  const merged: Extract<AgentTimelineItem, { type: "tool_call" }> = {
    ...existing,
    ...incoming,
    detail: mergedDetail,
    metadata: mergedMetadata,
  };

  if (incoming.status === "failed") {
    merged.error = incoming.error;
  } else if (incoming.status === "completed" || incoming.status === "canceled") {
    merged.error = null;
  } else if (incoming.error !== undefined) {
    merged.error = incoming.error;
  }

  return merged;
}

function makeCanonicalEntries(rows: readonly AgentTimelineRow[]): WorkingEntry[] {
  return rows.map((row) => {
    if ("seqStart" in row) return { ...(row as ProjectedTimelineRow) };
    return {
      item: row.item,
      timestamp: row.timestamp,
      ...(row.provider ? { provider: row.provider } : {}),
      ...(row.turnId ? { turnId: row.turnId } : {}),
      ...(row.providerMessageId ? { providerMessageId: row.providerMessageId } : {}),
      ...(row.providerPromptText !== undefined
        ? { providerPromptText: row.providerPromptText }
        : {}),
      ...(row.rejected ? { rejected: true } : {}),
      ...(row.turnMetrics ? { turnMetrics: row.turnMetrics } : {}),
      seqStart: row.seq,
      seqEnd: row.seq,
      sourceSeqRanges: [{ startSeq: row.seq, endSeq: row.seq }],
      collapsed: [],
    };
  });
}

function mergeIdentityMetadata(
  existing: WorkingEntry,
  entry: WorkingEntry,
  collapseKind: TimelineProjectionKind,
): Pick<WorkingEntry, "sourceSeqRanges" | "collapsed"> {
  return {
    sourceSeqRanges: mergeSeqRanges(existing.sourceSeqRanges, entry.sourceSeqRanges),
    collapsed: existing.collapsed.includes(collapseKind)
      ? existing.collapsed
      : [...existing.collapsed, collapseKind],
  };
}

function mergeIdentityEntries(existing: WorkingEntry, entry: WorkingEntry): WorkingEntry | null {
  switch (entry.item.type) {
    case "tool_call":
      if (existing.item.type !== "tool_call" || existing.turnId !== entry.turnId) return null;
      return {
        ...existing,
        item: mergeToolCallItems(existing.item, entry.item),
        timestamp: entry.timestamp,
        seqEnd: Math.max(existing.seqEnd, entry.seqEnd),
        ...(entry.turnMetrics ? { turnMetrics: entry.turnMetrics } : {}),
        ...mergeIdentityMetadata(existing, entry, "tool_lifecycle"),
      };
    case "plugin":
      if (existing.item.type !== "plugin") return null;
      return {
        ...(existing.turnId === entry.turnId && existing.turnMetrics
          ? { turnMetrics: existing.turnMetrics }
          : {}),
        ...entry,
        seqStart: existing.seqStart,
        ...mergeIdentityMetadata(existing, entry, "identity"),
      };
    default:
      return null;
  }
}

function collapseByIdentity(entries: readonly WorkingEntry[]): WorkingEntry[] {
  const output: WorkingEntry[] = [];
  const indexByIdentity = new Map<string, number>();

  for (const entry of entries) {
    const identity = timelineItemIdentity(entry.item);
    if (identity === null) {
      output.push(entry);
      continue;
    }

    const existingIndex = indexByIdentity.get(identity);
    if (existingIndex === undefined) {
      indexByIdentity.set(identity, output.length);
      output.push(entry);
      continue;
    }

    const existing = output[existingIndex];
    const merged = existing ? mergeIdentityEntries(existing, entry) : null;
    if (!merged) {
      indexByIdentity.set(identity, output.length);
      output.push(entry);
      continue;
    }
    output[existingIndex] = merged;
  }

  return output;
}

function mergeReasoningChunks(entries: readonly WorkingEntry[]): WorkingEntry[] {
  const output: WorkingEntry[] = [];

  for (const entry of entries) {
    const previous = output[output.length - 1];
    const shouldMerge =
      previous &&
      previous.item.type === "reasoning" &&
      entry.item.type === "reasoning" &&
      previous.seqEnd + 1 === entry.seqStart &&
      previous.turnId === entry.turnId;

    if (!shouldMerge || !previous) {
      output.push(entry);
      continue;
    }
    const previousReasoning = previous.item as Extract<AgentTimelineItem, { type: "reasoning" }>;
    const entryReasoning = entry.item as Extract<AgentTimelineItem, { type: "reasoning" }>;

    const collapsedKinds = new Set<TimelineProjectionKind>([
      ...previous.collapsed,
      ...entry.collapsed,
      "reasoning_merge",
    ]);

    output[output.length - 1] = {
      ...previous,
      item: {
        type: "reasoning",
        text: `${previousReasoning.text}${entryReasoning.text}`,
      },
      timestamp: entry.timestamp,
      seqEnd: entry.seqEnd,
      ...(entry.turnMetrics ? { turnMetrics: entry.turnMetrics } : {}),
      sourceSeqRanges: mergeSeqRanges(previous.sourceSeqRanges, entry.sourceSeqRanges),
      collapsed: Array.from(collapsedKinds),
    };
  }

  return output;
}

/**
 * The index of the row in `rows` that `entry` continues, or null when `entry` starts a new
 * row. A chunk continues the assistant message right before it. A chunk that carries a
 * provider message id also continues its message across notification/plugin rows that land
 * between chunks, but never crosses a user_message or tool_call boundary.
 */
function assistantContinuationIndex(
  rows: readonly WorkingEntry[],
  entry: WorkingEntry,
): number | null {
  if (entry.item.type !== "assistant_message") return null;
  let index = rows.length - 1;
  let coveredThrough = rows[index]?.seqEnd ?? Number.NEGATIVE_INFINITY;
  while (index >= 0 && isAssistantStreamInterruption(rows[index].item)) {
    index -= 1;
    coveredThrough = Math.max(coveredThrough, rows[index]?.seqEnd ?? coveredThrough);
  }
  const previous = rows[index];
  if (!previous || !continuesAssistantMessage(previous, entry)) return null;
  const skipsRow = index < rows.length - 1;
  // A notice can interrupt a stream, but only the same provider message can join across it.
  if (
    skipsRow &&
    (entry.item.messageId === undefined ||
      previous.item.type !== "assistant_message" ||
      previous.item.messageId !== entry.item.messageId)
  ) {
    return null;
  }
  return coveredThrough + 1 === entry.seqStart ? index : null;
}

function isAssistantStreamInterruption(item: AgentTimelineItem): boolean {
  return item.type === "notification" || item.type === "plugin";
}

export function mergeAssistantEntries(
  previous: ProjectedTimelineRow,
  entry: ProjectedTimelineRow,
): ProjectedTimelineRow;
export function mergeAssistantEntries(previous: WorkingEntry, entry: WorkingEntry): WorkingEntry;
export function mergeAssistantEntries(previous: WorkingEntry, entry: WorkingEntry): WorkingEntry {
  const previousAssistant = previous.item as Extract<
    AgentTimelineItem,
    { type: "assistant_message" }
  >;
  const entryAssistant = entry.item as Extract<AgentTimelineItem, { type: "assistant_message" }>;

  const collapsedKinds = new Set<TimelineProjectionKind>([
    ...previous.collapsed,
    ...entry.collapsed,
    "assistant_merge",
  ]);

  return {
    ...previous,
    item: {
      type: "assistant_message",
      text: `${previousAssistant.text}${entryAssistant.text}`,
      ...(previousAssistant.messageId ? { messageId: previousAssistant.messageId } : {}),
    },
    timestamp: entry.timestamp,
    seqEnd: Math.max(previous.seqEnd, entry.seqEnd),
    sourceSeqRanges: mergeSeqRanges(previous.sourceSeqRanges, entry.sourceSeqRanges),
    collapsed: Array.from(collapsedKinds),
    // The turn's stats ride on its last row, which is the later chunk of a merged message.
    ...(entry.turnMetrics ? { turnMetrics: entry.turnMetrics } : {}),
  };
}

function mergeAssistantChunks(entries: readonly WorkingEntry[]): WorkingEntry[] {
  const output: WorkingEntry[] = [];

  for (const entry of entries) {
    const index = assistantContinuationIndex(output, entry);
    if (index === null) {
      output.push(entry);
      continue;
    }
    output[index] = mergeAssistantEntries(output[index], entry);
  }

  return output;
}

/** A retained item. `seq` is its latest source event, not its display anchor. */
export type ProjectedTimelineRow = AgentTimelineRow & TimelineProjectionEntry;

export interface ProjectedTimelinePageOptions {
  wholeTurns?: boolean;
  bounds: { minSeq: number; maxSeq: number };
  direction: TimelineLimitDirection;
  cursorSeq?: number;
  limit?: number;
}

/**
 * How a new source row lands in a projection:
 * - `identity`: it updates `identityRow`, the active row with the same item identity;
 * - `adjacent`: it continues `lastRow`, the last active row (streamed assistant or reasoning text);
 * - `new`: it becomes a new last row.
 * The result is the whole projected row. For `adjacent`, a merged text is `lastRow`'s text followed
 * by the new chunk, so a `lastRow` passed with empty text yields the chunk alone.
 */
export type TimelineRowFold =
  | { kind: "identity"; row: ProjectedTimelineRow }
  | { kind: "adjacent"; row: ProjectedTimelineRow }
  | { kind: "new"; row: ProjectedTimelineRow };

export function foldTimelineRow(input: {
  row: AgentTimelineRow;
  /** The row the projection holds for `timelineItemIdentity(row.item)`, if any. */
  identityRow: ProjectedTimelineRow | undefined;
  lastRow: ProjectedTimelineRow | undefined;
}): TimelineRowFold {
  const entry = makeCanonicalEntries([input.row])[0];
  const merged = input.identityRow ? mergeIdentityEntries(input.identityRow, entry) : null;
  if (merged) {
    return {
      kind: "identity",
      row: { ...merged, item: limitAgentTimelineItemContent(merged.item), seq: merged.seqEnd },
    };
  }
  const previous = input.lastRow;
  const adjacent = previous
    ? mergeReasoningChunks(mergeAssistantChunks([previous, entry]))
    : [entry];
  if (previous && adjacent.length === 1) {
    return { kind: "adjacent", row: { ...adjacent[0], seq: adjacent[0].seqEnd } };
  }
  return { kind: "new", row: { ...entry, seq: entry.seqEnd } };
}

/**
 * Merges neighbouring retirements that no active row separates. Merging keeps the meaning (drop
 * rows anchored in `[retireFromSeq, seq)`) and bounds the count by the active rows in the span.
 */
export function coalesceTimelineRetirements(
  retirements: readonly TimelineRetirement[],
  hasActiveAnchorIn: (startSeq: number, endSeq: number) => boolean,
): TimelineRetirement[] {
  const coalesced: TimelineRetirement[] = [];
  for (const retirement of retirements) {
    const previous = coalesced.at(-1);
    if (previous && !hasActiveAnchorIn(previous.seq, retirement.retireFromSeq)) {
      coalesced[coalesced.length - 1] = {
        seq: retirement.seq,
        retireFromSeq: Math.min(previous.retireFromSeq, retirement.retireFromSeq),
      };
      continue;
    }
    coalesced.push({ ...retirement });
  }
  return coalesced;
}

/** Owns projected state; source events are consumed, never retained. */
export class TimelineProjection {
  private readonly rows: ProjectedTimelineRow[] = [];
  private readonly identities = new Map<string, number>();
  // Disjoint source-coverage spans in display order. A tail starting inside a
  // span must include its first anchor to cover interleaved lifecycle updates.
  private readonly spans: { start: number; endSeq: number }[] = [];

  // Every source seq in order. `rowIndex` -1 marks seqs covered without an active row: the rows a
  // rewind retired, and each retirement's own seq. Forward pages advance through them.
  private readonly sourceRanges: { startSeq: number; endSeq: number; rowIndex: number }[] = [];
  private readonly retirements: TimelineRetirement[] = [];
  private readonly retiredIdentities = new Set<string>();
  private readonly retiredTurnIds = new Set<string>();
  // Tracks retained JSON content bytes per chunk (matching SQLite; STREAMED_TEXT_TRUNCATED when
  // truncated) so streaming is O(1) per chunk and split surrogate pairs truncate identically.
  private readonly textContentBytes = new Map<number, number>();
  private activeSegmentStartSeq = 0;

  constructor(rows: readonly AgentTimelineRow[] = []) {
    for (const row of rows) this.appendProjected(row);
    for (const [rowIndex, row] of this.rows.entries()) {
      for (const range of row.sourceSeqRanges) this.sourceRanges.push({ ...range, rowIndex });
    }
    this.sourceRanges.sort((a, b) => a.startSeq - b.startSeq);
  }

  append(row: AgentTimelineRow): ProjectedTimelineRow {
    const rowIndex = this.appendProjected(row);
    const last = this.sourceRanges.at(-1);
    if (last && last.rowIndex === rowIndex && last.endSeq + 1 === row.seq) {
      last.endSeq = row.seq;
    } else {
      this.sourceRanges.push({ startSeq: row.seq, endSeq: row.seq, rowIndex });
    }
    return { ...this.rows[rowIndex] };
  }

  private appendProjected(row: AgentTimelineRow): number {
    const identity = timelineItemIdentity(row.item);
    const index = identity === null ? undefined : this.identities.get(identity);
    const last = this.rows.at(-1);
    const isTextRow = row.item.type === "assistant_message" || row.item.type === "reasoning";
    // Pass an empty-text placeholder when folding text rows so already-truncated or large
    // accumulated text is never re-concatenated before checking the byte budget.
    const lastForFold =
      isTextRow &&
      last &&
      (last.item.type === "assistant_message" || last.item.type === "reasoning")
        ? { ...last, item: { ...last.item, text: "" } }
        : last;
    const fold = foldTimelineRow({
      row,
      identityRow: index === undefined ? undefined : this.rows[index],
      lastRow: lastForFold,
    });
    if (fold.kind === "identity" && index !== undefined) {
      this.rows[index] = fold.row;
      this.extendSpan(index);
      return index;
    }
    if (fold.kind === "adjacent" && last) {
      this.rows[this.rows.length - 1] = this.boundMergedText(
        last,
        fold.row,
        extractStreamedText(row.item),
      );
      this.extendSpan(this.rows.length - 1);
      return this.rows.length - 1;
    }
    const entry = fold.row;
    const continued = assistantContinuationIndex(this.rows, entry);
    if (continued !== null) {
      const previous = this.rows[continued];
      const mergedText = mergeAssistantEntries(
        previous.item.type === "assistant_message"
          ? { ...previous, item: { ...previous.item, text: "" } }
          : previous,
        entry,
      );
      this.rows[continued] = this.boundMergedText(
        previous,
        { ...mergedText, seq: mergedText.seqEnd },
        extractStreamedText(entry.item),
      );
      this.extendSpan(continued);
      return continued;
    }
    if (entry.item.type === "provider_switch") {
      this.resetProviderSegment(entry.seqStart);
    }
    const boundedEntry = this.boundNewTextRow(entry);
    if (identity !== null) this.identities.set(identity, this.rows.length);
    this.rows.push(boundedEntry);
    const lastSpan = this.spans.at(-1);
    if (lastSpan && lastSpan.endSeq >= boundedEntry.seqStart) {
      lastSpan.endSeq = Math.max(lastSpan.endSeq, boundedEntry.seqEnd);
    } else {
      this.spans.push({ start: this.rows.length - 1, endSeq: boundedEntry.seqEnd });
    }
    return this.rows.length - 1;
  }

  private boundNewTextRow(entry: ProjectedTimelineRow): ProjectedTimelineRow {
    if (entry.item.type !== "assistant_message" && entry.item.type !== "reasoning") {
      return entry;
    }
    const state = appendStreamedTextState({
      item: entry.item,
      chunk: entry.item.text,
      previousBytes: 0,
    });
    this.textContentBytes.set(entry.seqStart, state.nextBytes);
    if (!state.truncated) return entry;
    return {
      ...entry,
      item: { ...entry.item, text: `${state.text}${state.marker}` },
    };
  }

  private boundMergedText(
    previous: ProjectedTimelineRow,
    merged: ProjectedTimelineRow,
    incomingText: string,
  ): ProjectedTimelineRow {
    if (
      (previous.item.type !== "assistant_message" && previous.item.type !== "reasoning") ||
      (merged.item.type !== "assistant_message" && merged.item.type !== "reasoning")
    ) {
      return merged;
    }
    const previousBytes =
      this.textContentBytes.get(previous.seqStart) ?? jsonStringContentBytes(previous.item.text);
    const state = appendStreamedTextState({
      item: merged.item,
      chunk: incomingText,
      previousBytes,
    });
    this.textContentBytes.set(previous.seqStart, state.nextBytes);
    if (previousBytes === STREAMED_TEXT_TRUNCATED) {
      return { ...merged, item: { ...previous.item } };
    }
    return {
      ...merged,
      item: {
        ...merged.item,
        text: `${previous.item.text}${state.text}${state.marker}`,
      },
    };
  }

  private spanIndex(rowIndex: number): number {
    let low = 0;
    let high = this.spans.length;
    while (low + 1 < high) {
      const middle = (low + high) >>> 1;
      if (this.spans[middle].start <= rowIndex) low = middle;
      else high = middle;
    }
    return low;
  }

  private extendSpan(rowIndex: number): void {
    const index = this.spanIndex(rowIndex);
    const span = this.spans[index];
    span.endSeq = Math.max(span.endSeq, this.rows[rowIndex].seqEnd);
    let end = index + 1;
    while (end < this.spans.length && this.rows[this.spans[end].start].seqStart <= span.endSeq) {
      span.endSeq = Math.max(span.endSeq, this.spans[end].endSeq);
      end++;
    }
    this.spans.splice(index + 1, end - index - 1);
  }

  getRows(): ProjectedTimelineRow[] {
    return this.rows.map((row) => ({ ...row }));
  }

  /**
   * Active projected rows anchored strictly before `beforeSeq` (or from the newest row when
   * omitted), newest first, without copying the full history.
   */
  rowsBefore(options: { beforeSeq?: number; limit: number }): ProjectedTimelineRow[] {
    return sliceProjectedRowsBefore(this.rows, options);
  }

  /**
   * Active projected rows anchored strictly after `afterSeq` (or from the oldest row when omitted),
   * oldest first, without copying the full history.
   */
  rowsAfter(options: { afterSeq?: number; limit: number }): ProjectedTimelineRow[] {
    return sliceProjectedRowsAfter(this.rows, options);
  }

  /**
   * Whether a new source row belongs to retired history: late output of a turn with no active
   * rows left, or a late update to a retired tool call. An update to an active item is never
   * retired, and plugin rows may reuse stable ids in later turns.
   */
  isRetired(row: Pick<AgentTimelineRow, "item" | "turnId">): boolean {
    if (row.turnId !== undefined && this.retiredTurnIds.has(row.turnId)) return true;
    const identity = timelineItemIdentity(row.item);
    if (identity === null || this.identities.has(identity)) return false;
    return this.retiredIdentities.has(identity);
  }

  /**
   * Starts a fresh provider segment at `markerSeq`. Tool-call live identities and retired keys from
   * the closed previous provider session are cleared so IDs in the new session cannot collide.
   */
  private resetProviderSegment(markerSeq: number): void {
    this.activeSegmentStartSeq = markerSeq;
    for (const [identity, rowIndex] of this.identities) {
      if (this.rows[rowIndex]?.item.type === "tool_call") {
        this.identities.delete(identity);
      }
    }
    this.retiredIdentities.clear();
    this.retiredTurnIds.clear();
  }

  getActiveSegmentStartSeq(): number {
    return this.activeSegmentStartSeq;
  }

  /**
   * Retires the active rows anchored at or after `retireFromSeq`. Rows are in anchor order, so they
   * form the display suffix. Their source seqs and the retirement's own seq stay covered.
   */
  retire(retirement: TimelineRetirement): ProjectedTimelineRow[] {
    const cut = this.firstRowAnchoredAtOrAfter(retirement.retireFromSeq);
    const retired = this.rows.splice(cut);
    const activeTurnIds = new Set(
      this.rows.filter((row) => row.seqStart > this.activeSegmentStartSeq).map((row) => row.turnId),
    );
    for (const row of retired) {
      this.textContentBytes.delete(row.seqStart);
      if (row.item.type === "tool_call") {
        const identity = timelineItemIdentity(row.item);
        if (identity !== null) this.retiredIdentities.add(identity);
      }
      if (row.turnId !== undefined && !activeTurnIds.has(row.turnId)) {
        this.retiredTurnIds.add(row.turnId);
      }
    }
    for (const [identity, index] of this.identities) {
      if (index >= cut) this.identities.delete(identity);
    }
    while (this.spans.length > 0 && this.spans[this.spans.length - 1].start >= cut)
      this.spans.pop();
    const lastSpan = this.spans.at(-1);
    if (lastSpan) {
      lastSpan.endSeq = 0;
      for (let index = lastSpan.start; index < cut; index++) {
        lastSpan.endSeq = Math.max(lastSpan.endSeq, this.rows[index].seqEnd);
      }
    }
    for (const range of this.sourceRanges) {
      if (range.rowIndex >= cut) range.rowIndex = -1;
    }
    this.sourceRanges.push({ startSeq: retirement.seq, endSeq: retirement.seq, rowIndex: -1 });
    this.retirements.push({ ...retirement });
    return retired;
  }

  private firstRowAnchoredAtOrAfter(seq: number): number {
    return firstRowAnchoredAtOrAfter(this.rows, seq);
  }

  /**
   * Retirements with seq in `[startSeq, endSeq]`, merging neighbours that no active row separates.
   * Merging keeps the meaning (drop rows anchored in `[retireFromSeq, seq)`) and bounds the count
   * by the active rows in the span, so a page never carries an unbounded list.
   */
  private retirementsInSpan(startSeq: number, endSeq: number): TimelineRetirement[] {
    let low = 0;
    let high = this.retirements.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.retirements[middle].seq < startSeq) low = middle + 1;
      else high = middle;
    }
    const inSpan: TimelineRetirement[] = [];
    for (let index = low; index < this.retirements.length; index++) {
      const retirement = this.retirements[index];
      if (retirement.seq > endSeq) break;
      inSpan.push(retirement);
    }
    return this.coalesceRetirements(inSpan);
  }

  private coalesceRetirements(retirements: readonly TimelineRetirement[]): TimelineRetirement[] {
    return coalesceTimelineRetirements(retirements, (startSeq, endSeq) =>
      this.hasActiveAnchorIn(startSeq, endSeq),
    );
  }

  private hasActiveAnchorIn(startSeq: number, endSeq: number): boolean {
    const index = this.firstRowAnchoredAtOrAfter(startSeq);
    return index < this.rows.length && this.rows[index].seqStart < endSeq;
  }

  get size(): number {
    return this.rows.length;
  }

  selectPage(input: ProjectedTimelinePageOptions): ProjectedTimelinePageSelection {
    if (this.rows.length === 0 && this.sourceRanges.length > 0) {
      // Every row is retired. Forward pages still advance; a tail covers the whole window so a
      // client can apply the retirements to what it holds.
      if (input.direction === "after") return this.selectAfter(input);
      if (input.direction === "tail") {
        return {
          entries: [],
          startSeq: input.bounds.minSeq,
          endSeq: input.bounds.maxSeq,
          hasOlder: false,
          hasNewer: false,
          retirements: this.retirementsInSpan(input.bounds.minSeq, input.bounds.maxSeq),
        };
      }
    }
    if (this.rows.length === 0) {
      const cursor =
        input.cursorSeq ??
        (input.direction === "before" ? input.bounds.maxSeq + 1 : input.bounds.minSeq - 1);
      return {
        entries: [],
        startSeq: null,
        endSeq: null,
        hasOlder:
          input.direction === "after"
            ? cursor >= input.bounds.minSeq
            : input.direction === "before" && cursor > input.bounds.minSeq,
        hasNewer:
          input.direction === "after"
            ? cursor < input.bounds.maxSeq
            : input.direction === "before" && cursor <= input.bounds.maxSeq,
        retirements: [],
      };
    }
    switch (input.direction) {
      case "tail":
        return this.selectTail(input);
      case "after":
        return this.selectAfter(input);
      case "before":
        return this.selectBefore(input);
    }
  }

  private selectTail(input: ProjectedTimelinePageOptions): ProjectedTimelinePageSelection {
    const limit = Math.max(0, Math.floor(input.limit ?? 0));
    const requestedStart = limit === 0 ? 0 : Math.max(0, this.rows.length - limit);
    const coveredStart = this.spans[this.spanIndex(requestedStart)].start;
    const start = input.wholeTurns ? this.wholeTurnWindowStart(coveredStart) : coveredStart;
    return {
      entries: this.rows.slice(start),
      startSeq: this.rows[start].seqStart,
      endSeq: input.bounds.maxSeq,
      hasOlder: start > 0,
      hasNewer: false,
      retirements: this.retirementsInSpan(this.rows[start].seqStart, input.bounds.maxSeq),
    };
  }

  private wholeTurnWindowStart(requestedStart: number): number {
    let start = requestedStart;
    for (;;) {
      while (start > 0 && continuesProjectedTurn(this.rows[start - 1], this.rows[start])) start--;
      // Source coverage can pull in an earlier tool and therefore its entire run.
      const coveredStart = this.spans[this.spanIndex(start)].start;
      if (coveredStart === start) return start;
      start = coveredStart;
    }
  }

  private selectAfter(input: ProjectedTimelinePageOptions): ProjectedTimelinePageSelection {
    const startSeq = Math.max(
      input.bounds.minSeq,
      (input.cursorSeq ?? input.bounds.minSeq - 1) + 1,
    );
    let low = 0;
    let high = this.sourceRanges.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.sourceRanges[middle].endSeq < startSeq) low = middle + 1;
      else high = middle;
    }
    const indexes = new Set<number>();
    const covered: TimelineSeqRange[] = [];
    const limit = Math.max(0, Math.floor(input.limit ?? 0));
    let retirementIndex = this.firstRetirementAtOrAfter(startSeq);
    const retirements: TimelineRetirement[] = [];
    for (let i = low; i < this.sourceRanges.length; i++) {
      const range = this.sourceRanges[i];
      if (range.startSeq > input.bounds.maxSeq) break;
      if (range.rowIndex >= 0) {
        indexes.add(range.rowIndex);
      } else {
        covered.push({ startSeq: Math.max(range.startSeq, startSeq), endSeq: range.endSeq });
        const retirement = this.retirements[retirementIndex];
        if (retirement && retirement.seq === range.startSeq) {
          retirements.push(retirement);
          retirementIndex++;
        }
      }
      // Each retirement counts toward the limit, so a page stays bounded however many it crosses.
      if (limit > 0 && indexes.size + retirements.length >= limit) break;
    }
    const entries = [...indexes].sort((a, b) => a - b).map((index) => this.rows[index]);
    const selected = selectProjectedEntriesAfter({
      entries,
      covered,
      startSeq,
      maxSeq: input.bounds.maxSeq,
      limit,
    });
    const endSeq = selected.endSeq;
    return {
      entries: selected.entries,
      startSeq: endSeq === null ? null : startSeq,
      endSeq,
      hasOlder: startSeq > input.bounds.minSeq,
      hasNewer: endSeq !== null && endSeq < input.bounds.maxSeq,
      retirements:
        endSeq === null
          ? []
          : this.coalesceRetirements(retirements.filter((retirement) => retirement.seq <= endSeq)),
    };
  }

  private firstRetirementAtOrAfter(seq: number): number {
    let low = 0;
    let high = this.retirements.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.retirements[middle].seq < seq) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  private selectBefore(input: ProjectedTimelinePageOptions): ProjectedTimelinePageSelection {
    const endSeq = Math.min(input.bounds.maxSeq, (input.cursorSeq ?? input.bounds.maxSeq + 1) - 1);
    let low = firstRowAnchoredAfter(this.rows, endSeq);
    // No active row starts by `endSeq`, as when a rewind retired everything before the cursor.
    if (endSeq >= input.bounds.minSeq && low > 0) {
      const limit = Math.max(0, Math.floor(input.limit ?? 0));
      const requestedStart = limit === 0 ? 0 : Math.max(0, low - limit);
      const start = input.wholeTurns ? this.wholeTurnWindowStart(requestedStart) : requestedStart;
      // Choose the window before extending the right edge, so a prompt jump
      // cannot lose its target when the next turn is arbitrarily large.
      if (input.wholeTurns && low > 0) {
        while (low < this.rows.length && continuesProjectedTurn(this.rows[low - 1], this.rows[low]))
          low++;
      }
      let selectedEnd = endSeq;
      if (input.wholeTurns)
        selectedEnd = low === this.rows.length ? input.bounds.maxSeq : this.rows[low].seqStart - 1;
      const pageStart = this.rows[start]?.seqStart ?? null;
      return {
        entries: this.rows.slice(start, low),
        startSeq: pageStart,
        endSeq: selectedEnd,
        hasOlder: start > 0,
        hasNewer: selectedEnd < input.bounds.maxSeq,
        retirements: pageStart === null ? [] : this.retirementsInSpan(pageStart, selectedEnd),
      };
    }
    return {
      entries: [],
      startSeq: null,
      endSeq: null,
      hasOlder: false,
      hasNewer: true,
      retirements: [],
    };
  }

  getLastItem(seq: number): AgentTimelineItem | null {
    const last = this.sourceRanges.at(-1);
    return last?.endSeq === seq && last.rowIndex >= 0 ? this.rows[last.rowIndex].item : null;
  }

  getLastAssistantMessage(turnId?: string): string | null {
    return lastAssistantMessageText(this.rows, turnId);
  }

  enrichSubmittedUserMessage(
    clientMessageId: string,
    providerMessageId: string,
    options?: { providerPromptText?: string },
  ): ProjectedTimelineRow | null {
    const index = this.rows.findIndex(
      (row) => row.item.type === "user_message" && row.item.clientMessageId === clientMessageId,
    );
    if (index < 0) return null;
    this.rows[index] = {
      ...this.rows[index],
      providerMessageId,
      ...(options?.providerPromptText !== undefined
        ? { providerPromptText: options.providerPromptText }
        : {}),
    };
    return { ...this.rows[index] };
  }

  /**
   * Puts a completed turn's metrics on the row the app hangs that turn's footer on.
   * Returns null when the turn has no such row.
   */
  stampTurnMetrics(metrics: AgentMetric[], turnId?: string): ProjectedTimelineRow | null {
    let last = this.lastRowIndexOfTurn(turnId);
    if (last === null) return null;
    const origin = this.rows[last];
    while (last + 1 < this.rows.length) {
      const row = this.rows[last + 1];
      if (!continuesMetricTurn(origin.turnId, row.turnId, isTimelineTurnTrigger(row.item))) break;
      last++;
    }
    const index = findTimelineTurnFooter(this.rowsEndingAt(last));
    if (index === null) return null;
    this.rows[index] = { ...this.rows[index], turnMetrics: metrics };
    return { ...this.rows[index] };
  }

  private *rowsEndingAt(last: number) {
    for (let position = last; position >= 0; position--) {
      const { item, turnId } = this.rows[position];
      yield { position, type: item.type, turnId, isTrigger: isTimelineTurnTrigger(item) };
    }
  }

  private lastRowIndexOfTurn(turnId: string | undefined): number | null {
    const tail = this.rows.length - 1;
    if (tail < 0) return null;
    if (turnId === undefined) return tail;
    const index = this.rows.findLastIndex(
      (row) => row.seqStart > this.activeSegmentStartSeq && row.turnId === turnId,
    );
    if (index >= 0) return index;
    // Rows replayed from provider history carry no turn id, so the turn is the
    // trailing one. A tail owned by another turn means this turn wrote no rows.
    return this.rows[tail].seqStart > this.activeSegmentStartSeq &&
      this.rows[tail].turnId === undefined
      ? tail
      : null;
  }
}

export function firstRowAnchoredAtOrAfter(
  rows: readonly Pick<ProjectedTimelineRow, "seqStart">[],
  seq: number,
): number {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (rows[middle].seqStart < seq) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function firstRowAnchoredAfter(
  rows: readonly Pick<ProjectedTimelineRow, "seqStart">[],
  seq: number,
): number {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (rows[middle].seqStart <= seq) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * Slices active projected rows strictly before `beforeSeq` (or from the end when omitted), newest
 * first, touching only O(log N + limit) entries of `rows`.
 */
export function sliceProjectedRowsBefore(
  rows: readonly ProjectedTimelineRow[],
  options: { beforeSeq?: number; limit: number },
): ProjectedTimelineRow[] {
  const limit = Math.max(0, Math.floor(options.limit));
  if (limit === 0 || rows.length === 0) return [];
  const end =
    options.beforeSeq === undefined
      ? rows.length
      : firstRowAnchoredAtOrAfter(rows, options.beforeSeq);
  const start = Math.max(0, end - limit);
  const result: ProjectedTimelineRow[] = [];
  for (let index = end - 1; index >= start; index -= 1) {
    result.push({ ...rows[index] });
  }
  return result;
}

/**
 * Slices active projected rows strictly after `afterSeq` (or from the start when omitted), oldest
 * first, touching only O(log N + limit) entries of `rows`.
 */
export function sliceProjectedRowsAfter(
  rows: readonly ProjectedTimelineRow[],
  options: { afterSeq?: number; limit: number },
): ProjectedTimelineRow[] {
  const limit = Math.max(0, Math.floor(options.limit));
  if (limit === 0 || rows.length === 0) return [];
  const start = options.afterSeq === undefined ? 0 : firstRowAnchoredAfter(rows, options.afterSeq);
  const end = Math.min(rows.length, start + limit);
  const result: ProjectedTimelineRow[] = [];
  for (let index = start; index < end; index += 1) {
    result.push({ ...rows[index] });
  }
  return result;
}

export function projectTimelineRows(input: {
  rows: readonly AgentTimelineRow[];
  mode: TimelineProjectionMode;
}): TimelineProjectionEntry[] {
  const canonical = makeCanonicalEntries(input.rows);
  if (input.mode === "canonical") {
    return canonical;
  }

  const toolCollapsed = collapseByIdentity(canonical);
  const assistantMerged = mergeAssistantChunks(toolCollapsed);
  return mergeReasoningChunks(assistantMerged);
}

/**
 * Select a timeline window based on projected-entry count, then map it back to
 * contiguous canonical rows. This avoids cutting through merged assistant
 * chunks when callers request canonical rows with a bounded limit.
 */
export function selectTimelineWindowByProjectedLimit(input: {
  rows: readonly AgentTimelineRow[];
  direction: TimelineLimitDirection;
  limit: number;
}): ProjectedWindowSelection {
  const { rows, direction } = input;
  const limit = Math.max(0, Math.floor(input.limit));
  const canonical = makeCanonicalEntries(rows);
  const projectedAll = mergeReasoningChunks(mergeAssistantChunks(collapseByIdentity(canonical)));

  if (projectedAll.length === 0) {
    return {
      projectedEntries: [],
      selectedRows: [],
      minSeq: null,
      maxSeq: null,
    };
  }

  let projectedEntries: typeof projectedAll;
  if (limit === 0 || limit >= projectedAll.length) {
    projectedEntries = projectedAll;
  } else if (direction === "after") {
    projectedEntries = projectedAll.slice(0, limit);
  } else {
    projectedEntries = projectedAll.slice(projectedAll.length - limit);
  }

  if (projectedEntries.length === 0) {
    return {
      projectedEntries: [],
      selectedRows: [],
      minSeq: null,
      maxSeq: null,
    };
  }

  const computeWindowBounds = (entries: readonly TimelineProjectionEntry[]) => {
    let minSeq = Number.POSITIVE_INFINITY;
    let maxSeq = Number.NEGATIVE_INFINITY;
    for (const entry of entries) {
      if (entry.seqStart < minSeq) {
        minSeq = entry.seqStart;
      }
      if (entry.seqEnd > maxSeq) {
        maxSeq = entry.seqEnd;
      }
    }
    return { minSeq, maxSeq };
  };

  let { minSeq, maxSeq } = computeWindowBounds(projectedEntries);
  let expandedEntries = projectedEntries;

  // Expand to include any projected entries that overlap the selected canonical
  // range. Tool lifecycle collapse can produce non-monotonic seqEnd values,
  // which would otherwise create cursor gaps.
  for (let iteration = 0; iteration < projectedAll.length + 1; iteration += 1) {
    const overlapping = projectedAll.filter(
      (entry) => entry.seqStart <= maxSeq && entry.seqEnd >= minSeq,
    );
    const nextBounds = computeWindowBounds(overlapping);
    if (
      overlapping.length === expandedEntries.length &&
      nextBounds.minSeq === minSeq &&
      nextBounds.maxSeq === maxSeq
    ) {
      expandedEntries = overlapping;
      break;
    }
    expandedEntries = overlapping;
    minSeq = nextBounds.minSeq;
    maxSeq = nextBounds.maxSeq;
  }

  const selectedRows = rows.filter((row) => row.seq >= minSeq && row.seq <= maxSeq);

  return {
    projectedEntries: expandedEntries,
    selectedRows,
    minSeq: Number.isFinite(minSeq) ? minSeq : null,
    maxSeq: Number.isFinite(maxSeq) ? maxSeq : null,
  };
}

function firstSourceSeqInRange(
  entry: TimelineProjectionEntry,
  startSeq: number,
  endSeq: number,
): number | null {
  for (const range of entry.sourceSeqRanges) {
    const firstSeq = Math.max(range.startSeq, startSeq);
    if (firstSeq <= Math.min(range.endSeq, endSeq)) return firstSeq;
  }
  return null;
}

interface ProjectedEntryCandidate {
  entry: TimelineProjectionEntry;
  index: number;
  firstSourceSeq: number;
}

export function selectProjectedEntriesAfter(input: {
  entries: readonly TimelineProjectionEntry[];
  /** Seqs covered without an active row; they advance the cursor but add no entry. */
  covered?: readonly TimelineSeqRange[];
  startSeq: number;
  maxSeq: number;
  limit: number;
}): { entries: TimelineProjectionEntry[]; endSeq: number | null } {
  const eligible = input.entries
    .map((entry, index) => ({
      entry,
      index,
      firstSourceSeq: firstSourceSeqInRange(entry, input.startSeq, input.maxSeq),
    }))
    .filter((candidate): candidate is ProjectedEntryCandidate => candidate.firstSourceSeq !== null)
    .sort((left, right) => left.firstSourceSeq - right.firstSourceSeq || left.index - right.index);
  const selected = input.limit === 0 ? eligible : eligible.slice(0, input.limit);
  const selectedEntries = selected
    .sort((left, right) => left.index - right.index)
    .map((candidate) => candidate.entry);
  const covered = input.covered ?? [];
  if (selectedEntries.length === 0 && covered.length === 0) return { entries: [], endSeq: null };

  const selectedRanges = [
    ...selectedEntries.flatMap((entry) => entry.sourceSeqRanges),
    ...covered,
  ].sort((left, right) => left.startSeq - right.startSeq || left.endSeq - right.endSeq);
  // Wide projected entries can include future, discontiguous source ranges. The
  // page cursor advances only through source rows covered without a gap.
  let endSeq = input.startSeq - 1;
  for (const range of selectedRanges) {
    if (range.endSeq <= endSeq) continue;
    if (range.startSeq > endSeq + 1) break;
    endSeq = Math.min(range.endSeq, input.maxSeq);
  }

  return {
    entries: selectedEntries,
    endSeq: endSeq >= input.startSeq ? endSeq : null,
  };
}

export function continuesProjectedTurn(
  previous: TimelineProjectionEntry,
  next: TimelineProjectionEntry,
): boolean {
  return continuesTimelineTurn(previous.turnId, next.turnId, isTimelineTurnTrigger(next.item));
}

/**
 * Apply a projected-count limit to a flat AgentTimelineItem[] without seq metadata.
 * Used by callers that only have items in hand (e.g. MCP tools reading
 * `agentManager.getTimeline`). Index position is treated as canonical seq.
 */
export interface ProjectedItemSelection {
  items: AgentTimelineItem[];
  totalProjected: number;
  shownProjected: number;
}

export function selectItemsByProjectedLimit(input: {
  items: readonly AgentTimelineItem[];
  direction: TimelineLimitDirection;
  limit: number;
}): ProjectedItemSelection {
  const rows: AgentTimelineRow[] = input.items.map((item, index) => ({
    seq: index + 1,
    timestamp: "",
    item,
  }));
  const projectedAll = projectTimelineRows({ rows, mode: "projected" });
  const window = selectTimelineWindowByProjectedLimit({
    rows,
    direction: input.direction,
    limit: input.limit,
  });
  return {
    items: window.selectedRows.map((row) => row.item),
    totalProjected: projectedAll.length,
    shownProjected: window.projectedEntries.length,
  };
}
