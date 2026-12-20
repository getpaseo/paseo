import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import { selectAgentTimelineState, useSessionStore } from "@/stores/session-store";
import {
  advanceTimelinePosition,
  type AssistantMessageItem,
  type StreamItem,
  type TimelinePosition,
  type TodoEntry,
} from "@/types/stream";
import type { TurnLivenessTransition } from "@/timeline/turn-liveness";
import { stampTimelineTurnMetrics, type TimelineMetricsEntry } from "@/timeline/turn-metrics";
import {
  applyStreamEvent,
  finalizeActiveThoughts,
  createCanonicalUserMessageIndex,
  flushHeadToTail,
  hydrateStreamState,
  isAgentToolCallItem,
  mergeAgentToolCallItem,
  normalizeChunk,
  replaceWithCanonicalStream,
  reduceStreamUpdate,
  streamTimelineItemIdentity,
  upsertUserMessageAcrossStream,
} from "@/types/stream";

// Ceiling for a pending commit. A frame callback normally gets there first; this
// is the fallback for when nothing is painting.
const AGENT_STREAM_REDUCER_FLUSH_DELAY_MS = 16 * 3;

// ---------------------------------------------------------------------------
// Shared cursor type
// ---------------------------------------------------------------------------

export interface TimelineLoadedRange {
  startSeq: number;
  endSeq: number;
  hasOlder?: boolean;
}

export interface TimelineCursor {
  epoch: string;
  startSeq: number;
  endSeq: number;
  activeSegmentStartSeq?: number;
  retainedRanges?: TimelineLoadedRange[];
}

// ---------------------------------------------------------------------------
// Side-effect discriminated unions
// ---------------------------------------------------------------------------

export type TimelineReducerSideEffect =
  | { type: "catch_up"; cursor: { epoch: string; endSeq: number } }
  | { type: "flush_pending_updates" };

export interface AgentStreamReducerSideEffect {
  type: "catch_up";
  cursor: { epoch: string; endSeq: number };
}

// ---------------------------------------------------------------------------
// processTimelineResponse
// ---------------------------------------------------------------------------

type TimelineDirection = "tail" | "before" | "after";
type InitRequestDirection = "tail" | "after";

type SessionTimelineSeqCursor =
  | {
      epoch: string;
      endSeq: number;
    }
  | null
  | undefined;

type SessionTimelineSeqDecision = "accept" | "drop_stale" | "drop_epoch" | "gap" | "init";

interface TimelineSeqRange {
  startSeq: number;
  endSeq: number;
}

/** A conversation rewind took the rows anchored in `[retireFromSeq, seq)` out of the conversation. */
export interface TimelineRetirement {
  seq: number;
  retireFromSeq: number;
}

/** The live form of a retirement; it is sequenced with the stream events around it. */
export interface TimelineRewindEvent {
  type: "rewind";
  retireFromSeq: number;
}

function filterLaneWithSingleRetirement(
  items: StreamItem[],
  epoch: string,
  retireFromSeq: number,
  seq: number,
): StreamItem[] {
  if (items.length === 0 || retireFromSeq >= seq) return items;
  let next: StreamItem[] | null = null;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const position = item.timelineCursor;
    const retired =
      position !== undefined &&
      position.epoch === epoch &&
      position.anchorSeq >= retireFromSeq &&
      position.anchorSeq < seq;
    if (retired) {
      if (next === null) {
        next = items.slice(0, i);
      }
    } else if (next !== null) {
      next.push(item);
    }
  }
  return next ?? items;
}

function isAnchorSeqInMergedRetirements(
  anchorSeq: number,
  starts: readonly number[],
  ends: readonly number[],
): boolean {
  const count = starts.length;
  if (anchorSeq < starts[0]! || anchorSeq >= ends[count - 1]!) {
    return false;
  }
  if (count <= 8) {
    for (let i = 0; i < count; i += 1) {
      if (anchorSeq < starts[i]!) return false;
      if (anchorSeq < ends[i]!) return true;
    }
    return false;
  }
  let low = 0;
  let high = count - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (anchorSeq < starts[mid]!) {
      high = mid - 1;
    } else if (anchorSeq >= ends[mid]!) {
      low = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

function filterLaneWithMergedRetirements(
  items: StreamItem[],
  epoch: string,
  starts: readonly number[],
  ends: readonly number[],
): StreamItem[] {
  if (items.length === 0) return items;
  let next: StreamItem[] | null = null;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const position = item.timelineCursor;
    const retired =
      position !== undefined &&
      position.epoch === epoch &&
      isAnchorSeqInMergedRetirements(position.anchorSeq, starts, ends);
    if (retired) {
      if (next === null) {
        next = items.slice(0, i);
      }
    } else if (next !== null) {
      next.push(item);
    }
  }
  return next ?? items;
}

/**
 * Drops the rows a retirement took out of the conversation: those anchored in
 * `[retireFromSeq, seq)`. Anchors do not move on update, so an earlier row updated after the
 * rewound prompt stays, and a row that started after the retirement stays. Items without a
 * timeline position are local sends the daemon has not echoed and stay.
 */
function retireRewoundStreamItems(input: {
  tail: StreamItem[];
  head: StreamItem[];
  epoch: string;
  retirement: TimelineRetirement;
}): { tail: StreamItem[]; head: StreamItem[] } {
  const { tail, head, epoch, retirement } = input;
  return {
    tail: filterLaneWithSingleRetirement(tail, epoch, retirement.retireFromSeq, retirement.seq),
    head: filterLaneWithSingleRetirement(head, epoch, retirement.retireFromSeq, retirement.seq),
  };
}

/**
 * Applies a page's retirements to what this client holds. The page's own entries are already
 * active. Applying a retirement twice changes nothing, since its range is bounded.
 */
export function retireForPage(input: {
  payload: Pick<ProcessTimelineResponseInput["payload"], "epoch" | "retirements">;
  tail: StreamItem[];
  head: StreamItem[];
}): { tail: StreamItem[]; head: StreamItem[] } {
  const { payload, tail, head } = input;
  const retirements = payload.retirements;
  if (!retirements || retirements.length === 0 || (tail.length === 0 && head.length === 0)) {
    return { tail, head };
  }
  if (retirements.length === 1) {
    const single = retirements[0]!;
    return {
      tail: filterLaneWithSingleRetirement(tail, payload.epoch, single.retireFromSeq, single.seq),
      head: filterLaneWithSingleRetirement(head, payload.epoch, single.retireFromSeq, single.seq),
    };
  }

  const active: TimelineRetirement[] = [];
  for (let i = 0; i < retirements.length; i += 1) {
    const r = retirements[i]!;
    if (r.retireFromSeq < r.seq) {
      active.push(r);
    }
  }
  if (active.length === 0) {
    return { tail, head };
  }
  if (active.length === 1) {
    const single = active[0]!;
    return {
      tail: filterLaneWithSingleRetirement(tail, payload.epoch, single.retireFromSeq, single.seq),
      head: filterLaneWithSingleRetirement(head, payload.epoch, single.retireFromSeq, single.seq),
    };
  }

  active.sort((left, right) => left.retireFromSeq - right.retireFromSeq || left.seq - right.seq);
  const starts: number[] = [active[0]!.retireFromSeq];
  const ends: number[] = [active[0]!.seq];
  for (let i = 1; i < active.length; i += 1) {
    const r = active[i]!;
    const lastIdx = ends.length - 1;
    if (r.retireFromSeq <= ends[lastIdx]!) {
      if (r.seq > ends[lastIdx]!) {
        ends[lastIdx] = r.seq;
      }
    } else {
      starts.push(r.retireFromSeq);
      ends.push(r.seq);
    }
  }
  if (starts.length === 1) {
    return {
      tail: filterLaneWithSingleRetirement(tail, payload.epoch, starts[0]!, ends[0]!),
      head: filterLaneWithSingleRetirement(head, payload.epoch, starts[0]!, ends[0]!),
    };
  }
  return {
    tail: filterLaneWithMergedRetirements(tail, payload.epoch, starts, ends),
    head: filterLaneWithMergedRetirements(head, payload.epoch, starts, ends),
  };
}

function mergeTimelineCoverage(
  current: TimelineCursor,
  added: TimelineLoadedRange,
): TimelineCursor {
  const ranges = [
    { startSeq: current.startSeq, endSeq: current.endSeq },
    ...(current.retainedRanges ?? []),
    added,
  ].sort((left, right) => left.startSeq - right.startSeq || left.endSeq - right.endSeq);
  const merged: TimelineLoadedRange[] = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (!previous || range.startSeq > previous.endSeq + 1) {
      merged.push({ ...range });
      continue;
    }
    previous.endSeq = Math.max(previous.endSeq, range.endSeq);
  }
  const contiguousIndex = merged.findIndex(
    (range) => range.startSeq <= current.endSeq && range.endSeq >= current.endSeq,
  );
  const contiguous = merged[contiguousIndex];
  if (!contiguous) return current;
  const retainedRanges = merged.filter((_, index) => index !== contiguousIndex);
  return {
    epoch: current.epoch,
    startSeq: contiguous.startSeq,
    endSeq: contiguous.endSeq,
    ...(current.activeSegmentStartSeq !== undefined
      ? { activeSegmentStartSeq: current.activeSegmentStartSeq }
      : {}),
    ...(retainedRanges.length > 0 ? { retainedRanges } : {}),
  };
}

function timelineCursorEquals(left: TimelineCursor, right: TimelineCursor): boolean {
  if (
    left.epoch !== right.epoch ||
    left.startSeq !== right.startSeq ||
    left.endSeq !== right.endSeq ||
    (left.activeSegmentStartSeq ?? 0) !== (right.activeSegmentStartSeq ?? 0)
  ) {
    return false;
  }
  const leftRanges = left.retainedRanges ?? [];
  const rightRanges = right.retainedRanges ?? [];
  return (
    leftRanges.length === rightRanges.length &&
    leftRanges.every(
      (range, index) =>
        range.startSeq === rightRanges[index]?.startSeq &&
        range.endSeq === rightRanges[index]?.endSeq &&
        range.hasOlder === rightRanges[index]?.hasOlder,
    )
  );
}

interface TimelineResponseEntry extends TimelineMetricsEntry {
  sourceSeqRanges?: TimelineSeqRange[];
  collapsed?: string[];
  provider: string;
  item: AgentTimelineItem;
  timestamp: string;
}

export interface ProcessTimelineResponseInput {
  /** Null identifies an open legacy run. Absent when no run is streaming. */
  openTurnId?: string | null;
  payload: {
    agentId: string;
    direction: TimelineDirection;
    projection: "projected" | "canonical";
    reset: boolean;
    epoch: string;
    window: { minSeq: number; maxSeq: number; nextSeq: number };
    startCursor: { seq: number } | null;
    endCursor: { seq: number } | null;
    entries: TimelineResponseEntry[];
    error: string | null;
    hasNewer: boolean;
    hasOlder: boolean;
    mergeWindow?: boolean;
    retirements?: TimelineRetirement[];
    activeSegmentStartSeq?: number;
  };
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentCursor: TimelineCursor | undefined;
  isInitializing: boolean;
  hasActiveInitDeferred: boolean;
  initRequestDirection: InitRequestDirection;
  sendingClientMessageIds: readonly string[];
}

export interface ProcessTimelineResponseOutput {
  commit: "apply" | "discard";
  tail: StreamItem[];
  head: StreamItem[];
  cursor: TimelineCursor | null | undefined;
  cursorChanged: boolean;
  older: "available" | "none" | "unchanged";
  initResolution: "resolve" | "reject" | null;
  clearInitializing: boolean;
  error: string | null;
  sideEffects: TimelineReducerSideEffect[];
  acknowledgedClientMessageIds: string[];
}

export interface TimelineUnit {
  seq: number;
  seqEnd: number;
  sourceSeqRanges: TimelineSeqRange[];
  event: AgentStreamEventPayload;
  timestamp: Date;
}

interface TimelinePathResult {
  tail: StreamItem[];
  head: StreamItem[];
  cursor: TimelineCursor | null | undefined;
  cursorChanged: boolean;
  older: "available" | "none" | "unchanged";
  sideEffects: TimelineReducerSideEffect[];
  acknowledgedClientMessageIds: string[];
}

interface ProjectedRowLaneIndex {
  identityIndex?: Map<string, number>;
  assistantIndex?: Map<string, number>;
  thoughtIndex?: Map<string, number>;
}

function assistantProjectedRowKey(item: AssistantMessageItem): string | null {
  const ts = item.timestamp.getTime();
  if (Number.isNaN(ts)) return null;
  const msgPart =
    item.messageId !== undefined ? `1:${item.messageId.length}:${item.messageId}` : "0";
  return `${ts}:${msgPart}:${item.text}`;
}

