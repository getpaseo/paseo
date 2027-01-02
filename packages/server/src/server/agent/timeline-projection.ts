import {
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

export interface CommittedTimelineEntry {
  seq: number;
  item: AgentTimelineItem;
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
  const mergedImages = incoming.images !== undefined ? incoming.images : existing.images;

  const merged: Extract<AgentTimelineItem, { type: "tool_call" }> = {
    ...existing,
    ...incoming,
    detail: mergedDetail,
    metadata: mergedMetadata,
    ...(mergedImages !== undefined ? { images: mergedImages } : {}),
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

/** A source-sequence range paired with the active projected row covering it, if any. */
export interface TimelineSourceRangeRow extends TimelineSeqRange {
  row: WorkingEntry | undefined;
}

function isAllowedReplyInterruptionRow(
  row: WorkingEntry | undefined,
  previous: WorkingEntry,
): boolean {
  if (!row) return false;
  if (row.seqStart > previous.seqStart) {
    return isAssistantStreamInterruption(row.item);
  }
  return (
    row.seqStart < previous.seqStart &&
    row.item.type === "tool_call" &&
    row.item.detail.type === "sub_agent"
  );
}

function* sourceRangesInSpan(
  rows: readonly WorkingEntry[],
  sourceRanges: readonly { startSeq: number; endSeq: number; rowIndex: number }[] | undefined,
  startSeq: number,
  endSeq: number,
): Iterable<TimelineSourceRangeRow> {
  if (sourceRanges?.length) {
    const start = lowerBound(sourceRanges, (range) => range.endSeq, startSeq);
    for (let index = start; index < sourceRanges.length; index += 1) {
      const range = sourceRanges[index];
      if (range.startSeq > endSeq) break;
      yield {
        startSeq: range.startSeq,
        endSeq: range.endSeq,
        row: range.rowIndex >= 0 ? rows[range.rowIndex] : undefined,
      };
    }
    return;
  }
  // Batch projection and initial projection construction have no source-range index yet.
  const overlapping: TimelineSourceRangeRow[] = [];
  for (const row of rows) {
    if (row.seqEnd < startSeq || row.seqStart > endSeq) continue;
    for (const range of row.sourceSeqRanges) {
      if (range.endSeq < startSeq || range.startSeq > endSeq) continue;
      overlapping.push({ startSeq: range.startSeq, endSeq: range.endSeq, row });
    }
  }
  overlapping.sort((left, right) => left.startSeq - right.startSeq);
  yield* overlapping;
}

/**
 * The index of the row in `rows` that `entry` continues, or null when `entry` starts a new
 * row. A chunk continues the assistant message right before it. A chunk that carries a
 * provider message id can also continue across notices, plugins, and folded updates to earlier
 * subagents. A new tool row, regular tool update, user message, or rewind still starts a boundary.
 */
function assistantContinuationIndex(
  rows: readonly WorkingEntry[],
  entry: WorkingEntry,
  sourceRanges?: readonly { startSeq: number; endSeq: number; rowIndex: number }[],
): number | null {
  if (entry.item.type !== "assistant_message") return null;
  let index = rows.length - 1;
  while (index >= 0 && isAssistantStreamInterruption(rows[index].item)) {
    index -= 1;
  }
  const previous = rows[index];
  if (!previous) return null;
  if (index === rows.length - 1 && previous.seqEnd + 1 === entry.seqStart) {
    return continuesAssistantMessage(previous, entry) ? index : null;
  }
  const canContinue = continuesInterruptedReply(previous, entry, (startSeq, endSeq) =>
    sourceRangesInSpan(rows, sourceRanges, startSeq, endSeq),
  );
  return canContinue ? index : null;
}

/** Whether an assistant chunk carries a provider message ID eligible to cross an interruption. */
export function canContinueInterruptedReply(item: AgentTimelineItem): boolean {
  return item.type === "assistant_message" && Boolean(item.messageId?.trim());
}

/**
 * Whether `entry` continues `previous` across notices, plugins, or folded updates to earlier
 * subagent rows. `interveningRanges` receives the inclusive gap `[startSeq, endSeq]` and must
 * yield every source range covering it in ascending `startSeq` order.
 */
export function continuesInterruptedReply(
  previous: WorkingEntry,
  entry: WorkingEntry,
  interveningRanges: (startSeq: number, endSeq: number) => Iterable<TimelineSourceRangeRow>,
): boolean {
  if (
    previous.item.type !== "assistant_message" ||
    entry.item.type !== "assistant_message" ||
    !canContinueInterruptedReply(entry.item) ||
    !continuesAssistantMessage(previous, entry) ||
    previous.item.messageId !== entry.item.messageId ||
    previous.seqEnd >= entry.seqStart
  ) {
    return false;
  }
  const gapStart = previous.seqEnd + 1;
  const gapEnd = entry.seqStart - 1;
  if (gapStart > gapEnd) return true;
  // Account for every sequence in the gap so a regular tool update or rewind still splits the reply.
  let expected = gapStart;
  for (const range of interveningRanges(gapStart, gapEnd)) {
    if (range.endSeq < expected) continue;
    if (range.startSeq > expected) return false;
    if (!isAllowedReplyInterruptionRow(range.row, previous)) return false;
    expected = range.endSeq + 1;
    if (expected > gapEnd) return true;
  }
  return expected > gapEnd;
}

export function isAssistantStreamInterruption(item: AgentTimelineItem): boolean {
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

const projectedRowByteLengthCache = new WeakMap<ProjectedTimelineRow, number>();

function projectedRowJsonBytes(row: ProjectedTimelineRow): number {
  const cached = projectedRowByteLengthCache.get(row);
  if (cached !== undefined) return cached;
  const bytes = Buffer.byteLength(JSON.stringify(row), "utf8");
  projectedRowByteLengthCache.set(row, bytes);
  return bytes;
}

/** Owns projected state; source events are consumed, never retained. */
export class TimelineProjection {
  private readonly rows: ProjectedTimelineRow[] = [];
  private readonly identities = new Map<string, number>();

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
    let previousStart = Number.NEGATIVE_INFINITY;
    let needsSort = false;
    for (const [rowIndex, row] of this.rows.entries()) {
      for (const range of row.sourceSeqRanges) {
        if (range.startSeq < previousStart) needsSort = true;
        previousStart = range.startSeq;
        this.sourceRanges.push({ ...range, rowIndex });
      }
    }
    if (needsSort) this.sourceRanges.sort((a, b) => a.startSeq - b.startSeq);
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
      return index;
    }
    if (fold.kind === "adjacent" && last) {
      this.rows[this.rows.length - 1] = this.boundMergedText(
        last,
        fold.row,
        extractStreamedText(row.item),
      );
      return this.rows.length - 1;
    }
    const entry = fold.row;
    const continued = assistantContinuationIndex(this.rows, entry, this.sourceRanges);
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
      return continued;
    }
    if (entry.item.type === "provider_switch") {
      this.resetProviderSegment(entry.seqStart);
    }
    const boundedEntry = this.boundNewTextRow(entry);
    if (identity !== null) this.identities.set(identity, this.rows.length);
    this.rows.push(boundedEntry);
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
   * Active user prompt rows anchored strictly after `afterSeq` (or from the oldest row when
   * omitted), oldest first, up to `limit` rows, without copying the full history.
   */
  promptRows(options?: {
    afterSeq?: number;
    limit?: number;
  }): Array<ProjectedTimelineRow & { item: Extract<AgentTimelineItem, { type: "user_message" }> }> {
    const limit =
      options?.limit === undefined
        ? Number.POSITIVE_INFINITY
        : Math.max(0, Math.floor(options.limit));
    if (limit === 0 || this.rows.length === 0) return [];
    const start =
      options?.afterSeq === undefined ? 0 : firstRowAnchoredAfter(this.rows, options.afterSeq);
    const result: Array<
      ProjectedTimelineRow & { item: Extract<AgentTimelineItem, { type: "user_message" }> }
    > = [];
    for (let index = start; index < this.rows.length && result.length < limit; index += 1) {
      const row = this.rows[index];
      if (row.item.type === "user_message") {
        result.push({ ...row, item: row.item });
      }
    }
    return result;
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

  private hasActiveAnchorIn(startSeq: number, endSeq: number): boolean {
    const index = this.firstRowAnchoredAtOrAfter(startSeq);
    return index < this.rows.length && this.rows[index].seqStart < endSeq;
  }

  get size(): number {
    return this.rows.length;
  }

  /** Lightweight index-walk view over this projection for the shared timeline page selector. */
  pageSource() {
    const rows = this.rows;
    const sourceRanges = this.sourceRanges;
    const retirements = this.retirements;
    const hasActiveAnchorIn = (startSeq: number, endSeq: number) =>
      this.hasActiveAnchorIn(startSeq, endSeq);
    const toShape = (row: ProjectedTimelineRow) => ({
      seqStart: row.seqStart,
      turnId: row.turnId,
      turnTrigger: isTimelineTurnTrigger(row.item),
      bytes: projectedRowJsonBytes(row),
    });

    return {
      get hasActiveRows() {
        return rows.length > 0;
      },
      hasSourceRanges: () => sourceRanges.length > 0,
      *shapesAtOrBefore(atOrBefore: number) {
        for (let i = firstRowAnchoredAfter(rows, atOrBefore) - 1; i >= 0; i -= 1) {
          yield toShape(rows[i]);
        }
      },
      *shapesAfter(afterSeq: number) {
        for (let i = firstRowAnchoredAfter(rows, afterSeq); i < rows.length; i += 1) {
          yield toShape(rows[i]);
        }
      },
      *sourceRangesFrom(startSeq: number) {
        const start = lowerBound(sourceRanges, (range) => range.endSeq, startSeq);
        for (let i = start; i < sourceRanges.length; i += 1) {
          const range = sourceRanges[i];
          yield {
            startSeq: range.startSeq,
            endSeq: range.endSeq,
            rowSeqStart: range.rowIndex >= 0 ? rows[range.rowIndex].seqStart : null,
          };
        }
      },
      rowBytesAt: (seqStart: number): number =>
        projectedRowJsonBytes(rows[firstRowAnchoredAtOrAfter(rows, seqStart)]),
      spanStartAtOrBefore: (seqStart: number): number => {
        let start = rows[0].seqStart;
        let coveredEnd = rows[0].seqEnd;
        for (const row of rows) {
          if (row.seqStart > seqStart) break;
          if (row.seqStart > coveredEnd) start = row.seqStart;
          coveredEnd = Math.max(coveredEnd, row.seqEnd);
        }
        return start;
      },
      hasActiveAnchorIn,
      retirementAt: (seq: number): TimelineRetirement | undefined => {
        const match = retirements[lowerBound(retirements, (item) => item.seq, seq)];
        return match && match.seq === seq ? match : undefined;
      },
      retirementsInRange: (startSeq: number, endSeq: number): TimelineRetirement[] => {
        const inSpan: TimelineRetirement[] = [];
        const start = lowerBound(retirements, (item) => item.seq, startSeq);
        for (let i = start; i < retirements.length && retirements[i].seq <= endSeq; i += 1) {
          inSpan.push(retirements[i]);
        }
        return inSpan;
      },
      readActiveRows: (range: { fromSeq: number; beforeSeq?: number }): ProjectedTimelineRow[] => {
        const start = firstRowAnchoredAtOrAfter(rows, range.fromSeq);
        const end =
          range.beforeSeq === undefined
            ? rows.length
            : firstRowAnchoredAtOrAfter(rows, range.beforeSeq);
        return rows.slice(start, end);
      },
      readRowAt: (seqStart: number): ProjectedTimelineRow =>
        rows[firstRowAnchoredAtOrAfter(rows, seqStart)],
    };
  }

  getLastItem(seq: number): AgentTimelineItem | null {
    const last = this.sourceRanges.at(-1);
    return last?.endSeq === seq && last.rowIndex >= 0 ? this.rows[last.rowIndex].item : null;
  }

  walkActiveCommitsBack(visit: (entry: CommittedTimelineEntry) => boolean): void {
    const visitedRows = new Set<number>();
    for (let i = this.sourceRanges.length - 1; i >= 0; i -= 1) {
      const range = this.sourceRanges[i]!;
      if (range.rowIndex < 0 || visitedRows.has(range.rowIndex)) continue;
      visitedRows.add(range.rowIndex);
      const row = this.rows[range.rowIndex];
      if (!row) continue;
      if (visit({ seq: row.seq, item: row.item }) === false) break;
    }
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

function lowerBound<T>(list: readonly T[], key: (item: T) => number, target: number): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (key(list[middle]) < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function firstRowAnchoredAtOrAfter(
  rows: readonly Pick<ProjectedTimelineRow, "seqStart">[],
  seq: number,
): number {
  return lowerBound(rows, (row) => row.seqStart, seq);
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
