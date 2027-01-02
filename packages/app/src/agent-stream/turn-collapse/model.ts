import { isProviderImageMessageId } from "@getpaseo/protocol/timeline-turn";
import {
  continuesProjectedTrigger,
  isTurnBoundary,
  isTurnTrigger,
  turnSource,
} from "../turn-membership";
import {
  getStreamItemMessageId,
  getAssistantReply,
  type AssistantMessageItem,
  type StreamItem,
  type ThoughtItem,
  type TimelinePosition,
  type ToolCallItem,
  type TurnSummaryItem,
} from "@/types/stream";
import { describeToolCall } from "@/tool-calls/detail-level/grouping";
import {
  summarizeToolCalls,
  type OverviewPaseoAction,
  type OverviewSummary,
} from "@/tool-calls/detail-level/overview/model";

/** The turn still running, and the ids of the calls the reader could have opened inside it. */
export interface LiveTurnInfo {
  /** Identifies this running visual segment even when steered prompts share a runtime turnId. */
  segmentKey: string;
  callIds: readonly string[];
}

export interface TurnCollapse {
  tail: StreamItem[];
  /** Rows of expanded turns, which render inside the turn's indent rail. */
  nestedItemIds: ReadonlySet<string>;
  /** Maps a folded message ID to its turn's disclosure key (for setTurnExpanded). */
  disclosureKeyByFoldedMessageId: ReadonlyMap<string, string>;
  /** Maps a hidden row's ID to the mounted row ID that replaced it (for scroll restoration). */
  replacementRowIdByHiddenRowId: ReadonlyMap<string, string>;
  /**
   * The summary rows by disclosure key. A mounted row renders again only when its item changes,
   * so a fold keeps the previous row object for a turn whose work and open state are unchanged.
   */
  summaryRowsByHostId: ReadonlyMap<string, TurnSummaryItem>;
  /** The latest turn while it is running. Its rows render flat and fold when it ends. */
  liveTurn: LiveTurnInfo | null;
}

export interface CollapseTurnsInput {
  tail: StreamItem[];
  /** The latest turn is still producing output, so it stays unfolded. */
  isLatestTurnOpen: boolean;
  /** True when older rows exist above the start of `tail`, making a leading promptless turn partial. */
  hasOlderHistory?: boolean;
  expandedHostIds: ReadonlySet<string>;
  /** Call IDs from turns that ended with a tool call or group open; those turns stay as they ran. */
  unfoldedCallIds: ReadonlySet<string>;
  /** The calls a tool-call group row stands for; undefined for a single call. */
  getGroupedCalls: (itemId: string) => readonly (ToolCallItem | ThoughtItem)[] | undefined;
  /** The previous fold of the same history, whose unchanged summary rows are reused. */
  previousSummaryRowsByHostId: ReadonlyMap<string, TurnSummaryItem>;
}

const EMPTY_IDS: ReadonlySet<string> = new Set();
const EMPTY_ROWS: ReadonlyMap<string, TurnSummaryItem> = new Map();
const EMPTY_HOSTS: ReadonlyMap<string, string> = new Map();

const SUBSTANTIVE_LENGTH = 400;
const SUBSTANTIVE_MULTIPARA_LENGTH = 250;
const PRE_TRIGGER_KEEP_LENGTH = 200;
const DOMINANCE_RATIO = 0.5;