function thoughtProjectedRowKey(text: string, timestamp: Date): string | null {
  const ts = timestamp.getTime();
  if (Number.isNaN(ts)) return null;
  return `${ts}:${text}`;
}

function buildProjectedRowLaneIndex(
  lane: readonly StreamItem[],
  needs: { identity: boolean; assistant: boolean; thought: boolean },
): ProjectedRowLaneIndex {
  const identityIndex = needs.identity ? new Map<string, number>() : undefined;
  const assistantIndex = needs.assistant ? new Map<string, number>() : undefined;
  const thoughtIndex = needs.thought ? new Map<string, number>() : undefined;
  if (!identityIndex && !assistantIndex && !thoughtIndex) {
    return {};
  }
  for (let i = 0; i < lane.length; i += 1) {
    const candidate = lane[i]!;
    if (identityIndex) {
      const identity = streamTimelineItemIdentity(candidate);
      if (identity !== null) {
        if (!identityIndex.has(identity)) {
          identityIndex.set(identity, i);
        }
        continue;
      }
    }
    if (assistantIndex && candidate.kind === "assistant_message") {
      const key = assistantProjectedRowKey(candidate);
      if (key !== null && !assistantIndex.has(key)) {
        assistantIndex.set(key, i);
      }
    } else if (thoughtIndex && candidate.kind === "thought") {
      const key = thoughtProjectedRowKey(candidate.text, candidate.timestamp);
      if (key !== null && !thoughtIndex.has(key)) {
        thoughtIndex.set(key, i);
      }
    }
  }
  return { identityIndex, assistantIndex, thoughtIndex };
}

function lookupProjectedRowIndex(index: ProjectedRowLaneIndex, incoming: StreamItem): number {
  const incomingIdentity = streamTimelineItemIdentity(incoming);
  if (incomingIdentity !== null) {
    return index.identityIndex?.get(incomingIdentity) ?? -1;
  }
  if (incoming.kind === "assistant_message") {
    const key = assistantProjectedRowKey(incoming);
    return key !== null ? (index.assistantIndex?.get(key) ?? -1) : -1;
  }
  if (incoming.kind === "thought") {
    const key = thoughtProjectedRowKey(incoming.text, incoming.timestamp);
    return key !== null ? (index.thoughtIndex?.get(key) ?? -1) : -1;
  }
  return -1;
}

function scanHydratedReconcileNeeds(hydrated: readonly StreamItem[]): {
  hasUserMessages: boolean;
  identity: boolean;
  assistant: boolean;
  thought: boolean;
} {
  let hasUserMessages = false;
  let identity = false;
  let assistant = false;
  let thought = false;
  for (let i = 0; i < hydrated.length; i += 1) {
    const item = hydrated[i]!;
    if (item.kind === "user_message") {
      hasUserMessages = true;
    } else if (item.kind === "plugin" || isAgentToolCallItem(item)) {
      identity = true;
    } else if (item.kind === "assistant_message") {
      assistant = true;
    } else if (item.kind === "thought") {
      thought = true;
    }
  }
  return { hasUserMessages, identity, assistant, thought };
}

function mergeProjectedRowItem(existing: StreamItem, incoming: StreamItem): StreamItem {
  if (isAgentToolCallItem(existing) && isAgentToolCallItem(incoming)) {
    return mergeAgentToolCallItem(
      existing,
      incoming.payload.data,
      incoming.timestamp,
      incoming.timelineCursor,
    );
  }
  return { ...incoming, id: existing.id };
}

export function reconcilePromptWindowItems(input: {
  hydrated: StreamItem[];
  tail: StreamItem[];
  head: StreamItem[];
}): {
  page: StreamItem[];
  tail: StreamItem[];
  head: StreamItem[];
  acknowledgedClientMessageIds: string[];
} {
  if (input.hydrated.length === 0) {
    return {
      page: [],
      tail: input.tail,
      head: input.head,
      acknowledgedClientMessageIds: [],
    };
  }

  const needs = scanHydratedReconcileNeeds(input.hydrated);
  const tailProjected = buildProjectedRowLaneIndex(input.tail, needs);
  const headProjected = buildProjectedRowLaneIndex(input.head, needs);
  const tailUserIndex = needs.hasUserMessages
    ? createCanonicalUserMessageIndex(input.tail)
    : undefined;
  const headUserIndex = needs.hasUserMessages
    ? createCanonicalUserMessageIndex(input.head)
    : undefined;

  let tail = input.tail;
  let head = input.head;
  let tailCloned = false;
  let headCloned = false;
  const ensureMutableTail = (): StreamItem[] => {
    if (!tailCloned) {
      tail = input.tail.slice();
      tailCloned = true;
    }
    return tail;
  };
  const ensureMutableHead = (): StreamItem[] => {
    if (!headCloned) {
      head = input.head.slice();
      headCloned = true;
    }
    return head;
  };

  const page: StreamItem[] = [];
  const acknowledgedClientMessageIds: string[] = [];

  for (let i = 0; i < input.hydrated.length; i += 1) {
    const item = input.hydrated[i]!;
    if (item.kind !== "user_message") {
      const tailIndex = lookupProjectedRowIndex(tailProjected, item);
      if (tailIndex >= 0 && tail[tailIndex]) {
        ensureMutableTail()[tailIndex] = mergeProjectedRowItem(tail[tailIndex]!, item);
        continue;
      }
      const headIndex = lookupProjectedRowIndex(headProjected, item);
      if (headIndex >= 0 && head[headIndex]) {
        ensureMutableHead()[headIndex] = mergeProjectedRowItem(head[headIndex]!, item);
        continue;
      }
      page.push(item);
      continue;
    }

    const match = tailUserIndex?.take(item, "existing") ?? headUserIndex?.take(item, "existing");
    if (!match) {
      page.push(item);
      continue;
    }
    page.push(match.message);
    if (item.clientMessageId !== undefined) {
      acknowledgedClientMessageIds.push(item.clientMessageId);
    }
  }

  if (tailUserIndex && tailUserIndex.removedCount > 0) {
    tail = tailUserIndex.compact(tail);
  }
  if (headUserIndex && headUserIndex.removedCount > 0) {
    head = headUserIndex.compact(head);
  }

  return { page, tail, head, acknowledgedClientMessageIds };
}

function classifySessionTimelineSeq({
  cursor,
  epoch,
  seq,
}: {
  cursor: SessionTimelineSeqCursor;
  epoch: string;
  seq: number;
}): SessionTimelineSeqDecision {
  if (!cursor) {
    // A synced chat without coverage was empty when it last caught up. Only an epoch's
    // first row can start coverage; a later row means rows before it were missed, for
    // example while offline, and a cursor started there would hide them from catch-up.
    return seq === 1 ? "init" : "gap";
  }
  if (cursor.epoch !== epoch) {
    return "drop_epoch";
  }
  if (seq <= cursor.endSeq) {
    return "drop_stale";
  }
  if (seq === cursor.endSeq + 1) {
    return "accept";
  }
  return "gap";
}

function deriveBootstrapTailTimelinePolicy({
  direction,
  reset,
  epoch,
  endCursor,
  isInitializing,
  hasActiveInitDeferred,
}: {
  direction: TimelineDirection;
  reset: boolean;
  epoch: string;
  endCursor: { seq: number } | null;
  isInitializing: boolean;
  hasActiveInitDeferred: boolean;
}): {
  replace: boolean;
  catchUpCursor: { epoch: string; endSeq: number } | null;
} {
  if (reset) {
    return { replace: true, catchUpCursor: null };
  }

  const isBootstrapTailInit = direction === "tail" && isInitializing && hasActiveInitDeferred;
  if (!isBootstrapTailInit) {
    return { replace: false, catchUpCursor: null };
  }

  return {
    replace: true,
    catchUpCursor: endCursor ? { epoch, endSeq: endCursor.seq } : null,
  };
}

type ResumeTailPolicy =
  | { kind: "not_resume" }
  | { kind: "discard" }
  | { kind: "append" }
  | { kind: "replace"; preserveContinuity: boolean };

function deriveResumeTailPolicy(input: {
  direction: TimelineDirection;
  reset: boolean;
  epoch: string;
  windowMaxSeq: number;
  pageStartSeq: number | null;
  currentCursor: TimelineCursor | undefined;
  bootstrapReplace: boolean;
}): ResumeTailPolicy {
  if (input.direction !== "tail" || input.reset || input.bootstrapReplace || !input.currentCursor) {
    return { kind: "not_resume" };
  }
  if (input.currentCursor.epoch !== input.epoch) {
    return { kind: "replace", preserveContinuity: false };
  }
  if (input.windowMaxSeq === input.currentCursor.endSeq) {
    return { kind: "discard" };
  }
  if (input.windowMaxSeq < input.currentCursor.endSeq) {
    return { kind: "replace", preserveContinuity: false };
  }
  if (input.pageStartSeq !== null && input.pageStartSeq <= input.currentCursor.endSeq + 1) {
    return { kind: "append" };
  }
  return { kind: "replace", preserveContinuity: true };
}

function shouldPreserveReplacementContinuity(input: {
  isResumeReplacement: boolean;
  resumePolicy: ResumeTailPolicy;
  currentEpoch: string | undefined;
  responseEpoch: string;
  reset: boolean;
}): boolean {
  if (input.isResumeReplacement && input.resumePolicy.kind === "replace") {
    return input.resumePolicy.preserveContinuity;
  }
  return input.currentEpoch === input.responseEpoch || !input.reset;
}

function itemTimelineSeq(item: StreamItem): number {
  return item.timelineCursor?.anchorSeq ?? Number.POSITIVE_INFINITY;
}

function isMonotonicBySeq(items: readonly StreamItem[]): boolean {
  if (items.length === 0) return true;
  let prev = itemTimelineSeq(items[0]!);
  if (Number.isNaN(prev)) return false;
  for (let i = 1; i < items.length; i += 1) {
    const curr = itemTimelineSeq(items[i]!);
    if (!(prev <= curr)) {
      return false;
    }
    prev = curr;
  }
  return true;
}

export function collectStreamItemIds(
  primary: readonly StreamItem[],
  secondary?: readonly StreamItem[],
): Set<string> {
  const ids = new Set<string>();
  for (const item of primary) {
    ids.add(item.id);
  }
  if (secondary) {
    for (const item of secondary) {
      ids.add(item.id);
    }
  }
  return ids;
}

function concatStreamItems(
  first: readonly StreamItem[],
  second: readonly StreamItem[],
): StreamItem[] {
  const out: StreamItem[] = [];
  for (let i = 0; i < first.length; i += 1) {
    out.push(first[i]!);
  }
  for (let i = 0; i < second.length; i += 1) {
    out.push(second[i]!);
  }
  return out;
}

export function mergeTimelineItemsBySeq(
  tail: readonly StreamItem[],
  page: readonly StreamItem[],
): StreamItem[] {
  const tailLen = tail.length;
  const pageLen = page.length;
  if (tailLen === 0 && pageLen === 0) return [];

  if (isMonotonicBySeq(tail) && isMonotonicBySeq(page)) {
    if (pageLen === 0) return tail.slice();
    if (tailLen === 0) return page.slice();

    const tailFirst = itemTimelineSeq(tail[0]!);
    const tailLast = itemTimelineSeq(tail[tailLen - 1]!);
    const pageFirst = itemTimelineSeq(page[0]!);
    const pageLast = itemTimelineSeq(page[pageLen - 1]!);

    // Non-overlapping prepend: every page item strictly precedes every tail item.
    if (pageLast < tailFirst) {
      return concatStreamItems(page, tail);
    }
    // Non-overlapping append: every tail item precedes (or ties with lower order) every page item.
    if (tailLast <= pageFirst) {
      return concatStreamItems(tail, page);
    }

    // Both sides are monotonic and overlap: O(N) stable two-pointer merge.
    const merged: StreamItem[] = [];
    let tailIndex = 0;
    let pageIndex = 0;
    let tailSeq = tailFirst;
    let pageSeq = pageFirst;

    while (tailIndex < tailLen && pageIndex < pageLen) {
      if (tailSeq <= pageSeq) {
        merged.push(tail[tailIndex++]!);
        if (tailIndex < tailLen) {
          tailSeq = itemTimelineSeq(tail[tailIndex]!);
        }
      } else {
        merged.push(page[pageIndex++]!);
        if (pageIndex < pageLen) {
          pageSeq = itemTimelineSeq(page[pageIndex]!);
        }
      }
    }
    while (tailIndex < tailLen) {
      merged.push(tail[tailIndex++]!);
    }
    while (pageIndex < pageLen) {
      merged.push(page[pageIndex++]!);
    }
    return merged;
  }

  // Non-monotonic fallback: preserve exact stable sort and tie-breaking semantics.
  return tail
    .concat(page)
    .map((item, order) => ({ item, order }))
    .sort((left, right) => {
      const leftSeq = itemTimelineSeq(left.item);
      const rightSeq = itemTimelineSeq(right.item);
      return leftSeq - rightSeq || left.order - right.order;
    })
    .map(({ item }) => item);
}

