import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import {
  type AgentTimelineState,
  selectAgentTimelineState,
  useSessionStore,
} from "@/stores/session-store";
import type { StreamEventPosition, StreamItem, TimelinePosition, TodoEntry } from "@/types/stream";
import type { TurnLivenessTransition } from "@/timeline/turn-liveness";
import {
  materializeLegacyCanonicalUnits,
  mergeLegacyCanonicalAssistantSeam,
} from "@/timeline/canonical-timeline-seam";
import {
  materializeProjectedUnits,
  reconcileReplacementRows,
  upsertProjectedRows,
  type ProjectedRow,
  type TimelineSeqRange,
  type TimelineUnit,
} from "@/timeline/projected-rows";
import { stampTimelineTurnMetrics, type TimelineMetricsEntry } from "@/timeline/turn-metrics";
import {
  applyStreamEvent,
  flushHeadToTail,
  isAwaitingDaemonRow,
  reconcileSplitCompactions,
  replaceWithCanonicalStream,
  reduceStreamUpdate,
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

interface TimelinePathResult {
  tail: StreamItem[];
  head: StreamItem[];
  cursor: TimelineCursor | null | undefined;
  cursorChanged: boolean;
  older: "available" | "none" | "unchanged";
  sideEffects: TimelineReducerSideEffect[];
  acknowledgedClientMessageIds: string[];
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
  currentCursor,
}: {
  direction: TimelineDirection;
  reset: boolean;
  epoch: string;
  endCursor: { seq: number } | null;
  isInitializing: boolean;
  hasActiveInitDeferred: boolean;
  currentCursor: TimelineCursor | undefined;
}): {
  replace: boolean;
  catchUpCursor: { epoch: string; endSeq: number } | null;
} {
  if (reset) {
    return { replace: true, catchUpCursor: null };
  }

  // Live rows can load a new chat's history from its first row before its first page lands.
  const isBootstrapTailInit =
    direction === "tail" &&
    isInitializing &&
    hasActiveInitDeferred &&
    currentCursor?.epoch !== epoch;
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
  // Live rows can overtake a page on its way. A rewind adds a row, so within an epoch the daemon's
  // end moves back only if it lost its last rows, to a power loss or a restored database.
  if (input.windowMaxSeq <= input.currentCursor.endSeq) {
    return { kind: "discard" };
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

type TimelinePageMode = "replace" | "after" | "before" | "mergeWindow";
type TimelinePayload = ProcessTimelineResponseInput["payload"];

interface TimelinePageCoverage {
  accepted: boolean;
  cursor: TimelineCursor | null | undefined;
  older: TimelinePathResult["older"];
  /** Set when history is missing between the loaded end and the page. */
  gapCursor: { epoch: string; endSeq: number } | null;
}

const isSeqLoaded = (cursor: TimelineCursor | null | undefined, seq: number): boolean =>
  Boolean(
    cursor &&
    [cursor, ...(cursor.retainedRanges ?? [])].some(
      (range) => range.startSeq <= seq && seq <= range.endSeq,
    ),
  );

/** The stretch of history a page answers for. An older host can leave its cursors out. */
function readPageRange(
  payload: TimelinePayload,
  units: readonly TimelineUnit[],
): TimelineSeqRange | null {
  const startSeq = payload.startCursor?.seq ?? units[0]?.seq;
  const endSeq = payload.endCursor?.seq ?? units.at(-1)?.seqEnd;
  return startSeq === undefined || endSeq === undefined ? null : { startSeq, endSeq };
}

const acceptCoverage = (
  cursor: TimelineCursor | null,
  older: TimelinePathResult["older"] = "unchanged",
): TimelinePageCoverage => ({ accepted: true, cursor, older, gapCursor: null });

const rejectCoverage = (
  cursor: TimelineCursor | undefined,
  gapCursor: { epoch: string; endSeq: number } | null = null,
): TimelinePageCoverage => ({ accepted: false, cursor, older: "unchanged", gapCursor });

function acceptAfterCoverage(
  payload: TimelinePayload,
  units: readonly TimelineUnit[],
  page: TimelineSeqRange | null,
  currentCursor: TimelineCursor | undefined,
): TimelinePageCoverage {
  // A forward page of retirements alone still advances the loaded end.
  if (!page || (units.length === 0 && !payload.retirements?.length)) {
    return rejectCoverage(currentCursor);
  }
  if (!currentCursor) {
    const cursor = { epoch: payload.epoch, ...page };
    if (payload.direction !== "tail") return acceptCoverage(cursor);
    // The first page of an empty chat is the only one that knows whether older turns exist.
    return acceptCoverage(cursor, payload.hasOlder ? "available" : "none");
  }
  if (currentCursor.epoch !== payload.epoch || page.endSeq <= currentCursor.endSeq) {
    return rejectCoverage(currentCursor);
  }
  const hasCursors = payload.startCursor !== null && payload.endCursor !== null;
  if (
    page.startSeq > currentCursor.endSeq + 1 ||
    (!hasCursors && page.startSeq <= currentCursor.endSeq)
  ) {
    return rejectCoverage(currentCursor, {
      epoch: currentCursor.epoch,
      endSeq: currentCursor.endSeq,
    });
  }
  return acceptCoverage({ ...currentCursor, endSeq: page.endSeq });
}

/** Decides whether a page is taken and what history is loaded with it. Rows play no part. */
function acceptTimelinePageCoverage(
  mode: TimelinePageMode,
  payload: TimelinePayload,
  units: readonly TimelineUnit[],
  currentCursor: TimelineCursor | undefined,
): TimelinePageCoverage {
  if (mode === "replace") {
    const { epoch, startCursor, endCursor } = payload;
    const cursor =
      startCursor && endCursor ? { epoch, startSeq: startCursor.seq, endSeq: endCursor.seq } : null;
    return acceptCoverage(cursor, payload.hasOlder ? "available" : "none");
  }
  const page = readPageRange(payload, units);
  if (mode === "after") return acceptAfterCoverage(payload, units, page, currentCursor);
  if (!page || currentCursor?.epoch !== payload.epoch) return rejectCoverage(currentCursor);
  const cursor = mergeTimelineCoverage(currentCursor, { ...page, hasOlder: payload.hasOlder });
  // A repeated prompt jump still refreshes its rows; a repeated older page is a late duplicate.
  if (mode === "before" && timelineCursorEquals(currentCursor, cursor)) {
    return rejectCoverage(currentCursor);
  }
  return acceptCoverage(
    cursor,
    resolveOlderAvailability(page, payload.hasOlder, cursor, currentCursor),
  );
}

/** "Older" is what lies below the history loaded without a gap up to the newest row. */
function resolveOlderAvailability(
  page: TimelineSeqRange,
  hasOlder: boolean,
  cursor: TimelineCursor,
  currentCursor: TimelineCursor,
): TimelinePathResult["older"] {
  // Rows between a retained range and the loaded history stay reachable by scrolling up.
  if (cursor.retainedRanges?.some((range) => range.endSeq < cursor.startSeq)) return "available";
  if (cursor.startSeq === page.startSeq) return hasOlder ? "available" : "none";
  const connected = currentCursor.retainedRanges?.find((r) => r.startSeq === cursor.startSeq);
  if (!connected) return "unchanged";
  return (connected.hasOlder ?? hasOlder) ? "available" : "none";
}

function materializePage(
  mode: TimelinePageMode,
  payload: TimelinePayload,
  units: readonly TimelineUnit[],
  loaded: readonly StreamItem[],
): ProjectedRow[] {
  const page = {
    units,
    epoch: payload.epoch,
    reservedItemIds: new Set(loaded.map((item) => item.id)),
    precedingHistory: mode === "after" ? loaded : [],
  };
  if (payload.projection === "projected") return materializeProjectedUnits(page);
  // COMPAT(canonicalTimelineSeam)
  const rows = materializeLegacyCanonicalUnits(page);
  return mode === "before" ? mergeLegacyCanonicalAssistantSeam(rows, loaded) : rows;
}

function applyTimelinePage(input: {
  payload: TimelinePayload;
  units: readonly TimelineUnit[];
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentCursor: TimelineCursor | undefined;
}): TimelinePathResult {
  const { payload, units, currentTail, currentHead, currentCursor } = input;
  let mode: Exclude<TimelinePageMode, "replace"> =
    payload.direction === "before" ? "before" : "after";
  if (payload.mergeWindow === true) mode = "mergeWindow";
  const coverage = acceptTimelinePageCoverage(mode, payload, units, currentCursor);
  const { cursor, gapCursor } = coverage;
  if (!coverage.accepted || !cursor) {
    return {
      tail: currentTail,
      head: currentHead,
      cursor: currentCursor,
      cursorChanged: false,
      older: "unchanged",
      sideEffects: gapCursor ? [{ type: "catch_up", cursor: gapCursor }] : [],
      acknowledgedClientMessageIds: [],
    };
  }
  const upserted = upsertProjectedRows({
    tail: currentTail,
    head: currentHead,
    rows: materializePage(mode, payload, units, [...currentTail, ...currentHead]),
    loadedEndSeq: currentCursor?.endSeq ?? 0,
    isLoaded: (anchorSeq) => isSeqLoaded(cursor, anchorSeq),
  });
  const pageEndSeq = readPageRange(payload, units)?.endSeq ?? 0;
  const lastHead = upserted.head.at(-1);
  // Rows after the live thought can be hidden (e.g. empty todo); the page reaching past it ends it.
  const settledThought =
    mode !== "before" &&
    lastHead?.kind === "thought" &&
    lastHead.timelineCursor?.epoch === payload.epoch &&
    lastHead.timelineCursor.seq < pageEndSeq;
  return {
    tail: settledThought ? flushHeadToTail(upserted.tail, upserted.head) : upserted.tail,
    head: settledThought ? [] : upserted.head,
    cursor,
    cursorChanged: !currentCursor || !timelineCursorEquals(currentCursor, cursor),
    older: coverage.older,
    sideEffects: [],
    acknowledgedClientMessageIds: upserted.acknowledgedClientMessageIds,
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
  units: readonly TimelineUnit[];
  payload: ProcessTimelineResponseInput["payload"];
  bootstrapPolicy: ReturnType<typeof deriveBootstrapTailTimelinePolicy>;
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentCursor: TimelineCursor | undefined;
  sendingClientMessageIds: readonly string[];
  preserveContinuity: boolean;
}): TimelinePathResult {
  const { units, payload, bootstrapPolicy, currentTail, currentHead, currentCursor } = args;
  const { sendingClientMessageIds, preserveContinuity } = args;
  const coverage = acceptTimelinePageCoverage("replace", payload, units, currentCursor);
  const mounted = preserveContinuity ? currentTail : [];
  const rows = reconcileReplacementRows({
    mounted,
    rows: materializePage("replace", payload, units, mounted),
    loadedEndSeq: currentCursor?.epoch === payload.epoch ? currentCursor.endSeq : 0,
  });
  const { tail, head, acknowledgedClientMessageIds } = replaceWithCanonicalStream({
    canonical: rows,
    previousTail: currentTail,
    previousHead: currentHead,
    sendingClientMessageIds,
    preserveContinuity,
    canonicalCoverage: {
      epoch: payload.epoch,
      endSeq: payload.endCursor?.seq ?? null,
    },
  });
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
    cursor: coverage.cursor,
    cursorChanged: true,
    older: coverage.older,
    sideEffects,
    acknowledgedClientMessageIds,
  };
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
  event: AgentStreamEventPayload;
  seq: number | undefined;
  epoch: string | undefined;
  nextCursor: TimelineCursor | null;
  currentCursor: TimelineCursor | undefined;
}): { cursor: TimelineCursor | null; cursorChanged: boolean } {
  const { event, seq, epoch, nextCursor, currentCursor } = input;
  const cursorChanged = nextCursor !== null;
  if (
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

// A compaction can load its completion and its start from different pages.
function pairSplitCompactions(result: TimelinePathResult): TimelinePathResult {
  const { cursor } = result;
  if (!cursor) return result;
  const lanes = reconcileSplitCompactions(
    { tail: result.tail, head: result.head },
    { epoch: cursor.epoch, ranges: [cursor, ...(cursor.retainedRanges ?? [])] },
  );
  return { ...result, ...lanes };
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
  const timelineUnits: TimelineUnit[] = pageEntries.map((entry) => ({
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
    currentCursor,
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
      acknowledgedClientMessageIds: upsertProjectedRows({
        tail: currentTail,
        head: currentHead,
        rows: materializePage("replace", payload, timelineUnits, []),
        loadedEndSeq: payload.window.maxSeq,
        isLoaded: () => true,
      }).acknowledgedClientMessageIds.filter((clientMessageId) =>
        sendingClientMessageIds.includes(clientMessageId),
      ),
    };
  } else if (payload.mergeWindow === true) {
    timelineResult = applyTimelinePage({
      payload,
      units: timelineUnits,
      currentTail,
      currentHead,
      currentCursor,
    });
  } else if (replace || resumeTailPolicy.kind === "replace") {
    const isResumeReplacement = resumeTailPolicy.kind === "replace";
    timelineResult = applyTimelineReplacePath({
      units: timelineUnits,
      payload,
      bootstrapPolicy: isResumeReplacement
        ? { replace: true, catchUpCursor: null }
        : bootstrapPolicy,
      currentTail,
      currentHead,
      currentCursor,
      sendingClientMessageIds,
      preserveContinuity: shouldPreserveReplacementContinuity({
        isResumeReplacement,
        resumePolicy: resumeTailPolicy,
        currentEpoch: currentCursor?.epoch,
        responseEpoch: payload.epoch,
        reset: payload.reset,
      }),
    });
  } else {
    const incrementalUnits =
      resumeTailPolicy.kind === "append" && currentCursor
        ? timelineUnits.filter((unit) => unit.seqEnd > currentCursor.endSeq)
        : timelineUnits;
    timelineResult = applyTimelinePage({
      payload,
      units: incrementalUnits,
      currentTail,
      currentHead,
      currentCursor,
    });
  }

  if (!discard) {
    timelineResult = resumeOpenThought(pairSplitCompactions(timelineResult), input);
  }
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
  /** Where the row this event updates starts. Absent when the host does not say. */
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
  /** Where the row this event updates starts. Absent when the host does not say. */
  seqStart?: number;
  epoch: string | undefined;
  timestamp: Date;
}

/** Where a live event stands against the loaded history. */
type LiveEventPlacement =
  /** It comes next. A row moves the loaded end to `cursor`; an event without a row has none. */
  | { kind: "next"; cursor: TimelineCursor | null; startsNewHistory?: boolean }
  /** The chat already holds this row. */
  | { kind: "loaded" }
  /** Rows between the loaded end, `after`, and this one are missing. */
  | { kind: "ahead"; after: TimelineEnd };

/**
 * What a chat's loaded rows say about a live row that does not directly follow them.
 * - `current`: the chat had caught up, so the rows in between were missed and have to be asked for.
 * - `catching-up`: the chat is already owed the rows in between.
 * - `unplaced`: also owed, and the rows it shows have no known position, so no row can follow them.
 */
export type LoadedHistoryState = "current" | "catching-up" | "unplaced";

export interface ProcessAgentStreamEventsInput {
  events: AgentStreamReducerEvent[];
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentCursor: TimelineCursor | undefined;
  /** Defaults to `current`. */
  history?: LoadedHistoryState;
}

export interface ProcessAgentStreamEventsOutput extends Omit<
  ProcessAgentStreamEventOutput,
  "sideEffects"
> {
  /** The first event that does not follow the loaded end, and everything that arrived after it. */
  waiting: AgentStreamReducerEvent[];
  /** The loaded end after which rows were missed. Null when nothing has to be asked for. */
  missingAfter: TimelineEnd | null;
}

interface TimelineEnd {
  epoch: string;
  endSeq: number;
}

export type AgentStreamReducerSnapshot = Omit<ProcessAgentStreamEventsInput, "events">;

/**
 * Applies each chat's live events in history order. An event the loaded history does not lead up
 * to waits here, with everything that arrived after it, until a page brings the chat up to it.
 */
export interface AgentStreamReducerQueue {
  enqueue: (agentId: string, event: AgentStreamReducerEvent) => void;
  flush: () => void;
  /** Applies the events that follow the loaded end. Returns whether any are left waiting. */
  flushAgent: (agentId: string) => boolean;
  /** A page of the chat's newest history was applied: continues from the end it loaded. */
  historyLoaded: (agentId: string) => void;
  /** Forgets the events of a chat that lost its transcript. Showing it again reads history. */
  discardAgent: (agentId: string) => void;
  /** The chats that have events waiting. */
  agentIds: () => string[];
  dispose: (options?: { flush?: boolean }) => void;
}

export interface CreateAgentStreamReducerQueueInput {
  getSnapshot: (agentId: string) => AgentStreamReducerSnapshot;
  commit: (
    agentId: string,
    result: ProcessAgentStreamEventsOutput,
    appliedEvents: AgentStreamReducerEvent[],
  ) => void;
  recoverGap: (agentId: string, missingAfter: { epoch: string; endSeq: number }) => void;
  scheduleFlush: (callback: () => void) => number;
  cancelFlush: (id: number) => void;
}

type LiveEventPosition = Pick<AgentStreamReducerEvent, "event" | "seq" | "epoch">;

/** Turn and permission events write no rows, so they have no place to miss. */
function hasTimelinePosition<T extends LiveEventPosition>(
  input: T,
): input is T & { seq: number; epoch: string } {
  const writesRow = input.event.type === "timeline" || input.event.type === "rewind";
  return writesRow && input.seq !== undefined && input.epoch !== undefined;
}

/** The one place that decides whether a live event applies, was applied before, or has to wait. */
function placeLiveEvent(
  input: LiveEventPosition & {
    currentCursor: TimelineCursor | undefined;
    history: LoadedHistoryState;
  },
): LiveEventPlacement {
  if (!hasTimelinePosition(input)) return { kind: "next", cursor: null };
  const { seq, epoch, currentCursor, history } = input;

  const ahead: LiveEventPlacement = {
    kind: "ahead",
    after: { epoch: currentCursor?.epoch ?? epoch, endSeq: currentCursor?.endSeq ?? 0 },
  };
  if (history === "unplaced") return ahead;
  const first: TimelineCursor = { epoch, startSeq: seq, endSeq: seq };
  switch (classifySessionTimelineSeq({ cursor: currentCursor ?? null, epoch, seq })) {
    case "init":
      return { kind: "next", cursor: first };
    case "accept":
      return { kind: "next", cursor: { ...first, ...currentCursor, endSeq: seq } };
    case "drop_stale":
      return { kind: "loaded" };
    case "drop_epoch":
      // The first row of a new epoch replaces a current chat. One still catching up has a page
      // coming. A later row means a rewind or replacement this client did not observe: the daemon
      // answers a read from the old epoch with a reset tail, which installs current history.
      if (history !== "current" || seq !== 1) return ahead;
      return { kind: "next", cursor: first, startsNewHistory: true };
    case "gap":
      return ahead;
  }
}

function unchangedByEvent(input: ProcessAgentStreamEventInput): ProcessAgentStreamEventOutput {
  return {
    tail: input.currentTail,
    head: input.currentHead,
    changedTail: false,
    changedHead: false,
    cursor: null,
    cursorChanged: false,
    acknowledgedClientMessageIds: [],
    sideEffects: [],
  };
}

function applyRewind(
  input: ProcessAgentStreamEventInput & { event: TimelineRewindEvent },
  cursor: TimelineCursor | null,
): ProcessAgentStreamEventOutput {
  const { event, seq, epoch, currentTail, currentHead } = input;
  if (seq === undefined || epoch === undefined) return unchangedByEvent(input);
  const retired = retireRewoundStreamItems({
    tail: currentTail,
    head: currentHead,
    epoch,
    retirement: { seq, retireFromSeq: event.retireFromSeq },
  });
  return {
    ...unchangedByEvent(input),
    ...retired,
    changedTail: retired.tail !== currentTail,
    changedHead: retired.head !== currentHead,
    cursor,
    cursorChanged: cursor !== null,
  };
}

/** A start without a full position cannot be matched, so the row is inferred. */
function readLivePosition(input: ProcessAgentStreamEventInput): StreamEventPosition {
  const { event, seq, seqStart, epoch } = input;
  if (event.type !== "timeline" || seq === undefined || epoch === undefined) return {};
  if (seqStart === undefined) return { timelineCursor: { epoch, seq, anchorSeq: seq } };
  return { timelineCursor: { epoch, seq, anchorSeq: seqStart }, anchored: true };
}

/** For a caller that keeps no queue: an event ahead of the loaded rows is dropped and asked for. */
export function processAgentStreamEvent(
  input: ProcessAgentStreamEventInput,
): ProcessAgentStreamEventOutput {
  if (input.hasAuthoritativeBaseline === false) {
    return applyPlacedEvent(input, { kind: "next", cursor: null });
  }
  const placement = placeLiveEvent({ ...input, history: "current" });
  if (placement.kind === "ahead") {
    const catchUp = { type: "catch_up" as const, cursor: placement.after };
    return { ...unchangedByEvent(input), sideEffects: [catchUp] };
  }
  return applyPlacedEvent(input, placement);
}

function applyPlacedEvent(
  input: ProcessAgentStreamEventInput,
  placement: Exclude<LiveEventPlacement, { kind: "ahead" }>,
): ProcessAgentStreamEventOutput {
  if (placement.kind === "loaded") return unchangedByEvent(input);
  const event = input.event;
  if (event.type === "rewind") return applyRewind({ ...input, event }, placement.cursor);
  const {
    seq,
    epoch,
    currentTail,
    currentHead,
    currentCursor,
    timestamp,
    hasAuthoritativeBaseline = true,
  } = input;

  const position = readLivePosition(input);
  // ------------------------------------------------------------------
  // Apply stream event to tail/head
  // ------------------------------------------------------------------
  let streamResult: ReturnType<typeof applyStreamEvent>;
  if (!hasAuthoritativeBaseline) {
    if (event.type === "timeline" && event.item.type === "user_message") {
      streamResult = applyStreamEvent({
        tail: currentTail,
        head: currentHead,
        event,
        timestamp,
        source: "live",
        ...position,
        unmatchedUserMessageInsert: "head",
      });
    } else {
      // Before history arrives, the overlay is one ordered stream. Reducing it
      // directly keeps consecutive reasoning chunks in the same row.
      const overlay = reduceStreamUpdate(currentHead, event, timestamp, {
        source: "live",
        ...position,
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
      tail: placement.startsNewHistory ? [] : currentTail,
      head: placement.startsNewHistory ? [] : currentHead,
      event,
      timestamp,
      source: "live",
      ...position,
      contiguousFromSeq: currentCursor?.startSeq,
      isSeqLoaded: (anchorSeq) =>
        currentCursor?.epoch !== epoch || isSeqLoaded(currentCursor, anchorSeq),
    });
  }
  const { tail, head, changedTail, changedHead } = streamResult;
  const { cursor: nextTimelineCursor, cursorChanged } = advanceLiveActiveSegmentCursor({
    event,
    seq,
    epoch,
    nextCursor: placement.cursor,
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
    ...(event.type === "timeline" && event.item.type === "todo"
      ? { taskSnapshot: event.item.items }
      : {}),
    sideEffects: [],
  };
}

/** Applies events in order until one is ahead of the loaded history. */
export function processAgentStreamEvents(
  input: ProcessAgentStreamEventsInput,
): ProcessAgentStreamEventsOutput {
  const { history = "current" } = input;
  let tail = input.currentTail;
  let head = input.currentHead;
  let cursor = input.currentCursor;
  let changedTail = false;
  let changedHead = false;
  let cursorChanged = false;
  let taskSnapshot: TodoEntry[] | undefined;
  let waiting: AgentStreamReducerEvent[] = [];
  let missingAfter: TimelineEnd | null = null;
  const acknowledgedClientMessageIds = new Set<string>();

  for (const [index, reducerEvent] of input.events.entries()) {
    const placement = placeLiveEvent({ ...reducerEvent, currentCursor: cursor, history });
    if (placement.kind === "ahead") {
      waiting = input.events.slice(index);
      // A chat still catching up is already owed the rows in between.
      if (history === "current") missingAfter = placement.after;
      break;
    }
    const result = applyPlacedEvent(
      { ...reducerEvent, currentTail: tail, currentHead: head, currentCursor: cursor },
      placement,
    );

    tail = result.tail;
    head = result.head;
    changedTail = changedTail || result.changedTail;
    changedHead = changedHead || result.changedHead;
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
    waiting,
    missingAfter,
  };
}

/**
 * A chat whose history cannot be read keeps receiving events. Past this many it keeps only the
 * newest row: that row is still ahead of the loaded end, so the ones before it are read again.
 */
export const MAX_WAITING_STREAM_EVENTS = 5_000;

interface AgentEventQueue {
  events: AgentStreamReducerEvent[];
  /** The loaded end whose following rows were already asked for. */
  askedAfter: TimelineEnd | null;
}

export function createAgentStreamReducerQueue(
  input: CreateAgentStreamReducerQueueInput,
): AgentStreamReducerQueue {
  const queues = new Map<string, AgentEventQueue>();
  let scheduledFlushId: number | null = null;

  const cancelScheduledFlush = () => {
    if (scheduledFlushId === null) {
      return;
    }
    input.cancelFlush(scheduledFlushId);
    scheduledFlushId = null;
  };

  const forgetQueue = (agentId: string) => {
    queues.delete(agentId);
    if (queues.size === 0) {
      cancelScheduledFlush();
    }
  };

  /** Returns the loaded end after which rows are missing, if the waiting events prove any are. */
  const applyFollowingEvents = (agentId: string, queue: AgentEventQueue): TimelineEnd | null => {
    const { events } = queue;
    if (events.length === 0) return null;
    const result = processAgentStreamEvents({ events, ...input.getSnapshot(agentId) });
    queue.events = result.waiting;
    if (result.waiting.length === 0) forgetQueue(agentId);

    const applied = events.slice(0, events.length - result.waiting.length);
    if (applied.length > 0) input.commit(agentId, result, applied);
    return result.missingAfter;
  };

  const askOnce = (agentId: string, queue: AgentEventQueue, missingAfter: TimelineEnd | null) => {
    if (!missingAfter || isSameEnd(queue.askedAfter, missingAfter)) return;
    queue.askedAfter = missingAfter;
    input.recoverGap(agentId, missingAfter);
  };

  const flushAgent = (agentId: string) => {
    const queue = queues.get(agentId);
    if (!queue) return false;
    askOnce(agentId, queue, applyFollowingEvents(agentId, queue));
    return queues.has(agentId);
  };

  const historyLoaded = (agentId: string) => {
    const queue = queues.get(agentId);
    if (!queue) return;
    let missingAfter = applyFollowingEvents(agentId, queue);
    // The daemon was asked for the rows after this end and has none, so nothing leads to the event.
    while (missingAfter && isSameEnd(queue.askedAfter, missingAfter)) {
      queue.events = queue.events.slice(1);
      if (queue.events.length === 0) forgetQueue(agentId);
      missingAfter = applyFollowingEvents(agentId, queue);
    }
    askOnce(agentId, queue, missingAfter);
  };

  const dropWaitingEvents = (agentId: string, queue: AgentEventQueue) => {
    flushAgent(agentId);
    if (queue.events.length <= MAX_WAITING_STREAM_EVENTS) return;
    const newestRow = queue.events.findLast(hasTimelinePosition);
    queue.events = newestRow ? [newestRow] : [];
  };

  const flush = () => {
    const agentIds = Array.from(queues.keys());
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
      const queue = queues.get(agentId);
      if (queue) {
        queue.events.push(event);
        if (queue.events.length > MAX_WAITING_STREAM_EVENTS) dropWaitingEvents(agentId, queue);
      } else {
        queues.set(agentId, { events: [event], askedAfter: null });
      }
      scheduleFlush();
    },
    flush,
    flushAgent,
    historyLoaded,
    discardAgent: forgetQueue,
    agentIds: () => [...queues.keys()],
    dispose(options) {
      cancelScheduledFlush();
      if (options?.flush) {
        flush();
      }
      queues.clear();
    },
  };
}

function isSameEnd(left: TimelineEnd | null, right: TimelineEnd): boolean {
  return left?.epoch === right.epoch && left.endSeq === right.endSeq;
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

function deriveLoadedHistoryState(input: {
  timeline: AgentTimelineState;
  currentTail: StreamItem[];
  currentHead: StreamItem[];
  currentCursor: TimelineCursor | undefined;
}): LoadedHistoryState {
  const { timeline, currentTail, currentHead, currentCursor } = input;
  if (timeline.status === "synced") {
    return timeline.newer === "available" ? "catching-up" : "current";
  }
  if (currentCursor) return "catching-up";
  // A new chat can already show the prompt it was created with. The daemon's first row follows it.
  const isEmpty = currentTail.every(isAwaitingDaemonRow) && currentHead.every(isAwaitingDaemonRow);
  return isEmpty ? "catching-up" : "unplaced";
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
      const currentTail = timeline.status === "cold" ? [] : timeline.items;
      const currentHead = session?.agentStreamHead.get(agentId) ?? [];
      const currentCursor = timeline.range ?? undefined;
      return {
        currentTail,
        currentHead,
        currentCursor,
        history: deriveLoadedHistoryState({ timeline, currentTail, currentHead, currentCursor }),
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
    recoverGap: recoverTimelineGap,
    scheduleFlush: scheduleAgentStreamReducerFlush,
    cancelFlush: cancelAgentStreamReducerFlush,
  });
}