const HEADING_LINE = /^#{1,6}[ \t]+\S/;
const CODE_FENCE_LINE = /^[ \t]*```/;
const LIST_ITEM_LINE = /^[ \t]*(?:[-*+]|\d+\.)[ \t]+\S/;
const TABLE_DIVIDER_CHARS = /^[ \t|:-]+$/;

interface ReplySpan {
  start: number;
  end: number;
  messageId: string;
  replyMessageId: string | undefined;
  text: string;
  length: number;
}

interface AnchorBoundary {
  start: number;
  end: number;
  boundaryId: string;
  turnId: string | undefined;
}

interface PreparedStretch {
  stretchStart: number;
  leadingVisible: StreamItem[];
  folded: StreamItem[];
  tools: OverviewSummary;
  anchorBoundary: AnchorBoundary;
  canFold: boolean;
}

function summarizeTurn(
  items: readonly StreamItem[],
  getGroupedCalls: CollapseTurnsInput["getGroupedCalls"],
): OverviewSummary {
  const calls: (ToolCallItem | ThoughtItem)[] = [];
  const countedSources = new Set<string>();
  for (const item of items) {
    if (staysVisibleWhenCollapsed(item)) continue;
    const source = turnSource(item);
    if (source.kind !== "tool_call" && source.kind !== "thought") continue;
    if (countedSources.has(source.id)) continue;
    // One source tool call can render as several plugin cards.
    countedSources.add(source.id);
    calls.push(...(getGroupedCalls(source.id) ?? [source]));
  }
  return summarizeToolCalls(calls);
}

function hasWork(tools: OverviewSummary): boolean {
  const { paseoActions, thoughtCount: _thoughtCount, ...counts } = tools;
  return paseoActions.length > 0 || Object.values(counts).some((count) => count > 0);
}

function hasSameWork(a: OverviewSummary, b: OverviewSummary): boolean {
  const { paseoActions: actionsA, ...countsA } = a;
  const { paseoActions: actionsB, ...countsB } = b;
  return hasSameCounts(countsA, countsB) && hasSamePaseoActions(actionsA, actionsB);
}

function hasSamePaseoActions(
  a: readonly OverviewPaseoAction[],
  b: readonly OverviewPaseoAction[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((action, index) => {
    const other = b[index];
    if (!other || action.kind !== other.kind || action.count !== other.count) return false;
    return action.kind === "known"
      ? other.kind === "known" && action.toolName === other.toolName
      : other.kind === "unknown" && action.label === other.label;
  });
}

function hasSamePosition(a: TimelinePosition | undefined, b: TimelinePosition | undefined) {
  return a === b || (a !== undefined && b !== undefined && a.epoch === b.epoch && a.seq === b.seq);
}

function hasSameCounts(a: Record<string, number>, b: Record<string, number>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

function summaryRow(input: {
  turnKey: string;
  anchor: StreamItem;
  turnId: string | undefined;
  expanded: boolean;
  isPartial: boolean;
  tools: OverviewSummary;
  previous: TurnSummaryItem | undefined;
}): TurnSummaryItem {
  const { turnKey, anchor, turnId, expanded, isPartial, tools, previous } = input;
  const id = `turn-summary:${turnKey}`;
  if (
    previous &&
    previous.id === id &&
    previous.expanded === expanded &&
    Boolean(previous.isPartial) === isPartial &&
    hasSameWork(previous.tools, tools) &&
    hasSamePosition(previous.timelineCursor, anchor.timelineCursor)
  ) {
    return previous;
  }
  return {
    kind: "turn_summary",
    id,
    // The row stands at its anchor's place in the timeline, so the reading position over it
    // resolves to the turn's prompt (or first loaded row for a split turn).
    ...(anchor.timelineCursor !== undefined ? { timelineCursor: anchor.timelineCursor } : {}),
    ...(turnId !== undefined ? { turnId } : {}),
    timestamp: anchor.timestamp,
    hostId: turnKey,
    expanded,
    ...(isPartial ? { isPartial: true } : {}),
    tools,
  };
}

function isPlanToolCall(item: StreamItem): boolean {
  return item.kind === "tool_call" && describeToolCall(item).detail.type === "plan";
}

function staysVisibleWhenCollapsed(item: StreamItem): boolean {
  if (isTurnTrigger(item)) return true;
  const source = turnSource(item);
  if (source.kind === "compaction" || source.kind === "provider_switch") return true;
  if (source.kind === "notification") {
    return source.level === "error" || source.level === "warning";
  }
  return isPlanToolCall(source);
}

function resolveSummaryHost(item: StreamItem | undefined): StreamItem | undefined {
  if (!item) return undefined;
  return item.kind === "user_message" ||
    ((item.kind === "tool_call" || item.kind === "plugin") && isTurnTrigger(item))
    ? item
    : undefined;
}

function getRealAssistantReply(item: StreamItem): AssistantMessageItem | null {
  const reply = getAssistantReply(item);
  if (!reply) return null;
  if (reply.text.trim().length === 0) return null;
  if (isProviderImageMessageId(reply.messageId) || isProviderImageMessageId(reply.id)) {
    return null;
  }
  return reply;
}

function collectReplySpans(tail: readonly StreamItem[], start: number, end: number): ReplySpan[] {
  const spans: ReplySpan[] = [];
  for (let index = start; index < end; ) {
    const reply = getRealAssistantReply(tail[index]!);
    if (!reply) {
      index += 1;
      continue;
    }
    const messageId = getStreamItemMessageId(tail[index]!);
    const spanStart = index;
    index += 1;
    // A transformer can split one reply into several contiguous cards; keep the whole reply intact.
    while (index < end) {
      const next = tail[index]!;
      if (!getRealAssistantReply(next) || getStreamItemMessageId(next) !== messageId) break;
      index += 1;
    }
    const trimmed = reply.text.trim();
    spans.push({
      start: spanStart,
      end: index,
      messageId,
      replyMessageId: reply.messageId,
      text: trimmed,
      length: trimmed.length,
    });
  }
  return spans;
}

function isTableDividerLine(trimmedLine: string): boolean {
  return (
    trimmedLine.includes("|") && trimmedLine.includes("-") && TABLE_DIVIDER_CHARS.test(trimmedLine)
  );
}

function isSubstantiveReply(trimmedText: string): boolean {
  if (trimmedText.length >= SUBSTANTIVE_LENGTH) return true;
  let paragraphs = 0;
  let inParagraph = false;
  let listItems = 0;
  for (const line of trimmedText.split(/\r?\n/)) {
    const trimmedLine = line.trim();
    if (trimmedLine.length === 0) {
      inParagraph = false;
      continue;
    }
    if (!inParagraph) {
      paragraphs += 1;
      inParagraph = true;
    }
    if (HEADING_LINE.test(line) || CODE_FENCE_LINE.test(line) || isTableDividerLine(trimmedLine)) {
      return true;
    }
    if (LIST_ITEM_LINE.test(line)) {
      listItems += 1;
      if (listItems >= 2) return true;
    }
  }
  return trimmedText.length >= SUBSTANTIVE_MULTIPARA_LENGTH && paragraphs >= 2;
}

function findNextSteeredTriggerIndex(
  tail: readonly StreamItem[],
  fromIndex: number,
  endIndex: number,
): number | undefined {
  for (let index = fromIndex; index < endIndex; index += 1) {
    if (isTurnTrigger(tail[index]!)) return index;
  }
  return undefined;
}

function hasToolWorkInSlice(
  tail: readonly StreamItem[],
  start: number,
  end: number,
  getGroupedCalls: CollapseTurnsInput["getGroupedCalls"],
): boolean {
  if (end <= start) return false;
  return hasWork(summarizeTurn(tail.slice(start, end), getGroupedCalls));
}

function selectKeptReplySpans(input: {
  tail: readonly StreamItem[];
  spans: readonly ReplySpan[];
  getGroupedCalls: CollapseTurnsInput["getGroupedCalls"];
}): ReplySpan[] {
  const { tail, spans, getGroupedCalls } = input;
  if (spans.length <= 1) return [...spans];
  const lastSpan = spans[spans.length - 1]!;
  const keptReversed: ReplySpan[] = [lastSpan];
  const keptReplyMessageIds = new Set<string>();
  if (lastSpan.replyMessageId !== undefined) {
    keptReplyMessageIds.add(lastSpan.replyMessageId);
  }
  let sameEventLaterMax = lastSpan.length;

  for (let index = spans.length - 2; index >= 0; index -= 1) {
    const span = spans[index]!;
    const nextSpan = spans[index + 1]!;
    const triggerIndex = findNextSteeredTriggerIndex(tail, span.end, nextSpan.start);
    if (triggerIndex !== undefined) {
      sameEventLaterMax = 0;
    }
    const isContinuedKeptMessage =
      span.replyMessageId !== undefined && keptReplyMessageIds.has(span.replyMessageId);
    const hasToolsBeforeNext = hasToolWorkInSlice(
      tail,
      span.end,
      triggerIndex ?? nextSpan.start,
      getGroupedCalls,
    );
    const keepAsSubstantive =
      isSubstantiveReply(span.text) && span.length >= sameEventLaterMax * DOMINANCE_RATIO;
    const keepUninterrupted =
      !hasToolsBeforeNext &&
      (sameEventLaterMax === 0
        ? span.length >= PRE_TRIGGER_KEEP_LENGTH
        : span.length >= sameEventLaterMax);
    if (isContinuedKeptMessage || keepAsSubstantive || keepUninterrupted) {
      keptReversed.push(span);
      if (span.replyMessageId !== undefined) {
        keptReplyMessageIds.add(span.replyMessageId);
      }
    }
    sameEventLaterMax = Math.max(sameEventLaterMax, span.length);
  }
  return keptReversed.toReversed();
}

function collectCallIds(
  items: readonly StreamItem[],
  getGroupedCalls: CollapseTurnsInput["getGroupedCalls"],
): string[] {
  const ids = new Set<string>();
  for (const item of items) {
    if (staysVisibleWhenCollapsed(item)) continue;
    if (item.kind !== "tool_call" && item.kind !== "thought") continue;
    ids.add(item.id);
    for (const call of getGroupedCalls(item.id) ?? []) ids.add(call.id);
  }
  return [...ids];
}

function resolveTurnKey(input: {
  turnId: string | undefined;
  replyId: string;
  isLastSummaryInTurn: boolean;
  nextItem: StreamItem | undefined;
}): string {
  const { turnId, replyId, isLastSummaryInTurn, nextItem } = input;
  if (turnId === undefined) return replyId;
  // Earlier summary rows in a multi-stretch visual turn, and earlier steered visual turns
  // sharing a runtime turnId, disambiguate with the reply id while keeping the final summary
  // of the runtime turn stable as `turn:<turnId>`.
  if (!isLastSummaryInTurn || nextItem?.turnId === turnId) {
    return `turn:${turnId}:${replyId}`;
  }
  return `turn:${turnId}`;
}

function resolveLiveSegmentKey(input: {
  summaryHost: StreamItem | undefined;
  turnId: string | undefined;
  firstItemId: string | undefined;
}): string | undefined {
  const { summaryHost, turnId, firstItemId } = input;
  // A prompt/trigger row uniquely identifies its visual segment even when a steered follow-up
  // prompt shares the same runtime turnId. Promptless live runs fall back to `turn:<turnId>`
  // so an open disclosure survives if older pages later prepend the prompt.
  if (summaryHost) return summaryHost.id;
  if (turnId !== undefined) return `turn:${turnId}`;
  return firstItemId;
}

function isTurnUnfolded(
  unfoldedCallIds: ReadonlySet<string>,
  folded: readonly StreamItem[],
  getGroupedCalls: CollapseTurnsInput["getGroupedCalls"],
): boolean {
  if (unfoldedCallIds.size === 0) return false;
  return collectCallIds(folded, getGroupedCalls).some((id) => unfoldedCallIds.has(id));
}

function resolveLiveTurnInfo(input: {
  summaryHost: StreamItem | undefined;
  runItems: readonly StreamItem[];
  getGroupedCalls: CollapseTurnsInput["getGroupedCalls"];
}): LiveTurnInfo | null {
  const { summaryHost, runItems, getGroupedCalls } = input;
  const first = runItems[0];
  const segmentKey = resolveLiveSegmentKey({
    summaryHost,
    turnId: summaryHost?.turnId ?? first?.turnId,
    firstItemId: first?.id,
  });
  if (!segmentKey) return null;
  return {
    segmentKey,
    callIds: collectCallIds(runItems, getGroupedCalls),
  };
}

function expandFoldedRows(
  folded: readonly StreamItem[],
  expanded: boolean,
  getGroupedCalls: CollapseTurnsInput["getGroupedCalls"],
): StreamItem[] {
  if (!expanded) return [...folded];
  return folded.flatMap<StreamItem>((item) =>
    item.kind === "tool_call" || item.kind === "thought"
      ? [...(getGroupedCalls(item.id) ?? [item])]
      : [item],
  );
}

function recordFoldedRowMappings(input: {
  revealed: readonly StreamItem[];
  turnKey: string;
  expanded: boolean;
  replacementRowId: string;
  disclosureKeyByFoldedMessageId: Map<string, string>;
  nestedItemIds: Set<string>;
  replacementRowIdByHiddenRowId: Map<string, string>;
}): void {
  const {
    revealed,
    turnKey,
    expanded,
    replacementRowId,
    disclosureKeyByFoldedMessageId,
    nestedItemIds,
    replacementRowIdByHiddenRowId,
  } = input;
  for (const item of revealed) {
    if (staysVisibleWhenCollapsed(item)) continue;
    disclosureKeyByFoldedMessageId.set(getStreamItemMessageId(item), turnKey);
    if (expanded) nestedItemIds.add(item.id);
    else replacementRowIdByHiddenRowId.set(item.id, replacementRowId);
  }
}

function visibleFoldedRows(
  folded: readonly StreamItem[],
  revealed: readonly StreamItem[],
  expanded: boolean,
): StreamItem[] {
  return expanded ? [...revealed] : folded.filter((item) => staysVisibleWhenCollapsed(item));
}

function collectAnchorBoundaries(
  tail: readonly StreamItem[],
  runStart: number,
  keptSpans: readonly ReplySpan[],
): AnchorBoundary[] {
  const anchors: AnchorBoundary[] = [];
  let cursor = runStart;
  for (const replySpan of keptSpans) {
    for (let index = cursor; index < replySpan.start; ) {
      const item = tail[index]!;
      if (!isTurnTrigger(item)) {
        index += 1;
        continue;
      }
      const triggerStart = index;
      index += 1;
      while (index < replySpan.start && continuesProjectedTrigger(tail[index - 1]!, tail[index]!)) {
        index += 1;
      }
      anchors.push({
        start: triggerStart,
        end: index,
        boundaryId: getStreamItemMessageId(item),
        turnId: item.turnId,
      });
    }
    anchors.push({
      start: replySpan.start,
      end: replySpan.end,
      boundaryId: replySpan.messageId,
      turnId: tail[replySpan.start]!.turnId,
    });
    cursor = replySpan.end;
  }
  return anchors;
}

function prepareStretches(input: {
  tail: readonly StreamItem[];
  runStart: number;
  keptSpans: readonly ReplySpan[];
  unfoldedCallIds: ReadonlySet<string>;
  getGroupedCalls: CollapseTurnsInput["getGroupedCalls"];
}): { stretches: PreparedStretch[]; lastFoldableIndex: number } {
  const { tail, runStart, keptSpans, unfoldedCallIds, getGroupedCalls } = input;
  const anchors = collectAnchorBoundaries(tail, runStart, keptSpans);
  let stretchStart = runStart;
  const stretches: PreparedStretch[] = [];
  let lastFoldableIndex = -1;
  for (const anchorBoundary of anchors) {
    let foldStart = stretchStart;
    while (foldStart < anchorBoundary.start && staysVisibleWhenCollapsed(tail[foldStart]!)) {
      foldStart += 1;
    }
    const leadingVisible = tail.slice(stretchStart, foldStart);
    const folded = tail.slice(foldStart, anchorBoundary.start);
    const tools = summarizeTurn(folded, getGroupedCalls);
    const canFold = hasWork(tools) && !isTurnUnfolded(unfoldedCallIds, folded, getGroupedCalls);
    if (canFold) lastFoldableIndex = stretches.length;
    stretches.push({ stretchStart, leadingVisible, folded, tools, anchorBoundary, canFold });
    stretchStart = anchorBoundary.end;
  }
  return { stretches, lastFoldableIndex };
}

function emitPreparedStretch(input: {
  stretch: PreparedStretch;
  stretchIndex: number;
  lastFoldableIndex: number;
  runStart: number;
  runEnd: number;
  tail: readonly StreamItem[];
  summaryHost: StreamItem | undefined;
  fallbackTurnId: string | undefined;
  hasOlderHistory: boolean;
  expandedHostIds: ReadonlySet<string>;
  getGroupedCalls: CollapseTurnsInput["getGroupedCalls"];
  previousSummaryRowsByHostId: ReadonlyMap<string, TurnSummaryItem>;
  summaryRowsByHostId: Map<string, TurnSummaryItem>;
  disclosureKeyByFoldedMessageId: Map<string, string>;
  nestedItemIds: Set<string>;
  replacementRowIdByHiddenRowId: Map<string, string>;
  output: StreamItem[];
}): void {
  const {
    stretch,
    stretchIndex,
    lastFoldableIndex,
    runStart,
    runEnd,
    tail,
    summaryHost,
    fallbackTurnId,
    hasOlderHistory,
    expandedHostIds,
    getGroupedCalls,
    previousSummaryRowsByHostId,
    summaryRowsByHostId,
    disclosureKeyByFoldedMessageId,
    nestedItemIds,
    replacementRowIdByHiddenRowId,
    output,
  } = input;
  const { stretchStart, leadingVisible, folded, tools, anchorBoundary, canFold } = stretch;
  const boundaryItems = tail.slice(anchorBoundary.start, anchorBoundary.end);
  if (!canFold) {
    output.push(...leadingVisible, ...folded, ...boundaryItems);
    return;
  }
  const isAttachedToHost = stretchStart === runStart && leadingVisible.length === 0;
  const turnId = anchorBoundary.turnId ?? fallbackTurnId;
  const turnKey = resolveTurnKey({
    turnId,
    replyId: anchorBoundary.boundaryId,
    isLastSummaryInTurn: stretchIndex === lastFoldableIndex,
    nextItem: tail[runEnd],
  });
  const expanded = expandedHostIds.has(turnKey);
  const summary = summaryRow({
    turnKey,
    anchor: isAttachedToHost ? (summaryHost ?? folded[0]!) : folded[0]!,
    turnId,
    expanded,
    isPartial: Boolean(!summaryHost && stretchStart === 0 && hasOlderHistory),
    tools,
    previous: previousSummaryRowsByHostId.get(turnKey),
  });
  summaryRowsByHostId.set(turnKey, summary);
  const revealed = expandFoldedRows(folded, expanded, getGroupedCalls);
  recordFoldedRowMappings({
    revealed,
    turnKey,
    expanded,
    replacementRowId: isAttachedToHost ? (summaryHost?.id ?? summary.id) : summary.id,
    disclosureKeyByFoldedMessageId,
    nestedItemIds,
    replacementRowIdByHiddenRowId,
  });
  output.push(
    ...leadingVisible,
    summary,
    ...visibleFoldedRows(folded, revealed, expanded),
    ...boundaryItems,
  );
}

/**
 * Folds tool-bearing stretches before kept replies in every finished turn, whether or not its
 * prompt is loaded. The final summary row in a visual turn keeps the stable `turn:<turnId>` key
 * (or the reply's message id) so open/fold state survives older pages arriving; earlier summary
 * rows in a multi-stretch turn disambiguate with the reply id. When a leading promptless turn sits
 * below unloaded history (`hasOlderHistory`), its leading summary row marks itself partial.
 */
export function collapseTurns(input: CollapseTurnsInput): TurnCollapse {
  const { tail } = input;
  const output: StreamItem[] = [];
  const summaryRowsByHostId = new Map<string, TurnSummaryItem>();
  const nestedItemIds = new Set<string>();
  const disclosureKeyByFoldedMessageId = new Map<string, string>();
  const replacementRowIdByHiddenRowId = new Map<string, string>();
  let liveTurn: LiveTurnInfo | null = null;

  let runStart = 0;
  const flushRun = (runEnd: number) => {
    const summaryHost = resolveSummaryHost(tail[runStart - 1]);
    const isClosed = runEnd < tail.length || !input.isLatestTurnOpen;
    if (!isClosed) {
      if (summaryHost || runEnd > runStart) {
        liveTurn = resolveLiveTurnInfo({
          summaryHost,
          runItems: tail.slice(runStart, runEnd),
          getGroupedCalls: input.getGroupedCalls,
        });
      }
      output.push(...tail.slice(runStart, runEnd));
      return;
    }
    const replySpans = collectReplySpans(tail, runStart, runEnd);
    if (replySpans.length === 0) {
      output.push(...tail.slice(runStart, runEnd));
      return;
    }
    const keptSpans = selectKeptReplySpans({
      tail,
      spans: replySpans,
      getGroupedCalls: input.getGroupedCalls,
    });
    const { stretches, lastFoldableIndex } = prepareStretches({
      tail,
      runStart,
      keptSpans,
      unfoldedCallIds: input.unfoldedCallIds,
      getGroupedCalls: input.getGroupedCalls,
    });
    if (lastFoldableIndex === -1) {
      output.push(...tail.slice(runStart, runEnd));
      return;
    }
    const lastKeptReply = tail[keptSpans[keptSpans.length - 1]!.start]!;
    const fallbackTurnId = lastKeptReply.turnId ?? summaryHost?.turnId ?? tail[runStart]?.turnId;

    for (let index = 0; index < stretches.length; index += 1) {
      emitPreparedStretch({
        stretch: stretches[index]!,
        stretchIndex: index,
        lastFoldableIndex,
        runStart,
        runEnd,
        tail,
        summaryHost,
        fallbackTurnId,
        hasOlderHistory: Boolean(input.hasOlderHistory),
        expandedHostIds: input.expandedHostIds,
        getGroupedCalls: input.getGroupedCalls,
        previousSummaryRowsByHostId: input.previousSummaryRowsByHostId,
        summaryRowsByHostId,
        disclosureKeyByFoldedMessageId,
        nestedItemIds,
        replacementRowIdByHiddenRowId,
        output,
      });
    }
    output.push(...tail.slice(keptSpans[keptSpans.length - 1]!.end, runEnd));
  };

  for (let index = 0; index < tail.length; index += 1) {
    const item = tail[index]!;
    const previous = tail[index - 1] ?? null;
    if (index === runStart && previous && continuesProjectedTrigger(previous, item)) {
      output.push(item);
      runStart = index + 1;
      continue;
    }
    if (!(index === 0 && isTurnTrigger(item)) && !isTurnBoundary(previous, item)) continue;
    flushRun(index);
    if (isTurnTrigger(item)) {
      output.push(item);
      runStart = index + 1;
    } else {
      // A turn boundary without a trigger (for example, a new turnId starting directly with a
      // work row after a preceding turn's reply) begins a promptless run at `item`.
      runStart = index;
    }
  }
  flushRun(tail.length);

  if (summaryRowsByHostId.size === 0) {
    return {
      tail,
      nestedItemIds: EMPTY_IDS,
      disclosureKeyByFoldedMessageId: EMPTY_HOSTS,
      replacementRowIdByHiddenRowId: EMPTY_HOSTS,
      summaryRowsByHostId: EMPTY_ROWS,
      liveTurn,
    };
  }
  return {
    tail: output,
    nestedItemIds,
    disclosureKeyByFoldedMessageId,
    replacementRowIdByHiddenRowId,
    summaryRowsByHostId,
    liveTurn,
  };
}