function mergeTimelineWindow(args: {
  timelineUnits: TimelineUnit[];
  payload: ProcessTimelineResponseInput["payload"];
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentCursor: TimelineCursor | undefined;
  toHydratedEvents: (units: TimelineUnit[]) => Array<{
    event: AgentStreamEventPayload;
    timestamp: Date;
    timelineCursor: TimelinePosition;
  }>;
}): TimelinePathResult {
  const { timelineUnits, payload, currentTail, currentHead, currentCursor, toHydratedEvents } =
    args;
  if (!payload.startCursor || !payload.endCursor || currentCursor?.epoch !== payload.epoch) {
    return {
      tail: currentTail,
      head: currentHead,
      cursor: currentCursor,
      cursorChanged: false,
      older: "unchanged",
      sideEffects: [],
      acknowledgedClientMessageIds: [],
    };
  }

  const startSeq = payload.startCursor.seq;
  const endSeq = payload.endCursor.seq;
  const projected = reconcileOverlappingProjectedStreamItems({
    tail: currentTail,
    head: currentHead,
    units: timelineUnits,
    epoch: payload.epoch,
    currentEndSeq: currentCursor.endSeq,
  });
  // Reconciled rows already contain the page snapshot and skip hydration below.
  const reconciledEnds = new Set(Array.from(projected.reconciledUnits, (unit) => unit.seqEnd));
  // Later work on the page seals a live thought before history is ordered.
  const liveThought = projected.head.at(-1);
  const position = liveThought?.kind === "thought" ? liveThought.timelineCursor : undefined;
  const seal = position?.epoch === payload.epoch && position.seq < endSeq;
  let retainedHead = projected.head;
  let history = projected.tail;
  if (seal) {
    history = flushHeadToTail(history, retainedHead);
    retainedHead = [];
  }
  const retainedTail = history.filter((item) => {
    const cursor = item.timelineCursor;
    if (cursor?.epoch !== payload.epoch) return true;
    const outsideWindow = cursor.seq < startSeq || cursor.seq > endSeq;
    return outsideWindow || reconciledEnds.has(cursor.seq);
  });
  const reservedItemIds = collectStreamItemIds(retainedTail, retainedHead);
  const hydrated = hydrateStreamState(
    toHydratedEvents(timelineUnits.filter((unit) => !projected.reconciledUnits.has(unit))),
    {
      source: "canonical",
      reservedItemIds,
    },
  );
  const reconciled = reconcilePromptWindowItems({
    hydrated,
    tail: retainedTail,
    head: retainedHead,
  });
  const tail = mergeTimelineItemsBySeq(reconciled.tail, reconciled.page);
  const cursor = mergeTimelineCoverage(currentCursor, {
    startSeq,
    endSeq,
    hasOlder: payload.hasOlder,
  });
  const earliestLoadedSeq = Math.min(
    currentCursor.startSeq,
    ...(currentCursor.retainedRanges ?? []).map((range) => range.startSeq),
  );
  let older: TimelinePathResult["older"] = "unchanged";
  if (startSeq <= earliestLoadedSeq) {
    older = payload.hasOlder ? "available" : "none";
  }

  return {
    tail,
    head: reconciled.head,
    cursor,
    cursorChanged: !timelineCursorEquals(currentCursor, cursor),
    older,
    sideEffects: [],
    acknowledgedClientMessageIds: reconciled.acknowledgedClientMessageIds,
  };
}

function shouldResolveTimelineInit({
  hasActiveInitDeferred,
  hasNewer,
  isInitializing,
  initRequestDirection,
  responseDirection,
  reset,
}: {
  hasActiveInitDeferred: boolean;
  hasNewer: boolean;
  isInitializing: boolean;
  initRequestDirection: InitRequestDirection;
  responseDirection: TimelineDirection;
  reset: boolean;
}): boolean {
  if (!hasActiveInitDeferred || !isInitializing) {
    return false;
  }
  if (reset) {
    return true;
  }
  if (responseDirection === "after" && hasNewer) {
    return false;
  }
  return responseDirection === initRequestDirection;
}

function applyTimelineReplacePath(args: {
  timelineUnits: TimelineUnit[];
  payload: ProcessTimelineResponseInput["payload"];
  bootstrapPolicy: ReturnType<typeof deriveBootstrapTailTimelinePolicy>;
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  sendingClientMessageIds: readonly string[];
  preserveContinuity: boolean;
  toHydratedEvents: (
    units: TimelineUnit[],
  ) => Array<{ event: AgentStreamEventPayload; timestamp: Date }>;
}): TimelinePathResult {
  const {
    timelineUnits,
    payload,
    bootstrapPolicy,
    currentTail,
    currentHead,
    sendingClientMessageIds,
    preserveContinuity,
    toHydratedEvents,
  } = args;
  const hydratedTail = hydrateStreamState(toHydratedEvents(timelineUnits), {
    source: "canonical",
  });
  const { tail, head, acknowledgedClientMessageIds } = replaceWithCanonicalStream({
    canonical: hydratedTail,
    previousTail: currentTail,
    previousHead: currentHead,
    sendingClientMessageIds,
    preserveContinuity,
    canonicalCoverage: {
      epoch: payload.epoch,
      endSeq: payload.endCursor?.seq ?? null,
    },
  });
  const cursor: TimelineCursor | null =
    payload.startCursor && payload.endCursor
      ? {
          epoch: payload.epoch,
          startSeq: payload.startCursor.seq,
          endSeq: payload.endCursor.seq,
        }
      : null;
  const sideEffects: TimelineReducerSideEffect[] = [];
  // Only schedule a follow-up catch-up after a bootstrap tail when live rows already overtook the
  // snapshot while it was in flight; otherwise the live subscription delivers seq endSeq + 1 next.
  const catchUpCursor = bootstrapPolicy.catchUpCursor;
  if (
    catchUpCursor &&
    currentHead.some((item) => {
      const itemCursor = item.timelineCursor;
      return itemCursor?.epoch === catchUpCursor.epoch && itemCursor.seq > catchUpCursor.endSeq;
    })
  ) {
    sideEffects.push({ type: "catch_up", cursor: catchUpCursor });
  }
  return {
    tail,
    head,
    cursor,
    cursorChanged: true,
    older: payload.hasOlder ? "available" : "none",
    sideEffects,
    acknowledgedClientMessageIds,
  };
}
interface IncrementalAcceptResult {
  acceptedUnits: TimelineUnit[];
  cursor: TimelineCursor | undefined;
  gapCursor: { epoch: string; endSeq: number } | null;
}

function acceptIncrementalTimelineUnits(args: {
  timelineUnits: TimelineUnit[];
  payload: ProcessTimelineResponseInput["payload"];
  currentCursor: TimelineCursor | undefined;
}): IncrementalAcceptResult {
  const { timelineUnits, payload, currentCursor } = args;
  const firstUnit = timelineUnits[0];
  const lastUnit = timelineUnits[timelineUnits.length - 1];
  const responseStartSeq = payload.startCursor?.seq ?? firstUnit?.seq;
  const responseEndSeq = payload.endCursor?.seq ?? lastUnit?.seqEnd;

  if (responseStartSeq === undefined || responseEndSeq === undefined) {
    return { acceptedUnits: [], cursor: currentCursor, gapCursor: null };
  }

  if (!currentCursor) {
    return {
      acceptedUnits: timelineUnits,
      cursor: { epoch: payload.epoch, startSeq: responseStartSeq, endSeq: responseEndSeq },
      gapCursor: null,
    };
  }

  if (currentCursor.epoch !== payload.epoch) {
    return { acceptedUnits: [], cursor: currentCursor, gapCursor: null };
  }

  if (
    (!payload.startCursor || !payload.endCursor) &&
    responseStartSeq <= currentCursor.endSeq &&
    responseEndSeq > currentCursor.endSeq
  ) {
    return {
      acceptedUnits: [],
      cursor: currentCursor,
      gapCursor: { epoch: currentCursor.epoch, endSeq: currentCursor.endSeq },
    };
  }

  if (responseEndSeq <= currentCursor.endSeq) {
    return { acceptedUnits: [], cursor: currentCursor, gapCursor: null };
  }

  if (responseStartSeq > currentCursor.endSeq + 1) {
    return {
      acceptedUnits: [],
      cursor: currentCursor,
      gapCursor: { epoch: currentCursor.epoch, endSeq: currentCursor.endSeq },
    };
  }

  return {
    acceptedUnits: timelineUnits,
    cursor: { ...currentCursor, endSeq: responseEndSeq },
    gapCursor: null,
  };
}

function acceptOlderTimelineUnits(args: {
  timelineUnits: TimelineUnit[];
  payload: ProcessTimelineResponseInput["payload"];
  currentCursor: TimelineCursor | undefined;
}): IncrementalAcceptResult {
  const { timelineUnits, payload, currentCursor } = args;
  if (!currentCursor || currentCursor.epoch !== payload.epoch) {
    return { acceptedUnits: [], cursor: currentCursor, gapCursor: null };
  }

  const firstUnit = timelineUnits[0];
  const lastUnit = timelineUnits[timelineUnits.length - 1];
  const responseStartSeq = payload.startCursor?.seq ?? firstUnit?.seq;
  const responseEndSeq = payload.endCursor?.seq ?? lastUnit?.seqEnd;
  if (
    responseStartSeq === undefined ||
    responseEndSeq === undefined ||
    responseEndSeq !== currentCursor.startSeq - 1
  ) {
    return { acceptedUnits: [], cursor: currentCursor, gapCursor: null };
  }

  return {
    acceptedUnits: timelineUnits,
    cursor: mergeTimelineCoverage(currentCursor, {
      startSeq: responseStartSeq,
      endSeq: responseEndSeq,
      hasOlder: payload.hasOlder,
    }),
    gapCursor: null,
  };
}

function mergePrependedCanonicalTail(olderTail: StreamItem[], currentTail: StreamItem[]) {
  if (olderTail.length === 0) {
    return currentTail;
  }
  if (currentTail.length === 0) {
    return olderTail;
  }

  const remainingOlder: StreamItem[] = [];
  let reconciledCurrent = currentTail;
  for (const item of olderTail) {
    if (item.kind !== "user_message") {
      remainingOlder.push(item);
      continue;
    }
    const result = upsertUserMessageAcrossStream({
      tail: reconciledCurrent,
      head: [],
      message: item,
      insert: "prepend-tail",
      presentation: "existing",
    });
    if (result.location?.matched) {
      remainingOlder.push(result.location.message);
      reconciledCurrent = [
        ...result.tail.slice(0, result.location.index),
        ...result.tail.slice(result.location.index + 1),
      ];
    } else {
      remainingOlder.push(item);
    }
  }
  olderTail = remainingOlder;
  currentTail = reconciledCurrent;
  if (olderTail.length === 0) return currentTail;

  const olderLast = olderTail.at(-1);
  const currentFirst = currentTail[0];

  const identityMerge = mergeTimelineIdentityBoundary(olderTail, currentTail);
  if (identityMerge) return identityMerge;

  if (olderLast?.kind !== "assistant_message" || currentFirst?.kind !== "assistant_message") {
    return [...olderTail, ...currentTail];
  }

  const mergedAssistant: AssistantMessageItem = {
    ...currentFirst,
    text: `${olderLast.text}${currentFirst.text}`,
  };
  if (mergedAssistant.messageId === undefined && olderLast.messageId !== undefined) {
    mergedAssistant.messageId = olderLast.messageId;
  }

  return [...olderTail.slice(0, -1), mergedAssistant, ...currentTail.slice(1)];
}

function mergeTimelineIdentityBoundary(
  olderTail: StreamItem[],
  currentTail: StreamItem[],
): StreamItem[] | null {
  const olderLast = olderTail.at(-1);
  const currentFirst = currentTail[0];
  if (!olderLast || !currentFirst) return null;
  const olderIdentity = streamTimelineItemIdentity(olderLast);
  if (olderIdentity === null || olderIdentity !== streamTimelineItemIdentity(currentFirst)) {
    return null;
  }
  if (olderLast.kind === "plugin" && currentFirst.kind === "plugin") {
    return [...olderTail.slice(0, -1), currentFirst, ...currentTail.slice(1)];
  }
  if (!isAgentToolCallItem(olderLast) || !isAgentToolCallItem(currentFirst)) return null;
  return [
    ...olderTail.slice(0, -1),
    mergeAgentToolCallItem(olderLast, currentFirst.payload.data, currentFirst.timestamp),
    ...currentTail.slice(1),
  ];
}

