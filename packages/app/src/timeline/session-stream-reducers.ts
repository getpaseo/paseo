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
  const isRetired = (item: StreamItem) => {
    const position = item.timelineCursor;
    return (
      position?.epoch === epoch &&
      position.anchorSeq >= retirement.retireFromSeq &&
      position.anchorSeq < retirement.seq
    );
  };
  const nextTail = tail.filter((item) => !isRetired(item));
  const nextHead = head.filter((item) => !isRetired(item));
  return {
    tail: nextTail.length === tail.length ? tail : nextTail,
    head: nextHead.length === head.length ? head : nextHead,
  };
}

/**
 * Applies a page's retirements to what this client holds. The page's own entries are already
 * active. Applying a retirement twice changes nothing, since its range is bounded.
 */
function retireForPage(input: {
  payload: ProcessTimelineResponseInput["payload"];
  tail: StreamItem[];
  head: StreamItem[];
}): { tail: StreamItem[]; head: StreamItem[] } {
  const { payload } = input;
  let held = { tail: input.tail, head: input.head };
  for (const retirement of payload.retirements ?? []) {
    held = retireRewoundStreamItems({ ...held, epoch: payload.epoch, retirement });
  }
  return held;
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
    if (previous.startSeq === range.startSeq && range.hasOlder !== undefined) {
      previous.hasOlder = previous.hasOlder === false ? false : range.hasOlder;
    }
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

function isSeqInLoadedRanges(cursor: TimelineCursor, seq: number): boolean {
  if (seq >= cursor.startSeq && seq <= cursor.endSeq) return true;
  return (cursor.retainedRanges ?? []).some(
    (range) => seq >= range.startSeq && seq <= range.endSeq,
  );
}

function hasRowWithKey(
  tail: readonly StreamItem[],
  head: readonly StreamItem[],
  epoch: string,
  anchorSeq: number,
): boolean {
  const matches = (item: StreamItem) =>
    item.timelineCursor?.epoch === epoch && item.timelineCursor.anchorSeq === anchorSeq;
  return tail.some(matches) || head.some(matches);
}

function isAnchorOutsideLoadedCoverage(
  cursor: TimelineCursor | undefined,
  epoch: string,
  anchorSeq: number,
  tail: readonly StreamItem[],
  head: readonly StreamItem[],
): boolean {
  if (!cursor || cursor.epoch !== epoch) return false;
  if (anchorSeq >= cursor.startSeq) return false;
  if (isSeqInLoadedRanges(cursor, anchorSeq)) return false;
  return !hasRowWithKey(tail, head, epoch, anchorSeq);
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

interface TimelineUnit {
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

function timelineRowKey(position: TimelinePosition | undefined): string | null {
  return position ? `${position.epoch}:${position.anchorSeq}` : null;
}

function sameTurnForCompaction(
  loading: Extract<StreamItem, { kind: "compaction" }>,
  completed: Extract<StreamItem, { kind: "compaction" }>,
  between: readonly StreamItem[],
): boolean {
  if (loading.turnId !== undefined && completed.turnId !== undefined) {
    if (loading.turnId !== completed.turnId) return false;
  } else if (between.some((item) => item.kind === "user_message")) {
    return false;
  }
  return !between.some((item) => item.kind === "compaction");
}

/**
 * Reconciles a compaction whose start (`loading`) and completion (`completed`) were split across
 * pages. Pairs each standalone completed compaction with the newest matching loading compaction in
 * the same turn, keeping the mounted row's identity and spanning `[loading.anchorSeq..completed.seq]`.
 */
function reconcileSplitCompactions(
  items: StreamItem[],
  existingIds: ReadonlySet<string>,
): StreamItem[] {
  let result = items;
  for (let index = 0; index < result.length; index += 1) {
    const completed = result[index];
    if (completed?.kind !== "compaction" || completed.status !== "completed") continue;
    // Already paired compactions span anchorSeq < seq and do not consume another loading marker.
    const pos = completed.timelineCursor;
    if (pos && pos.anchorSeq < pos.seq) continue;

    let matchIndex = -1;
    for (let candidate = index - 1; candidate >= 0; candidate -= 1) {
      const item = result[candidate]!;
      if (item.kind === "compaction") {
        if (
          item.status === "loading" &&
          sameTurnForCompaction(item, completed, result.slice(candidate + 1, index))
        ) {
          matchIndex = candidate;
        }
        break;
      }
      if (
        item.kind === "user_message" &&
        (completed.turnId === undefined || item.turnId !== completed.turnId)
      ) {
        break;
      }
    }
    if (matchIndex < 0) continue;

    const loading = result[matchIndex] as Extract<StreamItem, { kind: "compaction" }>;
    const keepCompletedId = existingIds.has(completed.id) && !existingIds.has(loading.id);
    const merged: Extract<StreamItem, { kind: "compaction" }> = {
      ...loading,
      id: keepCompletedId ? completed.id : loading.id,
      status: "completed",
      trigger: completed.trigger ?? loading.trigger,
      preTokens: completed.preTokens ?? loading.preTokens,
      ...advanceTimelinePosition(loading.timelineCursor, completed.timelineCursor),
    };
    const next = [...result];
    next[matchIndex] = merged;
    next.splice(index, 1);
    result = next;
    index -= 1;
  }
  return result;
}

function isCompactionAlreadyCovered(
  items: readonly StreamItem[],
  incoming: Extract<StreamItem, { kind: "compaction" }>,
): boolean {
  const pos = incoming.timelineCursor;
  if (!pos) return false;
  return items.some(
    (existing) =>
      existing.kind === "compaction" &&
      existing.status === "completed" &&
      existing.timelineCursor?.epoch === pos.epoch &&
      existing.timelineCursor.anchorSeq <= pos.anchorSeq &&
      existing.timelineCursor.seq >= pos.seq,
  );
}

/**
 * Merges two positioned versions of the same logical row. Newer `seq` wins; the earlier `anchorSeq`
 * and mounted `existing.id` are preserved so rows never unmount or downgrade.
 */
function mergeKeyedTimelineRow(
  existing: StreamItem,
  incoming: StreamItem,
  preferExistingWhenUnpositioned = false,
): StreamItem {
  const existingPos = existing.timelineCursor;
  const incomingPos = incoming.timelineCursor;
  const mergedCursor = advanceTimelinePosition(existingPos, incomingPos);
  const existingIsNewer =
    (existingPos !== undefined &&
      incomingPos !== undefined &&
      existingPos.epoch === incomingPos.epoch &&
      existingPos.seq > incomingPos.seq) ||
    (preferExistingWhenUnpositioned && existingPos === undefined);

  if (isAgentToolCallItem(existing) && isAgentToolCallItem(incoming)) {
    if (existingIsNewer) {
      const merged = mergeAgentToolCallItem(
        incoming,
        existing.payload.data,
        existing.timestamp,
        mergedCursor.timelineCursor,
      );
      return { ...merged, id: existing.id };
    }
    return mergeAgentToolCallItem(
      existing,
      incoming.payload.data,
      incoming.timestamp,
      mergedCursor.timelineCursor,
    );
  }

  if (existingIsNewer) {
    if (mergedCursor.timelineCursor === existingPos) return existing;
    return { ...existing, ...mergedCursor };
  }

  return {
    ...incoming,
    id: existing.id,
    ...(existing.kind === "thought" && existing.status === "loading" && incoming.kind === "thought"
      ? { status: existing.status }
      : {}),
    ...mergedCursor,
  } as StreamItem;
}

function findMatchingExistingRow(input: {
  tail: readonly StreamItem[];
  head: readonly StreamItem[];
  incoming: StreamItem;
}): { lane: "tail" | "head"; index: number } | null {
  const { tail, head, incoming } = input;
  const key = timelineRowKey(incoming.timelineCursor);
  if (key !== null) {
    const tailByKey = tail.findIndex((item) => timelineRowKey(item.timelineCursor) === key);
    if (tailByKey >= 0) return { lane: "tail", index: tailByKey };
    const headByKey = head.findIndex((item) => timelineRowKey(item.timelineCursor) === key);
    if (headByKey >= 0) return { lane: "head", index: headByKey };
  }
  const incomingPos = incoming.timelineCursor;
  if (
    incomingPos !== undefined &&
    (incoming.kind === "assistant_message" || incoming.kind === "thought")
  ) {
    const matchesCoveredSpan = (item: StreamItem) => {
      if (item.kind !== incoming.kind) return false;
      const pos = item.timelineCursor;
      if (
        !pos ||
        pos.epoch !== incomingPos.epoch ||
        pos.anchorSeq < incomingPos.anchorSeq ||
        pos.seq > incomingPos.seq
      ) {
        return false;
      }
      return (
        incoming.kind !== "assistant_message" ||
        incoming.messageId === undefined ||
        (item.kind === "assistant_message" && item.messageId === incoming.messageId)
      );
    };
    const tailBySpan = tail.findIndex(matchesCoveredSpan);
    if (tailBySpan >= 0) return { lane: "tail", index: tailBySpan };
    const headBySpan = head.findIndex(matchesCoveredSpan);
    if (headBySpan >= 0) return { lane: "head", index: headBySpan };
  }
  const identity = streamTimelineItemIdentity(incoming);
  if (identity !== null) {
    const tailById = tail.findIndex((item) => streamTimelineItemIdentity(item) === identity);
    if (tailById >= 0) return { lane: "tail", index: tailById };
    const headById = head.findIndex((item) => streamTimelineItemIdentity(item) === identity);
    if (headById >= 0) return { lane: "head", index: headById };
  }
  if (incoming.kind === "provider_switch") {
    const matchesPending = (item: StreamItem) =>
      item.kind === "provider_switch" &&
      item.pendingClientMessageId !== undefined &&
      item.timelineCursor === undefined &&
      item.fromProvider === incoming.fromProvider &&
      item.toProvider === incoming.toProvider;
    const tailPending = tail.findIndex(matchesPending);
    if (tailPending >= 0) return { lane: "tail", index: tailPending };
    const headPending = head.findIndex(matchesPending);
    if (headPending >= 0) return { lane: "head", index: headPending };
  }
  return null;
}

function replaceLaneRow(
  lane: StreamItem[],
  index: number,
  incoming: StreamItem,
  preferExistingWhenUnpositioned: boolean,
): StreamItem[] {
  const existing = lane[index]!;
  const merged = mergeKeyedTimelineRow(existing, incoming, preferExistingWhenUnpositioned);
  if (merged === existing) return lane;
  const next = [...lane];
  next[index] = merged;
  return next;
}

function reconcilePromptWindowItems(input: {
  hydrated: StreamItem[];
  tail: StreamItem[];
  head: StreamItem[];
  preferExistingWhenUnpositioned?: boolean;
}): {
  page: StreamItem[];
  tail: StreamItem[];
  head: StreamItem[];
  acknowledgedClientMessageIds: string[];
} {
  let tail = input.tail;
  let head = input.head;
  const page: StreamItem[] = [];
  const acknowledgedClientMessageIds: string[] = [];
  const preferExisting = input.preferExistingWhenUnpositioned === true;

  for (const item of input.hydrated) {
    if (item.kind === "compaction" && isCompactionAlreadyCovered(tail, item)) {
      continue;
    }
    if (item.kind !== "user_message") {
      const match = findMatchingExistingRow({ tail, head, incoming: item });
      if (!match) {
        page.push(item);
        continue;
      }
      if (match.lane === "tail") tail = replaceLaneRow(tail, match.index, item, preferExisting);
      else head = replaceLaneRow(head, match.index, item, preferExisting);
      continue;
    }
    const reconciled = upsertUserMessageAcrossStream({
      tail,
      head,
      message: item,
      insert: "none",
      presentation: "existing",
    });
    const location = reconciled.location;
    if (!location?.matched) {
      page.push(item);
      continue;
    }
    page.push(location.message);
    if (item.clientMessageId !== undefined) {
      acknowledgedClientMessageIds.push(item.clientMessageId);
    }
    tail = reconciled.tail;
    head = reconciled.head;
    if (location.lane === "tail") {
      tail = [...tail.slice(0, location.index), ...tail.slice(location.index + 1)];
    } else {
      head = [...head.slice(0, location.index), ...head.slice(location.index + 1)];
    }
  }
  return { page, tail, head, acknowledgedClientMessageIds };
}

function sortTimelineTailByAnchor(items: StreamItem[]): StreamItem[] {
  return items
    .map((item, order) => ({ item, order }))
    .sort((left, right) => {
      const leftSeq = left.item.timelineCursor?.anchorSeq ?? Number.POSITIVE_INFINITY;
      const rightSeq = right.item.timelineCursor?.anchorSeq ?? Number.POSITIVE_INFINITY;
      return leftSeq - rightSeq || left.order - right.order;
    })
    .map(({ item }) => item);
}

// COMPAT(canonicalTimelineSeam): added in v0.24.0, remove after 2027-03-14 (6 months after
// PR #4838 switched all daemons to projection: "projected"). Legacy canonical daemons split
// streamed assistant messages into per-seq chunks across page boundaries; modern projected
// daemons always emit whole rows keyed by (epoch, anchorSeq) and never enter this path.
function mergeLegacyCanonicalAssistantSeam(
  olderPage: StreamItem[],
  currentTail: StreamItem[],
): { olderPage: StreamItem[]; currentTail: StreamItem[] } {
  const olderLast = olderPage.at(-1);
  const currentFirst = currentTail[0];
  if (
    olderLast?.kind !== "assistant_message" ||
    currentFirst?.kind !== "assistant_message" ||
    olderLast.turnId !== currentFirst.turnId ||
    (currentFirst.messageId !== undefined &&
      olderLast.messageId !== undefined &&
      currentFirst.messageId !== olderLast.messageId) ||
    (currentFirst.messageId !== undefined && olderLast.messageId === undefined)
  ) {
    return { olderPage, currentTail };
  }
  const mergedAssistant: AssistantMessageItem = {
    ...currentFirst,
    text: `${olderLast.text}${currentFirst.text}`,
    ...(currentFirst.messageId === undefined && olderLast.messageId !== undefined
      ? { messageId: olderLast.messageId }
      : {}),
  };
  return {
    olderPage: olderPage.slice(0, -1),
    currentTail: [mergedAssistant, ...currentTail.slice(1)],
  };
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

interface PageCoverageResult {
  accepted: boolean;
  acceptedUnits: TimelineUnit[];
  cursor: TimelineCursor | undefined;
  gapCursor: { epoch: string; endSeq: number } | null;
  pageStartSeq: number | null;
  pageEndSeq: number | null;
}

function rejectPageCoverage(
  currentCursor: TimelineCursor | undefined,
  gapCursor: { epoch: string; endSeq: number } | null = null,
): PageCoverageResult {
  return {
    accepted: false,
    acceptedUnits: [],
    cursor: currentCursor,
    gapCursor,
    pageStartSeq: null,
    pageEndSeq: null,
  };
}

function acceptMergeWindowCoverage(
  timelineUnits: TimelineUnit[],
  payload: ProcessTimelineResponseInput["payload"],
  currentCursor: TimelineCursor | undefined,
): PageCoverageResult {
  if (!payload.startCursor || !payload.endCursor || currentCursor?.epoch !== payload.epoch) {
    return rejectPageCoverage(currentCursor);
  }
  const startSeq = payload.startCursor.seq;
  const endSeq = payload.endCursor.seq;
  return {
    accepted: true,
    acceptedUnits: timelineUnits,
    cursor: mergeTimelineCoverage(currentCursor, { startSeq, endSeq, hasOlder: payload.hasOlder }),
    gapCursor: null,
    pageStartSeq: startSeq,
    pageEndSeq: endSeq,
  };
}

function acceptBeforePageCoverage(
  timelineUnits: TimelineUnit[],
  payload: ProcessTimelineResponseInput["payload"],
  currentCursor: TimelineCursor | undefined,
  responseStartSeq: number | undefined,
  responseEndSeq: number | undefined,
): PageCoverageResult {
  if (!currentCursor || currentCursor.epoch !== payload.epoch) {
    return rejectPageCoverage(currentCursor);
  }
  if (
    responseStartSeq === undefined ||
    responseEndSeq === undefined ||
    responseEndSeq < currentCursor.startSeq - 1 ||
    responseStartSeq >= currentCursor.startSeq
  ) {
    return rejectPageCoverage(currentCursor);
  }
  // Accept both exact-adjacent (`endSeq === startSeq - 1`) and overlapping older pages
  // (`endSeq >= startSeq`) that extend coverage leftward (`startSeq < currentCursor.startSeq`).
  return {
    accepted: true,
    acceptedUnits: timelineUnits,
    cursor: mergeTimelineCoverage(currentCursor, {
      startSeq: responseStartSeq,
      endSeq: Math.min(responseEndSeq, currentCursor.endSeq),
      hasOlder: payload.hasOlder,
    }),
    gapCursor: null,
    pageStartSeq: responseStartSeq,
    pageEndSeq: responseEndSeq,
  };
}

function acceptForwardPageCoverage(
  timelineUnits: TimelineUnit[],
  payload: ProcessTimelineResponseInput["payload"],
  currentCursor: TimelineCursor | undefined,
  responseStartSeq: number | undefined,
  responseEndSeq: number | undefined,
): PageCoverageResult {
  const hasContent = timelineUnits.length > 0 || (payload.retirements?.length ?? 0) > 0;
  if (!hasContent || responseStartSeq === undefined || responseEndSeq === undefined) {
    return rejectPageCoverage(currentCursor);
  }
  if (!currentCursor) {
    return {
      accepted: true,
      acceptedUnits: timelineUnits,
      cursor: { epoch: payload.epoch, startSeq: responseStartSeq, endSeq: responseEndSeq },
      gapCursor: null,
      pageStartSeq: responseStartSeq,
      pageEndSeq: responseEndSeq,
    };
  }
  if (currentCursor.epoch !== payload.epoch || responseEndSeq <= currentCursor.endSeq) {
    return rejectPageCoverage(currentCursor);
  }
  const missingCursorsOverlap =
    (!payload.startCursor || !payload.endCursor) && responseStartSeq <= currentCursor.endSeq;
  if (missingCursorsOverlap || responseStartSeq > currentCursor.endSeq + 1) {
    return rejectPageCoverage(currentCursor, {
      epoch: currentCursor.epoch,
      endSeq: currentCursor.endSeq,
    });
  }
  return {
    accepted: true,
    acceptedUnits: timelineUnits,
    cursor: { ...currentCursor, endSeq: responseEndSeq },
    gapCursor: null,
    pageStartSeq: responseStartSeq,
    pageEndSeq: responseEndSeq,
  };
}

function acceptTimelinePageCoverage(args: {
  timelineUnits: TimelineUnit[];
  payload: ProcessTimelineResponseInput["payload"];
  currentCursor: TimelineCursor | undefined;
}): PageCoverageResult {
  const { timelineUnits, payload, currentCursor } = args;
  if (payload.mergeWindow === true) {
    return acceptMergeWindowCoverage(timelineUnits, payload, currentCursor);
  }
  const responseStartSeq = payload.startCursor?.seq ?? timelineUnits[0]?.seq;
  const responseEndSeq = payload.endCursor?.seq ?? timelineUnits.at(-1)?.seqEnd;
  if (payload.direction === "before") {
    return acceptBeforePageCoverage(
      timelineUnits,
      payload,
      currentCursor,
      responseStartSeq,
      responseEndSeq,
    );
  }
  return acceptForwardPageCoverage(
    timelineUnits,
    payload,
    currentCursor,
    responseStartSeq,
    responseEndSeq,
  );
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

function coversItem(unit: TimelineUnit, epoch: string, item: StreamItem): boolean {
  const cursor = item.timelineCursor;
  return (
    cursor?.epoch === epoch &&
    unit.sourceSeqRanges.some((range) => range.startSeq <= cursor.seq && cursor.seq <= range.endSeq)
  );
}

function reconcileOverlappingProjectedAssistant(params: {
  tail: StreamItem[];
  head: StreamItem[];
  unit: TimelineUnit;
  epoch: string;
  currentEndSeq: number;
}): { tail: StreamItem[]; head: StreamItem[]; reconciled: boolean } {
  const { unit, currentEndSeq, epoch } = params;
  const unchanged = { tail: params.tail, head: params.head, reconciled: false };
  if (unit.event.type !== "timeline" || unit.event.item.type !== "assistant_message") {
    return unchanged;
  }

  const projectedText = unit.event.item.text;
  const projectedMessageId = unit.event.item.messageId;
  const crossesCursor = unit.sourceSeqRanges.some(
    (range) => range.startSeq <= currentEndSeq && range.endSeq > currentEndSeq,
  );
  // A steer occupies the gap between source ranges. Match that projected reply
  // by its source positions because a tool call can split rows with the same id.
  const bridgesSteer =
    unit.sourceSeqRanges.length > 1 &&
    projectedMessageId !== undefined &&
    unit.seqEnd > currentEndSeq &&
    unit.sourceSeqRanges.some((range) => range.endSeq <= currentEndSeq);
  if (!crossesCursor && !bridgesSteer) return unchanged;

  const matches = (item: StreamItem) => {
    if (item.kind !== "assistant_message") return false;
    if (bridgesSteer) return item.messageId === projectedMessageId && coversItem(unit, epoch, item);
    if (projectedMessageId && item.messageId) return item.messageId === projectedMessageId;
    return projectedText.startsWith(item.text);
  };
  const findMatch = (items: StreamItem[]) => {
    const index = items.findLastIndex(matches);
    const current = items[index];
    return current?.kind === "assistant_message" ? { current, index } : null;
  };

  const headMatch = findMatch(params.head);
  const tailMatch = findMatch(params.tail);
  // Keep a cached reply before the steer even if a live suffix also exists.
  const match = bridgesSteer ? (tailMatch ?? headMatch) : (headMatch ?? tailMatch);
  if (!match) return unchanged;

  const messageId = projectedMessageId ?? match.current.messageId;
  const replacement: AssistantMessageItem = {
    ...match.current,
    ...(messageId !== undefined ? { messageId } : {}),
    text: projectedText,
    timestamp: unit.timestamp,
    timelineCursor: { epoch: params.epoch, seq: unit.seqEnd, anchorSeq: unit.seq },
  };
  const replaceMatch = (items: StreamItem[], index: number) => {
    const next = [...items];
    next[index] = replacement;
    return next;
  };

  const removeMatch = (items: StreamItem[], index: number) => [
    ...items.slice(0, index),
    ...items.slice(index + 1),
  ];
  if (bridgesSteer && tailMatch) {
    return {
      tail: replaceMatch(params.tail, tailMatch.index),
      head: headMatch ? removeMatch(params.head, headMatch.index) : params.head,
      reconciled: true,
    };
  }
  if (headMatch) {
    return {
      // Live chunks can arrive before catch-up while their cached prefix is still painted.
      // The projected reply owns both copies; keeping the prefix would duplicate it and
      // cause completion to discard the updated head as an already-committed item.
      tail:
        tailMatch && coversItem(unit, epoch, tailMatch.current)
          ? removeMatch(params.tail, tailMatch.index)
          : params.tail,
      head: replaceMatch(params.head, headMatch.index),
      reconciled: true,
    };
  }
  return {
    tail: replaceMatch(params.tail, match.index),
    head: params.head,
    reconciled: true,
  };
}

function reconcileOverlappingProjectedReasoning(params: {
  tail: StreamItem[];
  head: StreamItem[];
  unit: TimelineUnit;
  epoch: string;
  currentEndSeq: number;
}): { tail: StreamItem[]; head: StreamItem[]; reconciled: boolean } {
  const { unit } = params;
  if (
    unit.event.type !== "timeline" ||
    unit.event.item.type !== "reasoning" ||
    !unit.sourceSeqRanges.some(
      (range) => range.startSeq <= params.currentEndSeq && range.endSeq >= params.currentEndSeq,
    )
  ) {
    return { tail: params.tail, head: params.head, reconciled: false };
  }

  const { chunk: projectedText } = normalizeChunk(unit.event.item.text);
  // An optimistic prompt can split one daemon thought across the tail and head.
  // Keep the first fragment in place and consume every other covered fragment.
  const covered = (item: StreamItem) =>
    item.kind === "thought" && coversItem(unit, params.epoch, item);
  const first = params.tail.find(covered) ?? params.head.find(covered);
  const legacy = (item: StreamItem) => {
    if (item.kind !== "thought" || item.timelineCursor) return false;
    return projectedText.startsWith(item.text);
  };
  const target = first ?? params.head.findLast(legacy) ?? params.tail.findLast(legacy);
  if (!target || target.kind !== "thought")
    return { tail: params.tail, head: params.head, reconciled: false };
  const replaceIn = (items: StreamItem[]) => {
    if (!items.some((item) => item === target || covered(item))) return items;
    return items.flatMap((item): StreamItem[] => {
      if (item !== target) return covered(item) ? [] : [item];
      return [
        {
          ...target,
          text: projectedText,
          timelineCursor: { epoch: params.epoch, seq: unit.seqEnd, anchorSeq: unit.seq },
          timestamp: unit.timestamp,
          status: items === params.tail ? "ready" : target.status,
        },
      ];
    });
  };
  return { tail: replaceIn(params.tail), head: replaceIn(params.head), reconciled: true };
}

function reconcileOverlappingProjectedStreamItems(params: {
  tail: StreamItem[];
  head: StreamItem[];
  units: TimelineUnit[];
  epoch: string;
  currentEndSeq: number | undefined;
}): { tail: StreamItem[]; head: StreamItem[]; reconciledUnits: Set<TimelineUnit> } {
  let tail = params.tail;
  let head = params.head;
  const reconciledUnits = new Set<TimelineUnit>();
  if (params.currentEndSeq === undefined) return { tail, head, reconciledUnits };

  for (const unit of params.units) {
    let reconciled = reconcileOverlappingProjectedAssistant({
      tail,
      head,
      unit,
      epoch: params.epoch,
      currentEndSeq: params.currentEndSeq,
    });
    if (!reconciled.reconciled) {
      reconciled = reconcileOverlappingProjectedReasoning({
        tail,
        head,
        unit,
        epoch: params.epoch,
        currentEndSeq: params.currentEndSeq,
      });
    }
    tail = reconciled.tail;
    head = reconciled.head;
    if (reconciled.reconciled) reconciledUnits.add(unit);
  }
  return { tail, head, reconciledUnits };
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
  if (!cursor || !currentCursor) {
    return "unchanged";
  }
  const hasDisjointOlderRange = (cursor.retainedRanges ?? []).some(
    (range) => range.endSeq < cursor.startSeq,
  );
  if (hasDisjointOlderRange) {
    // An unloaded gap sits between retainedRanges and cursor.startSeq; keep older history loadable.
    return "available";
  }
  if (cursor.startSeq < currentCursor.startSeq) {
    const connectedRetainedRange = currentCursor.retainedRanges?.find(
      (range) => range.startSeq === cursor.startSeq,
    );
    return (connectedRetainedRange?.hasOlder ?? payload.hasOlder) ? "available" : "none";
  }
  if (payload.direction === "before" && payload.mergeWindow !== true && !payload.hasOlder) {
    return "none";
  }
  return "unchanged";
}

function sealLiveThoughtBeforePageEnd(input: {
  tail: StreamItem[];
  head: StreamItem[];
  epoch: string;
  endSeq: number;
}): { tail: StreamItem[]; head: StreamItem[] } {
  const liveThought = input.head.at(-1);
  const position = liveThought?.kind === "thought" ? liveThought.timelineCursor : undefined;
  if (position?.epoch === input.epoch && position.seq < input.endSeq) {
    return { tail: flushHeadToTail(input.tail, input.head), head: [] };
  }
  return { tail: input.tail, head: input.head };
}

function upsertBackwardOrWindowUnits(args: {
  units: TimelineUnit[];
  endSeq: number;
  payload: ProcessTimelineResponseInput["payload"];
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentCursor: TimelineCursor | undefined;
  toHydratedEvents: (units: TimelineUnit[]) => Array<{
    event: AgentStreamEventPayload;
    timestamp: Date;
    timelineCursor: TimelinePosition;
  }>;
}): { tail: StreamItem[]; head: StreamItem[]; acknowledgedClientMessageIds: string[] } {
  const { units, endSeq, payload, currentTail, currentHead, currentCursor, toHydratedEvents } =
    args;
  const projected = reconcileOverlappingProjectedStreamItems({
    tail: currentTail,
    head: currentHead,
    units,
    epoch: payload.epoch,
    currentEndSeq: currentCursor?.endSeq,
  });
  const sealed =
    payload.mergeWindow === true
      ? sealLiveThoughtBeforePageEnd({
          tail: projected.tail,
          head: projected.head,
          epoch: payload.epoch,
          endSeq,
        })
      : { tail: projected.tail, head: projected.head };

  const reservedItemIds = new Set([...sealed.tail, ...sealed.head].map((item) => item.id));
  const missing = units.filter((unit) => {
    if (projected.reconciledUnits.has(unit)) return false;
    if (unit.event.type !== "timeline" || unit.event.item.type !== "reasoning") return true;
    return !sealed.head.some(
      (item) =>
        item.kind === "thought" &&
        item.timelineCursor?.epoch === payload.epoch &&
        item.timelineCursor.anchorSeq <= unit.seq &&
        item.timelineCursor.seq >= unit.seqEnd,
    );
  });

  const hydrated = hydrateStreamState(toHydratedEvents(missing), {
    source: "canonical",
    projected: payload.projection === "projected",
    reservedItemIds,
  });
  const reconciled = reconcilePromptWindowItems({
    hydrated,
    tail: sealed.tail,
    head: sealed.head,
    preferExistingWhenUnpositioned: payload.direction === "before" && payload.mergeWindow !== true,
  });

  let pageItems = reconciled.page;
  let baseTail = reconciled.tail;
  if (
    payload.projection === "canonical" &&
    payload.direction === "before" &&
    payload.mergeWindow !== true
  ) {
    const seam = mergeLegacyCanonicalAssistantSeam(pageItems, baseTail);
    pageItems = seam.olderPage;
    baseTail = seam.currentTail;
  }

  const ordered = sortTimelineTailByAnchor([...baseTail, ...pageItems]);
  const existingIds = new Set(currentTail.map((item) => item.id));
  return {
    tail: finalizeActiveThoughts(reconcileSplitCompactions(ordered, existingIds)),
    head: reconciled.head,
    acknowledgedClientMessageIds: reconciled.acknowledgedClientMessageIds,
  };
}

function applyTimelineUpsertPath(args: {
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
  const coverage = acceptTimelinePageCoverage({ timelineUnits, payload, currentCursor });
  const sideEffects: TimelineReducerSideEffect[] = coverage.gapCursor
    ? [{ type: "catch_up", cursor: coverage.gapCursor }]
    : [];
  const cursorChanged = Boolean(
    coverage.cursor && (!currentCursor || !timelineCursorEquals(currentCursor, coverage.cursor)),
  );
  const nextCursor = cursorChanged ? coverage.cursor : currentCursor;
  const older = coverage.accepted
    ? resolveOlderTimelineAvailability({ payload, cursor: coverage.cursor, currentCursor })
    : "unchanged";

  if (!coverage.accepted || coverage.acceptedUnits.length === 0) {
    return {
      tail: currentTail,
      head: currentHead,
      cursor: nextCursor,
      cursorChanged,
      older,
      sideEffects,
      acknowledgedClientMessageIds: [],
    };
  }

  const isForward = payload.direction !== "before" && payload.mergeWindow !== true;
  const units = isForward
    ? coverage.acceptedUnits.filter(
        (unit) =>
          !isAnchorOutsideLoadedCoverage(
            currentCursor,
            payload.epoch,
            unit.seq,
            currentTail,
            currentHead,
          ),
      )
    : coverage.acceptedUnits;

  if (units.length === 0) {
    return {
      tail: currentTail,
      head: currentHead,
      cursor: nextCursor,
      cursorChanged,
      older,
      sideEffects,
      acknowledgedClientMessageIds: [],
    };
  }

  if (isForward) {
    const applied = applyAcceptedForwardTimelineUnits({
      units,
      epoch: payload.epoch,
      currentTail,
      currentHead,
      currentEndSeq: currentCursor?.endSeq,
    });
    const existingIds = new Set(currentTail.map((item) => item.id));
    return {
      tail: reconcileSplitCompactions(applied.tail, existingIds),
      head: applied.head,
      cursor: nextCursor,
      cursorChanged,
      older: "unchanged",
      sideEffects,
      acknowledgedClientMessageIds: applied.acknowledgedClientMessageIds,
    };
  }

  const applied = upsertBackwardOrWindowUnits({
    units,
    endSeq: coverage.pageEndSeq ?? units.at(-1)!.seqEnd,
    payload,
    currentTail,
    currentHead,
    currentCursor,
    toHydratedEvents,
  });
  return {
    tail: applied.tail,
    head: applied.head,
    cursor: nextCursor,
    cursorChanged,
    older,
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
    const upsertUnits =
      resumeTailPolicy.kind === "append" && currentCursor
        ? timelineUnits.filter((unit) => unit.seqEnd > currentCursor.endSeq)
        : timelineUnits;
    timelineResult = applyTimelineUpsertPath({
      timelineUnits: upsertUnits,
      payload,
      currentTail,
      currentHead,
      currentCursor,
      toHydratedEvents,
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
  seqStart?: number;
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
  seqStart?: number;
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

function applyLiveStreamEventToLanes(input: {
  event: AgentStreamEventPayload;
  sequencing: TimelineSequencingGateResult;
  hasAuthoritativeBaseline: boolean;
  isUnloadedRowUpdate: boolean;
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  timestamp: Date;
  timelineCursor: TimelinePosition | undefined;
}): ReturnType<typeof applyStreamEvent> {
  const {
    event,
    sequencing,
    hasAuthoritativeBaseline,
    isUnloadedRowUpdate,
    currentTail,
    currentHead,
    timestamp,
    timelineCursor,
  } = input;
  if (!sequencing.shouldApplyStreamEvent || isUnloadedRowUpdate) {
    return {
      tail: currentTail,
      head: currentHead,
      changedTail: false,
      changedHead: false,
    };
  }
  if (!hasAuthoritativeBaseline) {
    if (event.type === "timeline" && event.item.type === "user_message") {
      return applyStreamEvent({
        tail: currentTail,
        head: currentHead,
        event,
        timestamp,
        source: "live",
        timelineCursor,
        unmatchedUserMessageInsert: "head",
      });
    }
    // Before history arrives, the overlay is one ordered stream. Reducing it
    // directly keeps consecutive reasoning chunks in the same row.
    const overlay = reduceStreamUpdate(currentHead, event, timestamp, {
      source: "live",
      timelineCursor,
    });
    return {
      tail: currentTail,
      head: overlay,
      changedTail: false,
      changedHead: overlay !== currentHead,
    };
  }
  return applyStreamEvent({
    tail: sequencing.resetLiveTimeline ? [] : currentTail,
    head: sequencing.resetLiveTimeline ? [] : currentHead,
    event,
    timestamp,
    source: "live",
    timelineCursor,
  });
}

export function processAgentStreamEvent(
  input: ProcessAgentStreamEventInput,
): ProcessAgentStreamEventOutput {
  const event = input.event;
  if (event.type === "rewind") return processTimelineRewind({ ...input, event });
  const {
    seq,
    seqStart,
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
  const anchorSeq = seqStart ?? seq;
  const timelineCursor =
    event.type === "timeline" && seq !== undefined && anchorSeq !== undefined && epoch !== undefined
      ? { epoch, seq, anchorSeq }
      : undefined;
  // A live update whose row started before our loaded window advances coverage without inserting a
  // ghost duplicate row at the bottom.
  const isUnloadedRowUpdate =
    hasAuthoritativeBaseline &&
    !sequencing.resetLiveTimeline &&
    event.type === "timeline" &&
    seqStart !== undefined &&
    epoch !== undefined &&
    isAnchorOutsideLoadedCoverage(currentCursor, epoch, seqStart, currentTail, currentHead);
  const streamResult = applyLiveStreamEventToLanes({
    event,
    sequencing,
    hasAuthoritativeBaseline,
    isUnloadedRowUpdate,
    currentTail,
    currentHead,
    timestamp,
    timelineCursor,
  });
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
      seqStart: reducerEvent.seqStart,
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