function mergeOlderTimelinePage(input: {
  page: StreamItem[];
  currentTail: StreamItem[];
  epoch: string;
  startSeq: number;
  endSeq: number;
}): StreamItem[] {
  const retainedBefore: StreamItem[] = [];
  const currentAtOrAfterPage: StreamItem[] = [];
  for (const item of input.currentTail) {
    const cursor = item.timelineCursor;
    if (cursor?.epoch !== input.epoch) {
      currentAtOrAfterPage.push(item);
    } else if (cursor.seq < input.startSeq) {
      retainedBefore.push(item);
    } else if (cursor.seq > input.endSeq) {
      currentAtOrAfterPage.push(item);
    }
  }
  return [...retainedBefore, ...mergePrependedCanonicalTail(input.page, currentAtOrAfterPage)];
}

function replaceLiveAssistantWithProjectedText(params: {
  head: StreamItem[];
  event: AgentStreamEventPayload;
  timestamp: Date;
  timelineCursor: TimelinePosition;
}): StreamItem[] | null {
  const { head, event, timestamp, timelineCursor } = params;
  if (event.type !== "timeline" || event.item.type !== "assistant_message") {
    return null;
  }
  const index = head.findLastIndex((item) => item.kind === "assistant_message");
  const current = head[index];
  if (!current || current.kind !== "assistant_message") {
    return null;
  }
  if (!event.item.text.startsWith(current.text)) {
    return null;
  }
  const next = [...head];
  next[index] = {
    ...current,
    text: event.item.text,
    timestamp,
    ...advanceTimelinePosition(current.timelineCursor, timelineCursor),
  };
  return next;
}

const OVERLAP_SHORT_TEXT_LIMIT = 64;

function isAssistantMessageItem(item: StreamItem): boolean {
  return item.kind === "assistant_message";
}

function isAssistantWithoutMessageId(item: StreamItem): boolean {
  return item.kind === "assistant_message" && !item.messageId;
}

function isThoughtItem(item: StreamItem): boolean {
  return item.kind === "thought";
}

function insertSortedSlotIndex(indices: number[], index: number): void {
  const len = indices.length;
  if (len === 0 || indices[len - 1]! < index) {
    indices.push(index);
    return;
  }
  if (indices[len - 1] === index) return;
  let low = 0;
  let high = len - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const val = indices[mid]!;
    if (val === index) return;
    if (val < index) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  indices.splice(low, 0, index);
}

type SlotIndexEntry = number | number[];

function addSlotIndexEntry(map: Map<string, SlotIndexEntry>, key: string, index: number): void {
  const existing = map.get(key);
  if (existing === undefined) {
    map.set(key, index);
    return;
  }
  if (typeof existing === "number") {
    if (existing === index) return;
    map.set(key, existing < index ? [existing, index] : [index, existing]);
    return;
  }
  insertSortedSlotIndex(existing, index);
}

function coversAssistantItem(
  candidate: AssistantMessageItem,
  epoch: string,
  ranges: readonly TimelineSeqRange[],
): boolean {
  const cursor = candidate.timelineCursor;
  if (cursor?.epoch !== epoch) return false;
  for (let r = 0; r < ranges.length; r += 1) {
    const range = ranges[r]!;
    if (range.startSeq <= cursor.seq && cursor.seq <= range.endSeq) {
      return true;
    }
  }
  return false;
}

function findLastPrefixMatchInBucket(
  bucket: SlotIndexEntry,
  buffer: readonly (StreamItem | undefined)[],
  projectedText: string,
  best: number,
  isCandidate: (item: StreamItem) => boolean,
): number {
  const matchesAt = (idx: number): boolean => {
    const item = buffer[idx];
    return (
      item !== undefined &&
      isCandidate(item) &&
      (item.kind === "assistant_message" || item.kind === "thought") &&
      projectedText.startsWith(item.text)
    );
  };
  if (typeof bucket === "number") {
    return bucket > best && matchesAt(bucket) ? bucket : best;
  }
  for (let i = bucket.length - 1; i >= 0; i -= 1) {
    const idx = bucket[i]!;
    if (idx <= best) break;
    if (matchesAt(idx)) return idx;
  }
  return best;
}

function findLastExactMatchInBucket(
  bucket: SlotIndexEntry,
  buffer: readonly (StreamItem | undefined)[],
  slice: string,
  best: number,
  isCandidate: (item: StreamItem) => boolean,
): number {
  const matchesAt = (idx: number): boolean => {
    const item = buffer[idx];
    return (
      item !== undefined &&
      isCandidate(item) &&
      (item.kind === "assistant_message" || item.kind === "thought") &&
      item.text === slice
    );
  };
  if (typeof bucket === "number") {
    return bucket > best && matchesAt(bucket) ? bucket : best;
  }
  for (let i = bucket.length - 1; i >= 0; i -= 1) {
    const idx = bucket[i]!;
    if (idx <= best) break;
    if (matchesAt(idx)) return idx;
  }
  return best;
}

class OverlapPrefixTextIndex {
  private readonly shortByLength = new Map<number, Map<string, SlotIndexEntry>>();
  private readonly shortLengths: number[] = [];
  private shortLengthsDirty = false;
  private readonly longByPrefix = new Map<string, SlotIndexEntry>();
  maxSlotIndex = -1;

  add(text: string, index: number): void {
    if (index > this.maxSlotIndex) {
      this.maxSlotIndex = index;
    }
    const len = text.length;
    if (len < OVERLAP_SHORT_TEXT_LIMIT) {
      let byText = this.shortByLength.get(len);
      if (!byText) {
        byText = new Map<string, SlotIndexEntry>();
        this.shortByLength.set(len, byText);
        this.shortLengths.push(len);
        this.shortLengthsDirty = true;
      }
      addSlotIndexEntry(byText, text, index);
      return;
    }
    addSlotIndexEntry(this.longByPrefix, text.slice(0, OVERLAP_SHORT_TEXT_LIMIT), index);
  }

  findLastMatch(
    buffer: readonly (StreamItem | undefined)[],
    projectedText: string,
    minIndex: number,
    isCandidate: (item: StreamItem) => boolean,
  ): number {
    if (this.maxSlotIndex <= minIndex) return minIndex;
    let best = minIndex;
    const projectedLen = projectedText.length;

    if (projectedLen >= OVERLAP_SHORT_TEXT_LIMIT && this.longByPrefix.size > 0) {
      const bucket = this.longByPrefix.get(projectedText.slice(0, OVERLAP_SHORT_TEXT_LIMIT));
      if (bucket !== undefined) {
        best = findLastPrefixMatchInBucket(bucket, buffer, projectedText, best, isCandidate);
      }
    }

    if (this.shortLengths.length === 0 || best >= this.maxSlotIndex) {
      return best;
    }
    if (this.shortLengthsDirty) {
      this.shortLengths.sort((a, b) => a - b);
      this.shortLengthsDirty = false;
    }
    for (let li = 0; li < this.shortLengths.length; li += 1) {
      const len = this.shortLengths[li]!;
      if (len > projectedLen) break;
      const byText = this.shortByLength.get(len);
      if (!byText) continue;
      const slice = len === projectedLen ? projectedText : projectedText.slice(0, len);
      const bucket = byText.get(slice);
      if (bucket !== undefined) {
        best = findLastExactMatchInBucket(bucket, buffer, slice, best, isCandidate);
      }
    }

    return best;
  }
}

function findLastAssistantByMessageId(
  entry: SlotIndexEntry | undefined,
  items: readonly (StreamItem | undefined)[],
  projectedMessageId: string,
): number {
  if (entry === undefined) return -1;
  const matchesAt = (idx: number): boolean => {
    const item = items[idx];
    return (
      item !== undefined &&
      item.kind === "assistant_message" &&
      item.messageId === projectedMessageId
    );
  };
  if (typeof entry === "number") {
    return matchesAt(entry) ? entry : -1;
  }
  for (let i = entry.length - 1; i >= 0; i -= 1) {
    const idx = entry[i]!;
    if (matchesAt(idx)) return idx;
  }
  return -1;
}

function findLastCoveredAssistantByMessageId(
  entry: SlotIndexEntry | undefined,
  items: readonly (StreamItem | undefined)[],
  projectedMessageId: string,
  epoch: string,
  ranges: readonly TimelineSeqRange[],
): { current: AssistantMessageItem; index: number } | null {
  if (entry === undefined) return null;
  const matchAt = (idx: number): { current: AssistantMessageItem; index: number } | null => {
    const item = items[idx];
    if (
      item !== undefined &&
      item.kind === "assistant_message" &&
      item.messageId === projectedMessageId &&
      coversAssistantItem(item, epoch, ranges)
    ) {
      return { current: item, index: idx };
    }
    return null;
  };
  if (typeof entry === "number") {
    return matchAt(entry);
  }
  for (let i = entry.length - 1; i >= 0; i -= 1) {
    const found = matchAt(entry[i]!);
    if (found) return found;
  }
  return null;
}

class OverlapLaneState {
  private readonly original: StreamItem[];
  private buffer: (StreamItem | undefined)[] | null = null;
  private removedCount = 0;

  private assistantByMessageId: Map<string, SlotIndexEntry> | null = null;
  private assistantNoMsgIdText: OverlapPrefixTextIndex | null = null;
  private assistantAllText: OverlapPrefixTextIndex | null = null;
  private thoughtText: OverlapPrefixTextIndex | null = null;

  constructor(items: StreamItem[]) {
    this.original = items;
  }

  private get items(): readonly (StreamItem | undefined)[] {
    return this.buffer ?? this.original;
  }

  private ensureMutable(): (StreamItem | undefined)[] {
    if (this.buffer === null) {
      this.buffer = this.original.slice();
    }
    return this.buffer;
  }

  private ensureAssistantMessageIdIndices(): {
    byMessageId: Map<string, SlotIndexEntry>;
    noMsgIdText: OverlapPrefixTextIndex;
  } {
    if (this.assistantByMessageId === null || this.assistantNoMsgIdText === null) {
      const byMessageId = new Map<string, SlotIndexEntry>();
      const noMsgIdText = new OverlapPrefixTextIndex();
      const items = this.items;
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item === undefined || item.kind !== "assistant_message") continue;
        if (item.messageId !== undefined) {
          addSlotIndexEntry(byMessageId, item.messageId, i);
        }
        if (!item.messageId) {
          noMsgIdText.add(item.text, i);
        }
      }
      this.assistantByMessageId = byMessageId;
      this.assistantNoMsgIdText = noMsgIdText;
    }
    return {
      byMessageId: this.assistantByMessageId,
      noMsgIdText: this.assistantNoMsgIdText,
    };
  }

  private ensureAssistantAllText(): OverlapPrefixTextIndex {
    if (this.assistantAllText === null) {
      const index = new OverlapPrefixTextIndex();
      const items = this.items;
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item !== undefined && item.kind === "assistant_message") {
          index.add(item.text, i);
        }
      }
      this.assistantAllText = index;
    }
    return this.assistantAllText;
  }

  private ensureThoughtText(): OverlapPrefixTextIndex {
    if (this.thoughtText === null) {
      const index = new OverlapPrefixTextIndex();
      const items = this.items;
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item !== undefined && item.kind === "thought") {
          index.add(item.text, i);
        }
      }
      this.thoughtText = index;
    }
    return this.thoughtText;
  }

  findLastAssistantMatch(
    projectedText: string,
    projectedMessageId: string | undefined,
    bridgesSteer: boolean,
    epoch: string,
    ranges: readonly TimelineSeqRange[],
  ): { current: AssistantMessageItem; index: number } | null {
    const items = this.items;
    if (items.length === 0) return null;

    if (bridgesSteer) {
      if (projectedMessageId === undefined) return null;
      const { byMessageId } = this.ensureAssistantMessageIdIndices();
      return findLastCoveredAssistantByMessageId(
        byMessageId.get(projectedMessageId),
        items,
        projectedMessageId,
        epoch,
        ranges,
      );
    }

    if (projectedMessageId) {
      const { byMessageId, noMsgIdText } = this.ensureAssistantMessageIdIndices();
      const msgBest = findLastAssistantByMessageId(
        byMessageId.get(projectedMessageId),
        items,
        projectedMessageId,
      );
      const best = noMsgIdText.findLastMatch(
        items,
        projectedText,
        msgBest,
        isAssistantWithoutMessageId,
      );
      if (best < 0) return null;
      const current = items[best];
      return current?.kind === "assistant_message" ? { current, index: best } : null;
    }

    const best = this.ensureAssistantAllText().findLastMatch(
      items,
      projectedText,
      -1,
      isAssistantMessageItem,
    );
    if (best < 0) return null;
    const current = items[best];
    return current?.kind === "assistant_message" ? { current, index: best } : null;
  }

  findLastThoughtMatch(
    projectedText: string,
  ): { current: Extract<StreamItem, { kind: "thought" }>; index: number } | null {
    const items = this.items;
    if (items.length === 0) return null;
    const best = this.ensureThoughtText().findLastMatch(items, projectedText, -1, isThoughtItem);
    if (best < 0) return null;
    const current = items[best];
    return current?.kind === "thought" ? { current, index: best } : null;
  }

  replaceAt(index: number, replacement: StreamItem): void {
    const buf = this.ensureMutable();
    const prev = buf[index];
    buf[index] = replacement;
    if (replacement.kind === "assistant_message") {
      if (this.assistantByMessageId !== null && replacement.messageId !== undefined) {
        addSlotIndexEntry(this.assistantByMessageId, replacement.messageId, index);
      }
      if (this.assistantNoMsgIdText !== null && !replacement.messageId) {
        this.assistantNoMsgIdText.add(replacement.text, index);
      }
      if (this.assistantAllText !== null) {
        this.assistantAllText.add(replacement.text, index);
      }
    } else if (replacement.kind === "thought") {
      if (
        this.thoughtText !== null &&
        (prev?.kind !== "thought" || prev.text !== replacement.text)
      ) {
        this.thoughtText.add(replacement.text, index);
      }
    }
  }

  removeAt(index: number): void {
    const buf = this.ensureMutable();
    if (buf[index] !== undefined) {
      buf[index] = undefined;
      this.removedCount += 1;
    }
  }

  slots(): readonly (StreamItem | undefined)[] {
    return this.buffer ?? this.original;
  }

  materialize(): StreamItem[] {
    if (this.buffer === null) {
      return this.original;
    }
    if (this.removedCount === 0) {
      return this.buffer as StreamItem[];
    }
    const result: StreamItem[] = [];
    for (let i = 0; i < this.buffer.length; i += 1) {
      const item = this.buffer[i];
      if (item !== undefined) {
        result.push(item);
      }
    }
    return result;
  }
}

function classifyAssistantOverlap(
  unit: TimelineUnit,
  projectedMessageId: string | undefined,
  currentEndSeq: number,
): { overlaps: boolean; bridgesSteer: boolean } {
  let crossesCursor = false;
  let hasRangeEndingAtOrBeforeCursor = false;
  const ranges = unit.sourceSeqRanges;
  for (let r = 0; r < ranges.length; r += 1) {
    const range = ranges[r]!;
    if (range.startSeq <= currentEndSeq && range.endSeq > currentEndSeq) {
      crossesCursor = true;
    }
    if (range.endSeq <= currentEndSeq) {
      hasRangeEndingAtOrBeforeCursor = true;
    }
  }
  const bridgesSteer =
    ranges.length > 1 &&
    projectedMessageId !== undefined &&
    unit.seqEnd > currentEndSeq &&
    hasRangeEndingAtOrBeforeCursor;
  return { overlaps: crossesCursor || bridgesSteer, bridgesSteer };
}

function reconcileOverlappingAssistantUnit(params: {
  unit: TimelineUnit;
  projectedText: string;
  projectedMessageId: string | undefined;
  epoch: string;
  currentEndSeq: number;
  getHead: () => OverlapLaneState;
  getTail: () => OverlapLaneState;
}): boolean {
  const { unit, projectedText, projectedMessageId, epoch, currentEndSeq, getHead, getTail } =
    params;
  const { overlaps, bridgesSteer } = classifyAssistantOverlap(
    unit,
    projectedMessageId,
    currentEndSeq,
  );
  if (!overlaps) return false;

  const ranges = unit.sourceSeqRanges;
  const head = getHead();
  const tail = getTail();
  const headMatch = head.findLastAssistantMatch(
    projectedText,
    projectedMessageId,
    bridgesSteer,
    epoch,
    ranges,
  );
  const tailMatch = tail.findLastAssistantMatch(
    projectedText,
    projectedMessageId,
    bridgesSteer,
    epoch,
    ranges,
  );
  // Keep a cached reply before the steer even if a live suffix also exists.
  const match = bridgesSteer ? (tailMatch ?? headMatch) : (headMatch ?? tailMatch);
  if (!match) return false;

  const messageId = projectedMessageId ?? match.current.messageId;
  const replacement: AssistantMessageItem = {
    ...match.current,
    ...(messageId !== undefined ? { messageId } : {}),
    text: projectedText,
    timestamp: unit.timestamp,
    timelineCursor: { epoch, seq: unit.seqEnd, anchorSeq: unit.seq },
  };

  if (bridgesSteer && tailMatch) {
    tail.replaceAt(tailMatch.index, replacement);
    if (headMatch) {
      head.removeAt(headMatch.index);
    }
    return true;
  }
  if (headMatch) {
    // Live chunks can arrive before catch-up while their cached prefix is still painted.
    // The projected reply owns both copies; keeping the prefix would duplicate it and
    // cause completion to discard the updated head as an already-committed item.
    if (tailMatch && coversAssistantItem(tailMatch.current, epoch, ranges)) {
      tail.removeAt(tailMatch.index);
    }
    head.replaceAt(headMatch.index, replacement);
    return true;
  }
  tail.replaceAt(match.index, replacement);
  return true;
}

function reconcileOverlappingReasoningUnit(params: {
  unit: TimelineUnit;
  epoch: string;
  projectedText: string;
  currentEndSeq: number;
  getHead: () => OverlapLaneState;
  getTail: () => OverlapLaneState;
}): boolean {
  const { unit, epoch, projectedText, currentEndSeq, getHead, getTail } = params;
  const ranges = unit.sourceSeqRanges;
  let crossesCursor = false;
  for (let r = 0; r < ranges.length; r += 1) {
    const range = ranges[r]!;
    if (range.startSeq <= currentEndSeq && range.endSeq >= currentEndSeq) {
      crossesCursor = true;
      break;
    }
  }
  if (!crossesCursor) return false;

  const covered = (item: StreamItem | undefined) => {
    if (!item || item.kind !== "thought") return false;
    const cursor = item.timelineCursor;
    return (
      cursor?.epoch === epoch &&
      ranges.some((range) => range.startSeq <= cursor.seq && cursor.seq <= range.endSeq)
    );
  };
  const legacy = (item: StreamItem | undefined) =>
    item !== undefined &&
    item.kind === "thought" &&
    !item.timelineCursor &&
    projectedText.startsWith(item.text);

  const tail = getTail();
  const head = getHead();
  const tailItems = tail.slots();
  const headItems = head.slots();
  const first = tailItems.find(covered) ?? headItems.find(covered);
  const target = first ?? headItems.findLast(legacy) ?? tailItems.findLast(legacy);
  if (!target || target.kind !== "thought") return false;

  const applyLane = (
    lane: OverlapLaneState,
    items: readonly (StreamItem | undefined)[],
    isTail: boolean,
  ) => {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (item === target) {
        lane.replaceAt(index, {
          ...target,
          text: projectedText,
          timelineCursor: { epoch, seq: unit.seqEnd, anchorSeq: unit.seq },
          timestamp: unit.timestamp,
          status: isTail ? "ready" : target.status,
        });
      } else if (covered(item)) {
        lane.removeAt(index);
      }
    }
  };
  applyLane(tail, tailItems, true);
  applyLane(head, headItems, false);
  return true;
}

export function reconcileOverlappingProjectedStreamItems(params: {
  tail: StreamItem[];
  head: StreamItem[];
  units: TimelineUnit[];
  epoch: string;
  currentEndSeq: number | undefined;
}): { tail: StreamItem[]; head: StreamItem[]; reconciledUnits: Set<TimelineUnit> } {
  const reconciledUnits = new Set<TimelineUnit>();
  const { currentEndSeq, epoch, units } = params;
  if (
    currentEndSeq === undefined ||
    units.length === 0 ||
    (params.tail.length === 0 && params.head.length === 0)
  ) {
    return { tail: params.tail, head: params.head, reconciledUnits };
  }

  const lanes: { tail: OverlapLaneState | null; head: OverlapLaneState | null } = {
    tail: null,
    head: null,
  };
  const getTail = () => (lanes.tail ??= new OverlapLaneState(params.tail));
  const getHead = () => (lanes.head ??= new OverlapLaneState(params.head));

  for (let i = 0; i < units.length; i += 1) {
    const unit = units[i]!;
    if (unit.event.type !== "timeline") continue;
    const item = unit.event.item;
    if (item.type === "assistant_message") {
      if (
        reconcileOverlappingAssistantUnit({
          unit,
          projectedText: item.text,
          projectedMessageId: item.messageId,
          epoch,
          currentEndSeq,
          getHead,
          getTail,
        })
      ) {
        reconciledUnits.add(unit);
      }
    } else if (item.type === "reasoning") {
      if (
        reconcileOverlappingReasoningUnit({
          unit,
          epoch,
          projectedText: normalizeChunk(item.text).chunk,
          currentEndSeq,
          getHead,
          getTail,
        })
      ) {
        reconciledUnits.add(unit);
      }
    }
  }

  return {
    tail: lanes.tail ? lanes.tail.materialize() : params.tail,
    head: lanes.head ? lanes.head.materialize() : params.head,
    reconciledUnits,
  };
}

function applyCanonicalForwardUnit(params: {
  tail: StreamItem[];
  head: StreamItem[];
  unit: TimelineUnit;
  epoch: string;
}): { tail: StreamItem[]; head: StreamItem[]; acknowledgedClientMessageIds: string[] } {
  const { event, timestamp, seq, seqEnd } = params.unit;
  const timelineCursor: TimelinePosition = { epoch: params.epoch, seq: seqEnd, anchorSeq: seq };
  if (event.type === "timeline" && event.item.type === "user_message") {
    const applied = applyStreamEvent({
      tail: params.tail,
      head: params.head,
      event,
      timestamp,
      source: "canonical",
      timelineCursor,
    });
    return {
      tail: applied.tail,
      head: applied.head,
      acknowledgedClientMessageIds: applied.acknowledgedClientMessageIds ?? [],
    };
  }
  if (params.head.length === 0) {
    return {
      tail: reduceStreamUpdate(params.tail, event, timestamp, {
        source: "canonical",
        timelineCursor,
      }),
      head: params.head,
      acknowledgedClientMessageIds: [],
    };
  }
  const replacedHead = replaceLiveAssistantWithProjectedText({
    head: params.head,
    event,
    timestamp,
    timelineCursor,
  });
  if (replacedHead) {
    return { tail: params.tail, head: replacedHead, acknowledgedClientMessageIds: [] };
  }

  const activeAssistant = params.head.findLast(
    (item): item is Extract<StreamItem, { kind: "assistant_message" }> =>
      item.kind === "assistant_message",
  );
  if (
    event.type === "timeline" &&
    event.item.type === "assistant_message" &&
    event.item.messageId !== undefined &&
    event.item.messageId !== activeAssistant?.messageId
  ) {
    return {
      tail: flushHeadToTail(params.tail, params.head),
      head: reduceStreamUpdate([], event, timestamp, {
        source: "canonical",
        timelineCursor,
      }),
      acknowledgedClientMessageIds: [],
    };
  }

  const applied = applyStreamEvent({
    tail: params.tail,
    head: params.head,
    event,
    timestamp,
    source: "canonical",
    timelineCursor,
  });
  return {
    tail: applied.tail,
    head: applied.head,
    acknowledgedClientMessageIds: applied.acknowledgedClientMessageIds ?? [],
  };
}

function applyAcceptedForwardTimelineUnits(params: {
  units: TimelineUnit[];
  epoch: string;
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentEndSeq: number | undefined;
}): { tail: StreamItem[]; head: StreamItem[]; acknowledgedClientMessageIds: string[] } {
  const reconciled = reconcileOverlappingProjectedStreamItems({
    tail: params.currentTail,
    head: params.currentHead,
    units: params.units,
    epoch: params.epoch,
    currentEndSeq: params.currentEndSeq,
  });
  let tail = reconciled.tail;
  let head = reconciled.head;

  for (const unit of params.units) {
    if (reconciled.reconciledUnits.has(unit)) continue;
    const applied = applyCanonicalForwardUnit({
      tail,
      head,
      unit,
      epoch: params.epoch,
    });
    tail = applied.tail;
    head = applied.head;
  }

  return {
    tail: finalizeActiveThoughts(tail),
    head,
    acknowledgedClientMessageIds: deriveCanonicalAcknowledgements({
      units: params.units,
      epoch: params.epoch,
      currentTail: params.currentTail,
      currentHead: params.currentHead,
    }),
  };
}

function deriveCanonicalAcknowledgements(params: {
  units: TimelineUnit[];
  epoch: string;
  currentTail: StreamItem[];
  currentHead: StreamItem[];
}): string[] {
  let tail = params.currentTail;
  let head = params.currentHead;
  const acknowledged = new Set<string>();
  for (const unit of params.units) {
    if (unit.event.type !== "timeline" || unit.event.item.type !== "user_message") continue;
    const applied = applyCanonicalForwardUnit({ tail, head, unit, epoch: params.epoch });
    tail = applied.tail;
    head = applied.head;
    for (const clientMessageId of applied.acknowledgedClientMessageIds) {
      acknowledged.add(clientMessageId);
    }
  }
  return [...acknowledged];
}

function selectEntriesOwnedByTimelinePage(
  payload: ProcessTimelineResponseInput["payload"],
): TimelineResponseEntry[] {
  // COMPAT(projectedBeforePageOwnership): added in v0.2.6, remove after 2027-02-02
  // once the supported daemon floor paginates projected before pages.
  if (
    payload.direction !== "before" ||
    payload.projection !== "projected" ||
    !payload.startCursor ||
    !payload.endCursor
  ) {
    return payload.entries;
  }

  const pageStartSeq = payload.startCursor.seq;
  const pageEndSeq = payload.endCursor.seq;
  return payload.entries.filter(
    (entry) => entry.seqStart >= pageStartSeq && entry.seqStart <= pageEndSeq,
  );
}

function resolveOlderTimelineAvailability(input: {
  payload: ProcessTimelineResponseInput["payload"];
  cursor: TimelineCursor | null | undefined;
  currentCursor: TimelineCursor | undefined;
}): TimelinePathResult["older"] {
  const { payload, cursor, currentCursor } = input;
  if (
    payload.direction !== "before" ||
    !cursor ||
    !currentCursor ||
    cursor.startSeq === currentCursor.startSeq
  ) {
    return "unchanged";
  }
  const connectedRetainedRange = currentCursor.retainedRanges?.find(
    (range) => range.startSeq === cursor.startSeq,
  );
  return (connectedRetainedRange?.hasOlder ?? payload.hasOlder) ? "available" : "none";
}

function applyAcceptedTimelinePage(input: {
  acceptedUnits: TimelineUnit[];
  payload: ProcessTimelineResponseInput["payload"];
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentCursor: TimelineCursor | undefined;
}): {
  tail: StreamItem[];
  head: StreamItem[];
  acknowledgedClientMessageIds: string[];
} {
  const { acceptedUnits, payload, currentTail, currentHead, currentCursor } = input;
  if (acceptedUnits.length === 0) {
    return { tail: currentTail, head: currentHead, acknowledgedClientMessageIds: [] };
  }
  if (payload.direction !== "before") {
    return applyAcceptedForwardTimelineUnits({
      units: acceptedUnits,
      epoch: payload.epoch,
      currentTail,
      currentHead,
      currentEndSeq: currentCursor?.endSeq,
    });
  }
  const olderTail = hydrateStreamState(
    acceptedUnits.map(({ event, timestamp, seq, seqEnd }) => ({
      event,
      timestamp,
      timelineCursor: { epoch: payload.epoch, seq: seqEnd, anchorSeq: seq },
    })),
    {
      source: "canonical",
      reservedItemIds: collectStreamItemIds(currentTail),
    },
  );
  return {
    tail: mergeOlderTimelinePage({
      page: olderTail,
      currentTail,
      epoch: payload.epoch,
      startSeq: payload.startCursor?.seq ?? acceptedUnits[0]?.seq ?? 0,
      endSeq: payload.endCursor?.seq ?? acceptedUnits.at(-1)?.seqEnd ?? 0,
    }),
    head: currentHead,
    acknowledgedClientMessageIds: [],
  };
}

function applyTimelineIncrementalPath(args: {
  timelineUnits: TimelineUnit[];
  payload: ProcessTimelineResponseInput["payload"];
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentCursor: TimelineCursor | undefined;
}): TimelinePathResult {
  const { timelineUnits, payload, currentTail, currentHead, currentCursor } = args;
  let nextCursor: TimelineCursor | null | undefined = currentCursor;
  let cursorChanged = false;
  const sideEffects: TimelineReducerSideEffect[] = [];

  // A forward page of retirements alone still advances the loaded end.
  if (
    timelineUnits.length === 0 &&
    payload.direction !== "before" &&
    (payload.retirements?.length ?? 0) === 0
  ) {
    return {
      tail: currentTail,
      head: currentHead,
      cursor: nextCursor,
      cursorChanged,
      older: "unchanged",
      sideEffects,
      acknowledgedClientMessageIds: [],
    };
  }

  const { acceptedUnits, cursor, gapCursor } =
    payload.direction === "before"
      ? acceptOlderTimelineUnits({
          timelineUnits,
          payload,
          currentCursor,
        })
      : acceptIncrementalTimelineUnits({
          timelineUnits,
          payload,
          currentCursor,
        });

  const applied = applyAcceptedTimelinePage({
    acceptedUnits,
    payload,
    currentTail,
    currentHead,
    currentCursor,
  });

  if (cursor && (!currentCursor || !timelineCursorEquals(currentCursor, cursor))) {
    nextCursor = cursor;
    cursorChanged = true;
  }

  if (gapCursor) {
    sideEffects.push({ type: "catch_up", cursor: gapCursor });
  }

  return {
    tail: applied.tail,
    head: applied.head,
    cursor: nextCursor,
    cursorChanged,
    older: resolveOlderTimelineAvailability({ payload, cursor, currentCursor }),
    sideEffects,
    acknowledgedClientMessageIds: applied.acknowledgedClientMessageIds,
  };
}

function mergeResponseActiveSegmentCursor(
  cursor: TimelineCursor | null | undefined,
  cursorChanged: boolean,
  currentCursor: TimelineCursor | undefined,
  incomingActiveSegmentStartSeq: number | undefined,
): { cursor: TimelineCursor | null | undefined; cursorChanged: boolean } {
  if (!cursor) {
    return { cursor, cursorChanged };
  }
  const prevSegment =
    currentCursor?.epoch === cursor.epoch ? (currentCursor.activeSegmentStartSeq ?? 0) : 0;
  const incomingSegment = incomingActiveSegmentStartSeq ?? cursor.activeSegmentStartSeq ?? 0;
  const mergedSegment = Math.max(prevSegment, incomingSegment);
  if (mergedSegment > 0 && cursor.activeSegmentStartSeq !== mergedSegment) {
    return { cursor: { ...cursor, activeSegmentStartSeq: mergedSegment }, cursorChanged: true };
  }
  return { cursor, cursorChanged };
}

function advanceLiveActiveSegmentCursor(input: {
  shouldApply: boolean;
  event: AgentStreamEventPayload;
  seq: number | undefined;
  epoch: string | undefined;
  nextCursor: TimelineCursor | null;
  cursorChanged: boolean;
  currentCursor: TimelineCursor | undefined;
}): { cursor: TimelineCursor | null; cursorChanged: boolean } {
  const { shouldApply, event, seq, epoch, nextCursor, cursorChanged, currentCursor } = input;
  if (
    !shouldApply ||
    event.type !== "timeline" ||
    event.item.type !== "provider_switch" ||
    typeof seq !== "number" ||
    typeof epoch !== "string"
  ) {
    return { cursor: nextCursor, cursorChanged };
  }
  const baseCursor =
    nextCursor ??
    (currentCursor?.epoch === epoch ? currentCursor : { epoch, startSeq: seq, endSeq: seq });
  const nextActiveSegment = Math.max(baseCursor.activeSegmentStartSeq ?? 0, seq);
  if (baseCursor.activeSegmentStartSeq !== nextActiveSegment || nextCursor === null) {
    return {
      cursor: { ...baseCursor, activeSegmentStartSeq: nextActiveSegment },
      cursorChanged: true,
    };
  }
  return { cursor: nextCursor, cursorChanged };
}

// A replacement hydrates even a live thought as ready. At an already known
// position only an exact live copy can resume, never a row settled by approval.
function isNewOrStreamingThought(
  input: ProcessTimelineResponseInput,
  cursor: TimelinePosition,
): boolean {
  const previous = input.currentCursor;
  if (previous?.epoch !== cursor.epoch || previous.endSeq < cursor.seq) return true;
  if (previous.endSeq > cursor.seq) return false;
  const current = input.currentHead.at(-1) ?? input.currentTail.at(-1);
  if (current?.kind !== "thought" || current.status !== "loading") return false;
  if ((current.turnId ?? null) !== input.openTurnId) return false;
  const position = current.timelineCursor;
  return position?.epoch === cursor.epoch && position.seq === cursor.seq;
}

// A reset, prompt jump or forward page can all end in an open snapshot.
// The latest visible row can precede a hidden event, so check the daemon position.
function resumeOpenThought(
  result: TimelinePathResult,
  input: ProcessTimelineResponseInput,
): TimelinePathResult {
  if (result.head.length || input.openTurnId === undefined) return result;
  const last = result.tail.at(-1);
  if (last?.kind !== "thought" || (last.turnId ?? null) !== input.openTurnId) return result;
  const cursor = last.timelineCursor;
  const { payload } = input;
  if (cursor?.epoch !== payload.epoch || cursor.seq !== payload.window.maxSeq) return result;
  if (!isNewOrStreamingThought(input, cursor)) return result;
  if (result.cursor?.endSeq !== cursor.seq) return result;
  if (!payload.entries.some((entry) => entry.seqEnd === cursor.seq)) return result;
  return { ...result, tail: result.tail.slice(0, -1), head: [{ ...last, status: "loading" }] };
}

export function processTimelineResponse(
  input: ProcessTimelineResponseInput,
): ProcessTimelineResponseOutput {
  const {
    payload,
    currentCursor,
    isInitializing,
    hasActiveInitDeferred,
    initRequestDirection,
    sendingClientMessageIds,
  } = input;

  // ------------------------------------------------------------------
  // Error path: reject init and leave stream state unchanged
  // ------------------------------------------------------------------
  if (payload.error) {
    return {
      commit: "apply",
      tail: input.currentTail,
      head: input.currentHead,
      cursor: currentCursor,
      cursorChanged: false,
      older: "unchanged",
      initResolution: hasActiveInitDeferred ? "reject" : null,
      clearInitializing: isInitializing,
      error: payload.error,
      sideEffects: [],
      acknowledgedClientMessageIds: [],
    };
  }

  // Entries are already free of retired rows; the retirements apply to what this client holds.
  const { tail: currentTail, head: currentHead } = retireForPage({
    payload,
    tail: input.currentTail,
    head: input.currentHead,
  });

  // ------------------------------------------------------------------
  // Convert entries to timeline units
  // ------------------------------------------------------------------
  const pageEntries = selectEntriesOwnedByTimelinePage(payload);
  const timelineUnits = pageEntries.map((entry) => ({
    seq: entry.seqStart,
    seqEnd: entry.seqEnd,
    sourceSeqRanges:
      entry.sourceSeqRanges && entry.sourceSeqRanges.length > 0
        ? entry.sourceSeqRanges
        : [{ startSeq: entry.seqStart, endSeq: entry.seqEnd }],
    event: {
      type: "timeline",
      provider: entry.provider,
      item: entry.item,
      ...(entry.turnId ? { turnId: entry.turnId } : {}),
    } as AgentStreamEventPayload,
    timestamp: new Date(entry.timestamp),
  }));

  const toHydratedEvents = (
    units: TimelineUnit[],
  ): Array<{
    event: AgentStreamEventPayload;
    timestamp: Date;
    timelineCursor: TimelinePosition;
  }> =>
    units.map(({ event, timestamp, seq, seqEnd }) => ({
      event,
      timestamp,
      timelineCursor: { epoch: payload.epoch, seq: seqEnd, anchorSeq: seq },
    }));

  // ------------------------------------------------------------------
  // Derive bootstrap policy (replace vs incremental)
  // ------------------------------------------------------------------
  const bootstrapPolicy = deriveBootstrapTailTimelinePolicy({
    direction: payload.direction,
    reset: payload.reset,
    epoch: payload.epoch,
    endCursor: payload.endCursor,
    isInitializing,
    hasActiveInitDeferred,
  });
  const replace = bootstrapPolicy.replace;
  const sideEffects: TimelineReducerSideEffect[] = [];
  const resumeTailPolicy = deriveResumeTailPolicy({
    direction: payload.direction,
    reset: payload.reset,
    epoch: payload.epoch,
    windowMaxSeq: payload.window.maxSeq,
    pageStartSeq: payload.startCursor?.seq ?? null,
    currentCursor,
    bootstrapReplace: replace,
  });
  const discard = resumeTailPolicy.kind === "discard";
  let timelineResult: TimelinePathResult;
  if (discard) {
    timelineResult = {
      tail: currentTail,
      head: currentHead,
      cursor: currentCursor,
      cursorChanged: false,
      older: "unchanged",
      sideEffects: [],
      acknowledgedClientMessageIds: deriveCanonicalAcknowledgements({
        units: timelineUnits,
        epoch: payload.epoch,
        currentTail,
        currentHead,
      }).filter((clientMessageId) => sendingClientMessageIds.includes(clientMessageId)),
    };
  } else if (payload.mergeWindow === true) {
    timelineResult = mergeTimelineWindow({
      timelineUnits,
      payload,
      currentTail,
      currentHead,
      currentCursor,
      toHydratedEvents,
    });
  } else if (replace || resumeTailPolicy.kind === "replace") {
    const isResumeReplacement = resumeTailPolicy.kind === "replace";
    timelineResult = applyTimelineReplacePath({
      timelineUnits,
      payload,
      bootstrapPolicy: isResumeReplacement
        ? { replace: true, catchUpCursor: null }
        : bootstrapPolicy,
      currentTail,
      currentHead,
      sendingClientMessageIds,
      preserveContinuity: shouldPreserveReplacementContinuity({
        isResumeReplacement,
        resumePolicy: resumeTailPolicy,
        currentEpoch: currentCursor?.epoch,
        responseEpoch: payload.epoch,
        reset: payload.reset,
      }),
      toHydratedEvents,
    });
  } else {
    const incrementalUnits =
      resumeTailPolicy.kind === "append" && currentCursor
        ? timelineUnits.filter((unit) => unit.seqEnd > currentCursor.endSeq)
        : timelineUnits;
    timelineResult = applyTimelineIncrementalPath({
      timelineUnits: incrementalUnits,
      payload,
      currentTail,
      currentHead,
      currentCursor,
    });
  }

  if (!discard) timelineResult = resumeOpenThought(timelineResult, input);
  const nextTail = stampTimelineTurnMetrics(timelineResult.tail, payload.epoch, pageEntries);
  const nextHead = stampTimelineTurnMetrics(timelineResult.head, payload.epoch, pageEntries);
  const { cursor: nextCursor, cursorChanged } = mergeResponseActiveSegmentCursor(
    timelineResult.cursor,
    timelineResult.cursorChanged,
    currentCursor,
    payload.activeSegmentStartSeq,
  );
  sideEffects.push(...timelineResult.sideEffects);

  // ------------------------------------------------------------------
  // Flush pending agent updates side effect
  // ------------------------------------------------------------------
  sideEffects.push({ type: "flush_pending_updates" });

  // ------------------------------------------------------------------
  // Init resolution
  // ------------------------------------------------------------------
  const shouldResolveDeferredInit = shouldResolveTimelineInit({
    hasActiveInitDeferred,
    hasNewer: payload.hasNewer,
    isInitializing,
    initRequestDirection,
    responseDirection: payload.direction,
    reset: payload.reset,
  });
  const timelineResponseComplete = payload.direction !== "after" || !payload.hasNewer;
  const clearInitializing =
    (shouldResolveDeferredInit || (isInitializing && !hasActiveInitDeferred)) &&
    timelineResponseComplete;

  const initResolution: "resolve" | "reject" | null = shouldResolveDeferredInit ? "resolve" : null;
  const commit = discard ? "discard" : "apply";

  return {
    commit,
    tail: nextTail,
    head: nextHead,
    cursor: nextCursor,
    cursorChanged,
    older: timelineResult.older,
    initResolution,
    clearInitializing,
    error: null,
    sideEffects,
    acknowledgedClientMessageIds: timelineResult.acknowledgedClientMessageIds,
  };
}

// ---------------------------------------------------------------------------
// processAgentStreamEvent
// ---------------------------------------------------------------------------

export interface ProcessAgentStreamEventInput {
  event: AgentStreamEventPayload | TimelineRewindEvent;
  seq: number | undefined;
  epoch: string | undefined;
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentCursor: TimelineCursor | undefined;
  hasAuthoritativeBaseline?: boolean;
  timestamp: Date;
}

export interface ProcessAgentStreamEventOutput {
  tail: StreamItem[];
  head: StreamItem[];
  changedTail: boolean;
  changedHead: boolean;
  cursor: TimelineCursor | null;
  cursorChanged: boolean;
  acknowledgedClientMessageIds: string[];
  taskSnapshot?: TodoEntry[];
  sideEffects: AgentStreamReducerSideEffect[];
}

export interface AgentStreamReducerEvent {
  event: AgentStreamEventPayload | TimelineRewindEvent;
  seq: number | undefined;
  epoch: string | undefined;
  timestamp: Date;
}

interface TimelineSequencingGateResult {
  shouldApplyStreamEvent: boolean;
  nextTimelineCursor: TimelineCursor | null;
  cursorChanged: boolean;
  resetLiveTimeline: boolean;
  sideEffects: AgentStreamReducerSideEffect[];
}

export interface ProcessAgentStreamEventsInput {
  events: AgentStreamReducerEvent[];
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentCursor: TimelineCursor | undefined;
  hasAuthoritativeBaseline?: boolean;
  isDetached?: boolean;
}

export type AgentStreamReducerSnapshot = Omit<ProcessAgentStreamEventsInput, "events">;

export interface AgentStreamReducerQueue {
  enqueue: (agentId: string, event: AgentStreamReducerEvent) => void;
  flush: () => void;
  flushAgent: (agentId: string) => void;
  dispose: (options?: { flush?: boolean }) => void;
}

export interface CreateAgentStreamReducerQueueInput {
  getSnapshot: (agentId: string) => AgentStreamReducerSnapshot;
  commit: (
    agentId: string,
    result: ProcessAgentStreamEventOutput,
    events: AgentStreamReducerEvent[],
  ) => void;
  handleSideEffects: (agentId: string, sideEffects: AgentStreamReducerSideEffect[]) => void;
  scheduleFlush: (callback: () => void) => number;
  cancelFlush: (id: number) => void;
}

function processTimelineSequencingGate(input: {
  event: AgentStreamEventPayload;
  seq: number | undefined;
  epoch: string | undefined;
  currentCursor: TimelineCursor | undefined;
  hasAuthoritativeBaseline: boolean;
}): TimelineSequencingGateResult {
  const { event, seq, epoch, currentCursor, hasAuthoritativeBaseline } = input;
  const base: TimelineSequencingGateResult = {
    shouldApplyStreamEvent: true,
    nextTimelineCursor: null,
    cursorChanged: false,
    resetLiveTimeline: false,
    sideEffects: [],
  };
  if (event.type !== "timeline" || typeof seq !== "number" || typeof epoch !== "string") {
    return base;
  }
  if (!hasAuthoritativeBaseline) {
    return base;
  }

  const decision = classifySessionTimelineSeq({
    cursor: currentCursor ? { epoch: currentCursor.epoch, endSeq: currentCursor.endSeq } : null,
    epoch,
    seq,
  });

  if (decision === "init") {
    return {
      ...base,
      nextTimelineCursor: { epoch, startSeq: seq, endSeq: seq },
      cursorChanged: true,
    };
  }
  if (decision === "accept") {
    return {
      ...base,
      nextTimelineCursor: {
        ...(currentCursor ?? { epoch, startSeq: seq, endSeq: seq }),
        epoch,
        endSeq: seq,
      },
      cursorChanged: true,
    };
  }
  if (decision === "drop_epoch" && seq === 1) {
    return {
      ...base,
      nextTimelineCursor: { epoch, startSeq: seq, endSeq: seq },
      cursorChanged: true,
      resetLiveTimeline: true,
    };
  }
  // A gap and an epoch change both mean the local cursor cannot certify the next row.
  // The epoch case is a rewind or replacement this client did not observe as an
  // invalidation; the daemon answers an `after` request carrying the stale epoch with a
  // reset tail, which installs current history. Dropping those rows would leave the chat
  // on pre-rewind history while the new epoch streams.
  if (decision === "gap" || decision === "drop_epoch") {
    return {
      ...base,
      shouldApplyStreamEvent: false,
      sideEffects: [
        {
          type: "catch_up",
          cursor: currentCursor
            ? { epoch: currentCursor.epoch, endSeq: currentCursor.endSeq }
            : { epoch, endSeq: 0 },
        },
      ],
    };
  }
  return {
    ...base,
    shouldApplyStreamEvent: false,
  };
}

/**
 * Applies a live rewind in sequence with the stream. One that does not follow the loaded end is
 * stale (already applied, or older than a page this client took) or leaves a gap to catch up.
 */
function processTimelineRewind(
  input: ProcessAgentStreamEventInput & { event: TimelineRewindEvent },
): ProcessAgentStreamEventOutput {
  const { event, seq, epoch, currentTail, currentHead, currentCursor } = input;
  const unchanged: ProcessAgentStreamEventOutput = {
    tail: currentTail,
    head: currentHead,
    changedTail: false,
    changedHead: false,
    cursor: null,
    cursorChanged: false,
    acknowledgedClientMessageIds: [],
    sideEffects: [],
  };
  if (seq === undefined || epoch === undefined) return unchanged;
  const decision =
    input.hasAuthoritativeBaseline === false
      ? "overlay"
      : classifySessionTimelineSeq({
          cursor: currentCursor
            ? { epoch: currentCursor.epoch, endSeq: currentCursor.endSeq }
            : null,
          epoch,
          seq,
        });
  if (decision === "gap" && currentCursor) {
    return {
      ...unchanged,
      sideEffects: [
        { type: "catch_up", cursor: { epoch: currentCursor.epoch, endSeq: currentCursor.endSeq } },
      ],
    };
  }
  if (decision !== "accept" && decision !== "init" && decision !== "overlay") return unchanged;
  const retired = retireRewoundStreamItems({
    tail: currentTail,
    head: currentHead,
    epoch,
    retirement: { seq, retireFromSeq: event.retireFromSeq },
  });
  let cursor: TimelineCursor | null = null;
  if (decision === "accept" && currentCursor) cursor = { ...currentCursor, endSeq: seq };
  if (decision === "init") cursor = { epoch, startSeq: seq, endSeq: seq };
  return {
    ...unchanged,
    tail: retired.tail,
    head: retired.head,
    changedTail: retired.tail !== currentTail,
    changedHead: retired.head !== currentHead,
    cursor,
    cursorChanged: cursor !== null,
  };
}

export function processAgentStreamEvent(
  input: ProcessAgentStreamEventInput,
): ProcessAgentStreamEventOutput {
  const event = input.event;
  if (event.type === "rewind") return processTimelineRewind({ ...input, event });
  const {
    seq,
    epoch,
    currentTail,
    currentHead,
    currentCursor,
    timestamp,
    hasAuthoritativeBaseline = true,
  } = input;

  const sequencing = processTimelineSequencingGate({
    event,
    seq,
    epoch,
    currentCursor,
    hasAuthoritativeBaseline,
  });
  const timelineCursor =
    event.type === "timeline" && seq !== undefined && epoch !== undefined
      ? { epoch, seq, anchorSeq: seq }
      : undefined;
  // ------------------------------------------------------------------
  // Apply stream event to tail/head
  // ------------------------------------------------------------------
  let streamResult: ReturnType<typeof applyStreamEvent>;
  if (!sequencing.shouldApplyStreamEvent) {
    streamResult = {
      tail: currentTail,
      head: currentHead,
      changedTail: false,
      changedHead: false,
    };
  } else if (!hasAuthoritativeBaseline) {
    if (event.type === "timeline" && event.item.type === "user_message") {
      streamResult = applyStreamEvent({
        tail: currentTail,
        head: currentHead,
        event,
        timestamp,
        source: "live",
        timelineCursor,
        unmatchedUserMessageInsert: "head",
      });
    } else {
      // Before history arrives, the overlay is one ordered stream. Reducing it
      // directly keeps consecutive reasoning chunks in the same row.
      const overlay = reduceStreamUpdate(currentHead, event, timestamp, {
        source: "live",
        timelineCursor,
      });
      streamResult = {
        tail: currentTail,
        head: overlay,
        changedTail: false,
        changedHead: overlay !== currentHead,
      };
    }
  } else {
    streamResult = applyStreamEvent({
      tail: sequencing.resetLiveTimeline ? [] : currentTail,
      head: sequencing.resetLiveTimeline ? [] : currentHead,
      event,
      timestamp,
      source: "live",
      timelineCursor,
    });
  }
  const { tail, head, changedTail, changedHead } = streamResult;
  const { cursor: nextTimelineCursor, cursorChanged } = advanceLiveActiveSegmentCursor({
    shouldApply: sequencing.shouldApplyStreamEvent,
    event,
    seq,
    epoch,
    nextCursor: sequencing.nextTimelineCursor,
    cursorChanged: sequencing.cursorChanged,
    currentCursor,
  });

  return {
    tail,
    head,
    changedTail,
    changedHead,
    cursor: nextTimelineCursor,
    cursorChanged,
    acknowledgedClientMessageIds: streamResult.acknowledgedClientMessageIds ?? [],
    ...(sequencing.shouldApplyStreamEvent && event.type === "timeline" && event.item.type === "todo"
      ? { taskSnapshot: event.item.items }
      : {}),
    sideEffects: sequencing.sideEffects,
  };
}

export function processAgentStreamEvents(
  input: ProcessAgentStreamEventsInput,
): ProcessAgentStreamEventOutput {
  if (input.isDetached) {
    return {
      tail: input.currentTail,
      head: input.currentHead,
      changedTail: false,
      changedHead: false,
      cursor: input.currentCursor ?? null,
      cursorChanged: false,
      acknowledgedClientMessageIds: [],
      sideEffects: [],
    };
  }
  let tail = input.currentTail;
  let head = input.currentHead;
  let cursor = input.currentCursor;
  let changedTail = false;
  let changedHead = false;
  let cursorChanged = false;
  let taskSnapshot: TodoEntry[] | undefined;
  const acknowledgedClientMessageIds = new Set<string>();
  const sideEffects: AgentStreamReducerSideEffect[] = [];

  for (const reducerEvent of input.events) {
    const result = processAgentStreamEvent({
      event: reducerEvent.event,
      seq: reducerEvent.seq,
      epoch: reducerEvent.epoch,
      currentTail: tail,
      currentHead: head,
      currentCursor: cursor,
      hasAuthoritativeBaseline: input.hasAuthoritativeBaseline,
      timestamp: reducerEvent.timestamp,
    });

    tail = result.tail;
    head = result.head;
    changedTail = changedTail || result.changedTail;
    changedHead = changedHead || result.changedHead;
    sideEffects.push(...result.sideEffects);
    for (const clientMessageId of result.acknowledgedClientMessageIds) {
      acknowledgedClientMessageIds.add(clientMessageId);
    }
    if (result.taskSnapshot !== undefined) {
      taskSnapshot = result.taskSnapshot;
    }

    if (result.cursorChanged) {
      cursor = result.cursor ?? undefined;
      cursorChanged = true;
    }
  }

  return {
    tail,
    head,
    changedTail,
    changedHead,
    cursor: cursor ?? null,
    cursorChanged,
    acknowledgedClientMessageIds: [...acknowledgedClientMessageIds],
    ...(taskSnapshot !== undefined ? { taskSnapshot } : {}),
    sideEffects,
  };
}

export function createAgentStreamReducerQueue(
  input: CreateAgentStreamReducerQueueInput,
): AgentStreamReducerQueue {
  const pendingByAgentId = new Map<string, AgentStreamReducerEvent[]>();
  let scheduledFlushId: number | null = null;

  const cancelScheduledFlush = () => {
    if (scheduledFlushId === null) {
      return;
    }
    input.cancelFlush(scheduledFlushId);
    scheduledFlushId = null;
  };

  const flushAgent = (agentId: string) => {
    const events = pendingByAgentId.get(agentId);
    if (!events || events.length === 0) {
      return;
    }
    pendingByAgentId.delete(agentId);
    if (pendingByAgentId.size === 0) {
      cancelScheduledFlush();
    }

    const result = processAgentStreamEvents({
      events,
      ...input.getSnapshot(agentId),
    });

    input.commit(agentId, result, events);
    if (result.sideEffects.length > 0) {
      input.handleSideEffects(agentId, result.sideEffects);
    }
  };

  const flush = () => {
    const agentIds = Array.from(pendingByAgentId.keys());
    for (const agentId of agentIds) {
      flushAgent(agentId);
    }
  };

  const scheduleFlush = () => {
    if (scheduledFlushId !== null) {
      return;
    }
    scheduledFlushId = input.scheduleFlush(() => {
      scheduledFlushId = null;
      flush();
    });
  };

  return {
    enqueue(agentId, event) {
      const pending = pendingByAgentId.get(agentId);
      if (pending) {
        pending.push(event);
      } else {
        pendingByAgentId.set(agentId, [event]);
      }
      scheduleFlush();
    },
    flush,
    flushAgent,
    dispose(options) {
      cancelScheduledFlush();
      if (options?.flush) {
        flush();
      } else {
        pendingByAgentId.clear();
      }
    },
  };
}

interface StreamStatePatch {
  tail?: StreamItem[];
  head?: StreamItem[];
  acknowledgedClientMessageIds?: readonly string[];
  deliveredQueueMessageIds?: readonly string[];
  taskSnapshot?: TodoEntry[];
}

const DELIVERED_TOOL_CALL_PREFIXES = ["paseo-agent-message:", "paseo-change-request:"] as const;

function extractDeliveredQueueMessageIds(events: readonly AgentStreamReducerEvent[]): string[] {
  const ids: string[] = [];
  for (const { event } of events) {
    if (event.type !== "timeline") continue;
    if (event.item.type === "user_message" && event.turnId) {
      if (event.item.clientMessageId) ids.push(event.item.clientMessageId);
      if (event.item.messageId && event.item.messageId !== event.item.clientMessageId) {
        ids.push(event.item.messageId);
      }
      continue;
    }
    if (event.item.type === "tool_call") {
      const callId = event.item.callId;
      for (const prefix of DELIVERED_TOOL_CALL_PREFIXES) {
        if (callId.startsWith(prefix)) {
          ids.push(callId.slice(prefix.length));
          break;
        }
      }
    }
  }
  return ids;
}

export function deriveAgentStreamTurnLiveness(
  events: readonly AgentStreamReducerEvent[],
): TurnLivenessTransition[] {
  const transitions: TurnLivenessTransition[] = [];
  for (const { event, timestamp } of events) {
    if (event.type === "turn_started") {
      transitions.push({
        type: "stream_open",
        turn: { turnId: event.turnId ?? null, startedAt: timestamp },
      });
    } else if (event.type === "timeline" && event.item.type === "user_message" && event.turnId) {
      // Accepted user prompts broadcast before turn_started; opening liveness on the prompt
      // itself anchors the running turn to its prompt on the very first commit.
      transitions.push({
        type: "stream_open",
        turn: { turnId: event.turnId, startedAt: timestamp },
        fromPrompt: true,
      });
    } else if (event.type === "turn_completed" || event.type === "turn_canceled") {
      transitions.push({
        type: "stream_close",
        turnId: event.turnId ?? null,
        ...(event.nextTurnPending ? { nextTurnPending: true } : {}),
      });
    } else if (event.type === "turn_failed") {
      transitions.push({ type: "stream_close", turnId: event.turnId ?? null });
    }
  }
  return transitions;
}

export interface CreateSessionAgentStreamReducerQueueInput {
  serverId: string;
  setAgentStreamState: (serverId: string, agentId: string, state: StreamStatePatch) => void;
  setAgentTimelineCursor: (
    serverId: string,
    state: (prev: Map<string, TimelineCursor>) => Map<string, TimelineCursor>,
  ) => void;
  recoverTimelineGap: (agentId: string, cursor: { epoch: string; endSeq: number }) => void;
  onCommitted?: (agentId: string) => void;
}

interface ScheduledReducerFlush {
  frameId: number | null;
  timerId: ReturnType<typeof setTimeout>;
}

const scheduledReducerFlushes = new Map<number, ScheduledReducerFlush>();
let nextScheduledReducerFlushId = 1;

function clearScheduledReducerFlush(handle: ScheduledReducerFlush): void {
  if (handle.frameId !== null) {
    cancelAnimationFrame(handle.frameId);
  }
  clearTimeout(handle.timerId);
}

// Commit deltas on a frame boundary so text lands in step with paint instead of on
// an arbitrary timer that drifts on and off the display beat. A frame callback
// never fires in a hidden tab, so a timer races it and wins when nothing is
// painting — the store has to keep advancing either way.
function scheduleAgentStreamReducerFlush(callback: () => void): number {
  const id = nextScheduledReducerFlushId;
  nextScheduledReducerFlushId += 1;

  const run = () => {
    const handle = scheduledReducerFlushes.get(id);
    if (!handle) {
      return;
    }
    scheduledReducerFlushes.delete(id);
    clearScheduledReducerFlush(handle);
    callback();
  };

  const timerId = setTimeout(run, AGENT_STREAM_REDUCER_FLUSH_DELAY_MS);
  const frameId = typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : null;
  scheduledReducerFlushes.set(id, { frameId, timerId });
  return id;
}

function cancelAgentStreamReducerFlush(id: number) {
  const handle = scheduledReducerFlushes.get(id);
  if (!handle) {
    return;
  }
  scheduledReducerFlushes.delete(id);
  clearScheduledReducerFlush(handle);
}

export function createSessionAgentStreamReducerQueue(
  input: CreateSessionAgentStreamReducerQueueInput,
): AgentStreamReducerQueue {
  const { serverId, setAgentStreamState, setAgentTimelineCursor, recoverTimelineGap, onCommitted } =
    input;

  return createAgentStreamReducerQueue({
    getSnapshot: (agentId) => {
      const session = useSessionStore.getState().sessions[serverId];
      const timeline = selectAgentTimelineState(session, agentId);
      return {
        currentTail: timeline.status === "cold" ? [] : timeline.items,
        currentHead: session?.agentStreamHead.get(agentId) ?? [],
        currentCursor: timeline.status === "synced" ? (timeline.range ?? undefined) : undefined,
        hasAuthoritativeBaseline: timeline.status === "synced",
        isDetached: timeline.status === "synced" && timeline.newer === "available",
      };
    },
    commit: (agentId, result, events) => {
      for (const { event, seq, epoch } of events) {
        if (event.type !== "rewind" || seq === undefined || epoch === undefined) continue;
        useSessionStore.getState().recordAgentTimelineRewind(serverId, agentId, { epoch, seq });
      }
      const deliveredQueueMessageIds = extractDeliveredQueueMessageIds(events);
      if (
        result.changedTail ||
        result.changedHead ||
        result.acknowledgedClientMessageIds.length > 0 ||
        deliveredQueueMessageIds.length > 0 ||
        result.taskSnapshot !== undefined
      ) {
        setAgentStreamState(serverId, agentId, {
          ...(result.changedTail ? { tail: result.tail } : {}),
          ...(result.changedHead ? { head: result.head } : {}),
          ...(result.acknowledgedClientMessageIds.length > 0
            ? { acknowledgedClientMessageIds: result.acknowledgedClientMessageIds }
            : {}),
          ...(deliveredQueueMessageIds.length > 0 ? { deliveredQueueMessageIds } : {}),
          ...(result.taskSnapshot !== undefined ? { taskSnapshot: result.taskSnapshot } : {}),
        });
      }
      if (result.cursorChanged && result.cursor) {
        const nextCursor = result.cursor;
        const lastEvent = events.at(-1);
        setAgentTimelineCursor(serverId, (prev) => {
          const current = prev.get(agentId);
          if (
            current &&
            lastEvent &&
            typeof lastEvent.seq === "number" &&
            typeof lastEvent.epoch === "string" &&
            current.epoch === lastEvent.epoch &&
            lastEvent.seq >= current.startSeq &&
            lastEvent.seq <= current.endSeq
          ) {
            return prev;
          }
          if (
            current &&
            current.epoch === nextCursor.epoch &&
            current.startSeq === nextCursor.startSeq &&
            current.endSeq === nextCursor.endSeq
          ) {
            return prev;
          }
          const next = new Map(prev);
          next.set(agentId, nextCursor);
          return next;
        });
      }
      onCommitted?.(agentId);
    },
    handleSideEffects: (agentId, sideEffects) => {
      for (const effect of sideEffects) {
        if (effect.type === "catch_up") {
          recoverTimelineGap(agentId, effect.cursor);
        }
      }
    },
    scheduleFlush: scheduleAgentStreamReducerFlush,
    cancelFlush: cancelAgentStreamReducerFlush,
  });
}
