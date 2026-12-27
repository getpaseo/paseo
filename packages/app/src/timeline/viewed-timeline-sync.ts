import {
  planTimelineCatchUpAfter,
  planTimelineCatchUpPastApplied,
  planTimelineResumeFetch,
  type ProjectedTimelineForwardFetchPlan,
} from "./timeline-sync-plan";
import type { CachedTimeline } from "@/runtime/replica-cache";
import { trimCachedTimelineTail } from "@/runtime/replica-cache/trim-timeline-tail";
import {
  selectAgentTimelineState,
  selectAgentUnsettledTurn,
  selectSyncedTimelineEnd,
  useSessionStore,
  type AgentTimelineCursorState,
  type AgentTimelineState,
  type SessionState,
} from "@/stores/session-store";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import { isDaemonConnectionLostError } from "@/utils/daemon-connection-error";
import type { AgentSnapshotPayload, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import {
  getSendingClientMessageIds,
  hasActiveMessageSubmission,
} from "@/composer/submission/model";
import { hiddenTimelineRetentionLimit } from "@/constants/resource-budget";
import {
  getInitDeferred,
  getInitKey,
  rejectInitDeferred,
  resolveInitDeferred,
} from "@/utils/agent-initialization";
import {
  createSessionAgentStreamReducerQueue,
  deriveAgentStreamTurnLiveness,
  type AgentStreamReducerEvent,
  type ProcessTimelineResponseOutput,
  processTimelineResponse,
} from "./session-stream-reducers";
import { isTimelineResumeSnapshotAuthoritative } from "./timeline-sync-plan";
import type { AfterPaintScheduler } from "@/utils/after-paint-scheduler";
import { flushHeadToTail, replaceWithCanonicalStream } from "@/types/stream";
import type { TurnLivenessTransition } from "./turn-liveness";

export interface TimelineReplicaStorage {
  readTimeline(serverId: string, agentId: string): Promise<CachedTimeline | undefined>;
  readTimelineSync?(serverId: string, agentId: string): CachedTimeline | null | undefined;
  commitTimeline(serverId: string, agentId: string, timeline: CachedTimeline): void;
}

function applyCachedTimeline(input: {
  serverId: string;
  agentId: string;
  stored: CachedTimeline;
  beforeTimeline: AgentTimelineState;
  isTurnSettled: () => boolean;
}): CachedTimeline | undefined {
  const session = useSessionStore.getState().sessions[input.serverId];
  const currentTimeline = selectAgentTimelineState(session, input.agentId);
  const currentHead = session?.agentStreamHead.get(input.agentId);
  if (currentTimeline.status === "synced") return undefined;
  // What the chat already loaded, live rows included, is at least as new as its saved copy.
  if (currentTimeline.range) return input.stored;
  if (!input.stored.range) {
    if (input.beforeTimeline.status === "painted") {
      return currentTimeline.status === "painted" &&
        currentTimeline.items === input.beforeTimeline.items
        ? input.stored
        : undefined;
    }
    if (currentTimeline.status !== "cold") return undefined;
  }
  const liveItems =
    currentTimeline.status === "painted"
      ? [...currentTimeline.items, ...(currentHead ?? [])]
      : (currentHead ?? []);
  const replacement = replaceWithCanonicalStream({
    canonical: input.stored.items,
    previousTail: [],
    previousHead: liveItems,
    sendingClientMessageIds: getSendingClientMessageIds(
      session?.messageSubmissions.get(input.agentId),
    ),
    preserveContinuity: true,
    // Display-only rows claim no coverage over the live head.
    canonicalCoverage: input.stored.range ?? {
      epoch: liveItems.find((item) => item.timelineCursor)?.timelineCursor?.epoch ?? "",
      endSeq: null,
    },
  });
  useSessionStore.getState().applyAgentTimelineResponseState(input.serverId, input.agentId, {
    items: replacement.tail,
    head: replacement.head,
    range: input.stored.range,
    older: input.stored.hasOlder ? "available" : "none",
    newer: false,
    synchronized: false,
    acknowledgedClientMessageIds: replacement.acknowledgedClientMessageIds,
    unsettledTurn: input.isTurnSettled() ? undefined : input.stored.unsettledTurn,
  });
  return input.stored;
}

async function prepareCachedTimeline(input: {
  serverId: string;
  agentId: string;
  storage: TimelineReplicaStorage;
  prepareAgent: (agentId: string) => Promise<void>;
  isTurnSettled: () => boolean;
}): Promise<CachedTimeline | undefined> {
  const before = useSessionStore.getState().sessions[input.serverId];
  const beforeTimeline = selectAgentTimelineState(before, input.agentId);
  if (beforeTimeline.status === "synced") return undefined;
  const [stored] = await Promise.all([
    input.storage.readTimeline(input.serverId, input.agentId),
    input.prepareAgent(input.agentId),
  ]);
  if (!stored) return undefined;
  return applyCachedTimeline({
    serverId: input.serverId,
    agentId: input.agentId,
    stored,
    beforeTimeline,
    isTurnSettled: input.isTurnSettled,
  });
}

export interface TimelinePreparation {
  /** A synchronous read proved there is no history to restore: none painted, none stored. */
  readonly withoutHistory: boolean;
  /** Settles once cached history and the agent's cached rows are restored. */
  readonly done: Promise<void>;
}

export const RETAINED_EVICTED_TAIL_ITEMS = 20;
export const MAX_RETAINED_TAILS = 24;

export interface TimelineReleaseOptions {
  /** Lightweight tail retained in memory across eviction so revisits skip disk reads. */
  retainTail?: CachedTimeline;
  /** True when `retainTail` dropped older items relative to what durable storage already holds. */
  trimmed?: boolean;
}

export interface TimelineReplica {
  prepare(agentId: string): TimelinePreparation;
  readCursor(agentId: string): { epoch: string; endSeq: number } | undefined;
  timelineUpdated(agentId: string): void;
  catchUpOwed(agentId: string): void;
  catchUpSettled(agentId: string): void;
  /** Forgets a released chat's cached range, optionally keeping a lightweight eviction tail. */
  release(agentId: string, options?: TimelineReleaseOptions): void;
  /** Drops retained eviction tails matching a predicate (e.g., archived or deleted chats). */
  pruneRetainedTails?(shouldDrop: (agentId: string) => boolean): void;
  /** Drops all retained eviction tails (e.g., when disposing the timeline owner). */
  clearRetainedTails?(): void;
}

interface RetainedEvictionTail {
  readonly tail: CachedTimeline;
  readonly trimmed: boolean;
}

interface TrimmedRestorationGuard {
  readonly epoch: string | null;
  readonly endSeq: number | null;
  readonly lastItemId: string | null;
}

class TimelineReplicaOwner implements TimelineReplica {
  private readonly cachedRanges = new Map<string, AgentTimelineCursorState>();
  private readonly retainedTails = new Map<string, RetainedEvictionTail>();
  // Chats currently in sessionStore from a trimmed eviction tail. Skipping storage writes while
  // the in-memory view is still an unchanged or older-only subset of that tail keeps `"current"`
  // freshness checks and partial backward pagination from truncating the fuller SQLite row.
  private readonly trimmedRestorations = new Map<string, TrimmedRestorationGuard>();
  private readonly preparations = new Map<string, TimelinePreparation>();
  // A cache read in flight still carries the turn as it was saved. Once the catch-up has
  // settled, that turn must not come back with the cached messages.
  private readonly settledDuringPreparation = new Set<string>();

  constructor(
    private readonly serverId: string,
    private readonly storage: TimelineReplicaStorage,
    private readonly prepareAgent: (agentId: string) => Promise<void>,
  ) {}

  prepare(agentId: string): TimelinePreparation {
    const existing = this.preparations.get(agentId);
    if (existing) return existing;
    const before = useSessionStore.getState().sessions[this.serverId];
    const beforeTimeline = selectAgentTimelineState(before, agentId);
    // A route and the visible-chat owner can both prepare before catch-up finishes.
    // Repainting that same cache would treat its history as a live head.
    if (beforeTimeline.status !== "cold" && this.cachedRanges.has(agentId)) {
      return { withoutHistory: false, done: Promise.resolve() };
    }
    if (beforeTimeline.status !== "synced") {
      const retained = this.retainedTails.get(agentId);
      if (retained !== undefined) {
        this.retainedTails.delete(agentId);
        let applied: CachedTimeline | undefined;
        try {
          applied = this.completeRestoration(agentId, () =>
            applyCachedTimeline({
              serverId: this.serverId,
              agentId,
              stored: retained.tail,
              beforeTimeline,
              isTurnSettled: () => this.settledDuringPreparation.has(agentId),
            }),
          );
        } catch (error) {
          return { withoutHistory: false, done: Promise.reject(error) };
        }
        if (applied && retained.trimmed) {
          this.trimmedRestorations.set(agentId, {
            epoch: applied.range?.epoch ?? null,
            endSeq: applied.range?.endSeq ?? null,
            lastItemId: applied.items.at(-1)?.id ?? null,
          });
        } else {
          this.trimmedRestorations.delete(agentId);
        }
        return this.trackPreparation(agentId, {
          withoutHistory: false,
          work: () => this.prepareAgent(agentId),
        });
      }
      const stored = this.storage.readTimelineSync?.(this.serverId, agentId);
      // `undefined` means only an asynchronous read can tell.
      if (stored !== undefined) {
        this.trimmedRestorations.delete(agentId);
        try {
          this.completeRestoration(agentId, () =>
            stored
              ? applyCachedTimeline({
                  serverId: this.serverId,
                  agentId,
                  stored,
                  beforeTimeline,
                  isTurnSettled: () => this.settledDuringPreparation.has(agentId),
                })
              : undefined,
          );
        } catch (error) {
          return { withoutHistory: false, done: Promise.reject(error) };
        }
        return this.trackPreparation(agentId, {
          withoutHistory: stored === null && beforeTimeline.status === "cold",
          work: () => this.prepareAgent(agentId),
        });
      }
    }
    return this.trackPreparation(agentId, {
      withoutHistory: false,
      work: () => this.load(agentId),
    });
  }

  private publishRestoredRange(agentId: string, stored: CachedTimeline | undefined): void {
    if (stored?.range) {
      this.cachedRanges.set(agentId, stored.range);
    }
  }

  private completeRestoration(
    agentId: string,
    apply: () => CachedTimeline | undefined,
  ): CachedTimeline | undefined {
    let applied: CachedTimeline | undefined;
    try {
      applied = apply();
    } finally {
      useSessionStore.getState().markCachedTimelineRestored(this.serverId, agentId);
    }
    this.publishRestoredRange(agentId, applied);
    return applied;
  }

  private trackPreparation(
    agentId: string,
    input: { withoutHistory: boolean; work: () => Promise<void> },
  ): TimelinePreparation {
    const done: Promise<void> = (async () => {
      await input.work();
    })().finally(() => {
      if (this.preparations.get(agentId)?.done === done) {
        this.preparations.delete(agentId);
        this.settledDuringPreparation.delete(agentId);
      }
    });
    const preparation = { withoutHistory: input.withoutHistory, done };
    this.preparations.set(agentId, preparation);
    return preparation;
  }

  private async load(agentId: string): Promise<void> {
    this.trimmedRestorations.delete(agentId);
    const stored = await prepareCachedTimeline({
      serverId: this.serverId,
      agentId,
      storage: this.storage,
      prepareAgent: this.prepareAgent,
      isTurnSettled: () => this.settledDuringPreparation.has(agentId),
    }).finally(() => useSessionStore.getState().markCachedTimelineRestored(this.serverId, agentId));
    this.publishRestoredRange(agentId, stored);
  }

  readCursor(agentId: string): { epoch: string; endSeq: number } | undefined {
    const range = this.cachedRanges.get(agentId);
    return range ? { epoch: range.epoch, endSeq: range.endSeq } : undefined;
  }

  timelineUpdated(agentId: string): void {
    const session = useSessionStore.getState().sessions[this.serverId];
    const timeline = selectAgentTimelineState(session, agentId);
    if (timeline.status === "cold") return;
    if (timeline.status === "synced") this.cachedRanges.delete(agentId);
    const items = [...timeline.items, ...(session?.agentStreamHead.get(agentId) ?? [])];
    const hasOlder = timeline.older === "available";
    const trimmed = this.trimmedRestorations.get(agentId);
    if (trimmed) {
      const stillTrimmedSubset =
        hasOlder &&
        (timeline.range?.epoch ?? null) === trimmed.epoch &&
        (timeline.range?.endSeq ?? null) === trimmed.endSeq &&
        (items.at(-1)?.id ?? null) === trimmed.lastItemId;
      if (stillTrimmedSubset) return;
      this.trimmedRestorations.delete(agentId);
    }
    this.storage.commitTimeline(this.serverId, agentId, {
      agentId,
      items,
      range: timeline.range,
      hasOlder,
      unsettledTurn: selectAgentUnsettledTurn(session, agentId),
    });
  }

  catchUpOwed(agentId: string): void {
    this.settledDuringPreparation.delete(agentId);
    const store = useSessionStore.getState();
    const openTurn = selectAgentUnsettledTurn(store.sessions[this.serverId], agentId);
    if (openTurn) store.setAgentTimelineUnsettledTurn(this.serverId, agentId, openTurn);
  }

  catchUpSettled(agentId: string): void {
    if (this.preparations.has(agentId)) this.settledDuringPreparation.add(agentId);
    useSessionStore.getState().setAgentTimelineUnsettledTurn(this.serverId, agentId, null);
  }

  release(agentId: string, options?: TimelineReleaseOptions): void {
    const wasTrimmed = this.trimmedRestorations.delete(agentId);
    this.cachedRanges.delete(agentId);
    this.retainedTails.delete(agentId);
    if (options?.retainTail) {
      this.retainedTails.set(agentId, {
        tail: options.retainTail,
        trimmed: Boolean(options.trimmed) || wasTrimmed,
      });
      while (this.retainedTails.size > MAX_RETAINED_TAILS) {
        const oldest = this.retainedTails.keys().next().value;
        if (oldest === undefined) break;
        this.retainedTails.delete(oldest);
      }
    }
  }

  pruneRetainedTails(shouldDrop: (agentId: string) => boolean): void {
    for (const agentId of this.retainedTails.keys()) {
      if (shouldDrop(agentId)) {
        this.retainedTails.delete(agentId);
        this.trimmedRestorations.delete(agentId);
      }
    }
  }

  clearRetainedTails(): void {
    this.retainedTails.clear();
    this.trimmedRestorations.clear();
  }
}

export function createTimelineReplica(input: {
  serverId: string;
  storage: TimelineReplicaStorage;
  prepareAgent: (agentId: string) => Promise<void>;
}): TimelineReplica {
  return new TimelineReplicaOwner(input.serverId, input.storage, input.prepareAgent);
}

export type TimelineSettledOutcome = Exclude<TimelineResponseOutcome, "stale">;

export interface TimelinePageResult {
  hasNewer: boolean;
  endCursor: { epoch: string; seq: number } | null;
  outcome: TimelineSettledOutcome;
}

export interface TimelineResponseApplyOptions {
  /**
   * Discard an overflowing `after` page instead of committing it, returning `"overflow"` so the
   * caller immediately supersedes it with a fresh tail fetch.
   */
  discardOnOverflow?: boolean;
}

export type TimelineResponsePayload = Extract<
  SessionOutboundMessage,
  { type: "fetch_agent_timeline_response" }
>["payload"];

export function consumeForcedTimelineTailReplacement(
  payload: TimelineResponsePayload,
  replacements: Set<string>,
): TimelineResponsePayload {
  if (payload.direction !== "tail") return payload;
  if (!replacements.delete(payload.agentId)) return payload;
  return { ...payload, reset: true };
}

function clearAgentInitializingFlag(serverId: string, agentId: string): void {
  useSessionStore.getState().setInitializingAgents(serverId, (previous) => {
    if (previous.get(agentId) !== true) return previous;
    const next = new Map(previous);
    next.set(agentId, false);
    return next;
  });
}

function commitProcessedTimeline(input: {
  serverId: string;
  payload: TimelineResponsePayload;
  result: ProcessTimelineResponseOutput;
  timeline: AgentTimelineState;
  currentCursor: AgentTimelineCursorState | undefined;
  synchronized: boolean;
}): boolean {
  const { serverId, payload, result, timeline, currentCursor, synchronized } = input;
  const agentId = payload.agentId;
  const store = useSessionStore.getState();
  if (result.commit !== "discard") {
    const latestRewindSeq = Math.max(...(payload.retirements ?? []).map(({ seq }) => seq));
    if (Number.isFinite(latestRewindSeq)) {
      store.recordAgentTimelineRewind(serverId, agentId, {
        epoch: payload.epoch,
        seq: latestRewindSeq,
      });
    }
    return store.applyAgentTimelineResponseState(serverId, agentId, {
      items: result.tail,
      head: result.head,
      range: result.cursorChanged ? (result.cursor ?? null) : (currentCursor ?? null),
      older: result.older,
      newer:
        payload.direction === "before"
          ? timeline.status === "synced" && timeline.newer === "available"
          : payload.hasNewer,
      synchronized,
      acknowledgedClientMessageIds: result.acknowledgedClientMessageIds,
    });
  }
  // Only a tail page is ever discarded, so its `hasNewer` speaks for the chat.
  return store.applyDiscardedTimelineResponse(serverId, agentId, {
    newer: payload.hasNewer,
    synchronized,
    acknowledgedClientMessageIds: result.acknowledgedClientMessageIds,
  });
}

function finalizeProcessedTimeline(input: {
  serverId: string;
  agentId: string;
  initKey: string;
  result: ProcessTimelineResponseOutput;
  recoverGap: (agentId: string, cursor: { epoch: string; endSeq: number }) => void;
}): void {
  for (const effect of input.result.sideEffects) {
    if (effect.type === "catch_up") input.recoverGap(input.agentId, effect.cursor);
  }
  if (input.result.clearInitializing) {
    clearAgentInitializingFlag(input.serverId, input.agentId);
  }
  if (input.result.initResolution === "resolve") resolveInitDeferred(input.initKey);
}

function settleRecoveredTurn(input: {
  session: SessionState | undefined;
  payload: TimelineResponsePayload;
  result: ProcessTimelineResponseOutput;
  synchronized: boolean;
}): ProcessTimelineResponseOutput {
  const { session, payload, result, synchronized } = input;
  if (!synchronized || result.head.length === 0) return result;

  const agentId = payload.agentId;
  const turn = (session?.agents.get(agentId) ?? session?.agentDetails.get(agentId))?.turn;
  const heldTurn = session?.agentTimelineUnsettledTurn.get(agentId);
  if (turn?.phase !== "idle" || !heldTurn) return result;
  if (result.sideEffects.some(({ type }) => type === "catch_up")) return result;

  // A turn end that happened offline is not a timeline row. Commit the live rows
  // from that turn if the response covers all of them.
  const covered = result.head.every(
    ({ timelineCursor, turnId }) =>
      (turnId ?? null) === heldTurn.turnId &&
      timelineCursor?.epoch === payload.epoch &&
      timelineCursor.seq <= payload.window.maxSeq,
  );
  if (!covered) return result;
  return { ...result, commit: "apply", tail: flushHeadToTail(result.tail, result.head), head: [] };
}

function streamingTurnId(
  session: SessionState | undefined,
  agentId: string,
): string | null | undefined {
  if (!session) return undefined;
  const agent = session.agents.get(agentId) ?? session.agentDetails.get(agentId);
  if (agent?.turn.phase !== "open") return undefined;
  // Permission events update the chat before the next directory snapshot.
  for (const permission of session.pendingPermissions.values()) {
    if (permission.agentId === agentId) return undefined;
  }
  return agent.turn.turnId;
}

function applyAuthoritativeTimelineResponse(input: {
  serverId: string;
  payload: TimelineResponsePayload;
  recoverGap: (agentId: string, cursor: { epoch: string; endSeq: number }) => void;
}): { changed: boolean } {
  const { serverId, payload } = input;
  const agentId = payload.agentId;
  const initKey = getInitKey(serverId, agentId);
  const session = useSessionStore.getState().sessions[serverId];
  const timeline = selectAgentTimelineState(session, agentId);
  const activeInitDeferred = getInitDeferred(initKey);
  const currentCursor = timeline.range ?? undefined;
  const result = processTimelineResponse({
    openTurnId: streamingTurnId(session, agentId),
    payload,
    currentTail: timeline.status === "cold" ? [] : timeline.items,
    currentHead: session?.agentStreamHead.get(agentId) ?? [],
    currentCursor,
    isInitializing: session?.initializingAgents.get(agentId) === true,
    hasActiveInitDeferred: Boolean(activeInitDeferred),
    initRequestDirection: activeInitDeferred?.requestDirection ?? "tail",
    sendingClientMessageIds: getSendingClientMessageIds(session?.messageSubmissions.get(agentId)),
  });

  if (result.error) {
    if (result.clearInitializing) clearAgentInitializingFlag(serverId, agentId);
    if (result.initResolution === "reject") rejectInitDeferred(initKey, new Error(result.error));
    return { changed: false };
  }

  const synchronized = isTimelineResumeSnapshotAuthoritative({
    direction: payload.direction,
    hasNewer: payload.hasNewer,
    error: payload.error,
  });
  const settledResult = settleRecoveredTurn({ session, payload, result, synchronized });
  const changed = commitProcessedTimeline({
    serverId,
    payload,
    result: settledResult,
    timeline,
    currentCursor,
    synchronized,
  });
  finalizeProcessedTimeline({
    serverId,
    agentId,
    initKey,
    result: settledResult,
    recoverGap: input.recoverGap,
  });
  return { changed };
}

/**
 * Measured on a dev daemon: set_subscription answers in a mean of 1.4 ms, p99 per-window max
 * 107 ms, max 227 ms. A check slower than this is slow enough to say so on screen.
 */
export const FRESHNESS_CHECK_QUIET_MS = 500;

export type TimelineFreshness = "current" | "behind";

/** The empty after page the daemon would have returned for a cursor already at the head. */
function buildCurrentTimelinePage(
  agentId: string,
  cursor: { epoch: string; endSeq: number },
): TimelineResponsePayload {
  return {
    requestId: "",
    agentId,
    agent: null,
    direction: "after",
    projection: "projected",
    epoch: cursor.epoch,
    reset: false,
    staleCursor: false,
    gap: false,
    window: { minSeq: 0, maxSeq: cursor.endSeq, nextSeq: cursor.endSeq + 1 },
    startCursor: null,
    endCursor: null,
    hasOlder: false,
    hasNewer: false,
    entries: [],
    error: null,
  };
}

export interface ViewedTimelineSyncPorts {
  /** A chat prepared without history need not wait for `done` before it fetches. */
  prepare(agentId: string): TimelinePreparation;
  /**
   * Whether the agent left the active list: it, or its workspace, is archived. A hidden chat
   * of an archived agent leaves the opened chats, so showing it again reads it afresh.
   */
  isArchived(agentId: string): boolean;
  /** Whether the transcript is still needed while hidden: a mounted view or an unsent message. */
  isInUse(agentId: string): boolean;
  /** How many hidden chats that nothing is using keep their transcript. */
  hiddenTimelineLimit: number;
  /**
   * Chats whose transcript was already in memory, least recently shown first. They count against
   * the hidden limit.
   */
  residentAgentIds: readonly string[];
  /** Any publication can end a chat's residency. The owner then drops that chat's transcript. */
  onMembershipPublished(): void;
  replaceDemandedAgentIds(agentIds: string[]): void;
  /** Whether the daemon answers with each cursor's freshness in the subscribe response. */
  canCheckFreshness(): boolean;
  observe(
    agentIds: string[],
    cursors?: Record<string, { epoch: string; seq: number }>,
  ): {
    ready: Promise<{
      timelines?: Record<string, TimelineFreshness>;
      agents?: Record<string, AgentSnapshotPayload>;
    } | void>;
    release(): Promise<void>;
  };
  /** The daemon confirmed the cached timeline is at its head, as a zero-row after page would. */
  applyCurrentTimeline(agentId: string): void;
  readCursor(agentId: string): { epoch: string; endSeq: number } | undefined;
  fetchPage(
    agentId: string,
    request: ProjectedTimelineForwardFetchPlan,
    options?: TimelineResponseApplyOptions,
  ): Promise<TimelinePageResult>;
  fetchLatestTail(agentId: string): Promise<void>;
  /** Holds the read that follows an early fetch until the frame showing that fetch is on screen. */
  afterPaint: AfterPaintScheduler;
  /**
   * The sync no longer owes this chat a catch-up: it reached current, or it left the
   * demanded set. Disconnect and backgrounding keep the obligation and do not report here.
   */
  onCatchUpEnded(agentId: string): void;
  /** The chat stopped receiving every row, so a catch-up is owed before it is current again. */
  onCatchUpOwed(agentId: string): void;
  /** The owed catch-up reached current or failed. The chat can take the true turn status. */
  onCatchUpSettled(agentId: string): void;
  /** Applies the live rows that follow the loaded ones. Returns whether any are left waiting. */
  flushStreamAgent(agentId: string): boolean;
  reportError(error: unknown): void;
}

/**
 * Why a freshness check was asked: opening a chat, the socket coming back, or the app
 * returning to the foreground on a socket that stayed connected.
 */
type FreshnessCheckReason = "open" | "reconnect" | "resume";

/**
 * "checking": the daemon has not said whether this chat is current; nothing to report yet.
 * "reattaching": the same question right after a reconnect, so the chat is still not back.
 */
export type ViewedTimelineStatus =
  | "ready"
  | "checking"
  | "reattaching"
  | "pending"
  | "error"
  | "retrying";

export interface ViewedTimelineUiBridge {
  replaceVisibleAgentIds(sourceId: string, agentIds: string[]): void;
  subscribe(listener: () => void): () => void;
  getAgentTimelineStatus(agentId: string): ViewedTimelineStatus;
  getAgentTimelineError(agentId: string): string | null;
  retryVisibleAgentTimeline(agentId: string): void;
}

export interface ViewedTimelineSync extends ViewedTimelineUiBridge {
  /**
   * The agent tabs that currently exist in workspace layout. This only ever *releases*
   * subscriptions: closing a tab drops its chat. It never adds one, because layout is
   * restored from disk at launch and those tabs are chats the user opened days ago.
   */
  replaceOpenTabAgentIds(agentIds: string[]): void;
  setActive(active: boolean): void;
  setConnected(connected: boolean): void;
  recoverGap(agentId: string, cursor: { epoch: string; endSeq: number }): void;
  dispose(): void;
}

/** What the timeline owner needs from membership beyond the UI-facing surface. */
export interface ViewedTimelineMembership extends ViewedTimelineSync {
  /**
   * Whether the chat keeps its transcript and its place in the opened chats. A shown chat does;
   * a hidden one does until it is archived or falls past the hidden limit.
   */
  isResident(agentId: string): boolean;
  /** The chats that keep a transcript, least recently shown first. */
  shownAgentIds(): string[];
  /** Re-reads `isArchived` for the opened chats, after the active list changed. */
  archiveChanged(): void;
}

export type ViewedTimelineOwnerPorts = Omit<
  ViewedTimelineSyncPorts,
  | "prepare"
  | "isArchived"
  | "isInUse"
  | "hiddenTimelineLimit"
  | "residentAgentIds"
  | "onMembershipPublished"
  | "replaceDemandedAgentIds"
  | "onCatchUpEnded"
  | "onCatchUpOwed"
  | "onCatchUpSettled"
  | "flushStreamAgent"
  | "readCursor"
  | "applyCurrentTimeline"
>;

/**
 * `stale`: the page was served before a rewind this client already applied, so it can hold rows
 * that rewind retired. Nothing was applied; request the page again.
 * `discarded`: the chat was released while the page was in flight. Nothing was applied.
 * `overflow`: an overflowing resume `after` page was skipped so the sync loop immediately
 * supersedes it with `fetchLatestTail`. Nothing was applied.
 */
export type TimelineResponseOutcome = "applied" | "stale" | "discarded" | "overflow";

export interface ViewedTimelineOwner extends ViewedTimelineSync {
  applyTimelineResponse(
    payload: TimelineResponsePayload,
    options?: TimelineResponseApplyOptions,
  ): TimelineResponseOutcome;
  /**
   * Accepts one live stream event. Content is coalesced to the next frame; a turn boundary
   * commits the turn's queued content before its liveness changes, so a chat that is current
   * never shows a finished turn without its final reply. In a chat that is behind, content can
   * wait for a page after the turn has ended.
   */
  applyStreamEvent(agentId: string, event: AgentStreamReducerEvent): void;
  flushStreamAgent(agentId: string): void;
}

/**
 * The latest retirement each chat has seen, live or on a page. Tail, older and prompt-jump pages
 * are served from active rows at one moment; one served before that retirement can still hold the
 * rows it retired, and has no retirement to drop them with. Forward pages are sequenced against
 * the loaded end instead, so they are never stale here.
 */
function createRetirementHighWater() {
  const latest = new Map<string, { epoch: string; seq: number }>();
  function note(agentId: string, retirement: { epoch: string; seq: number }): void {
    const current = latest.get(agentId);
    if (current?.epoch === retirement.epoch && current.seq >= retirement.seq) return;
    latest.set(agentId, retirement);
  }
  return {
    note,
    notePage(payload: TimelineResponsePayload): void {
      for (const retirement of payload.retirements ?? []) {
        note(payload.agentId, { epoch: payload.epoch, seq: retirement.seq });
      }
    },
    servedBefore(payload: TimelineResponsePayload): boolean {
      const known = latest.get(payload.agentId);
      return (
        payload.direction !== "after" &&
        known?.epoch === payload.epoch &&
        payload.window.maxSeq < known.seq
      );
    },
  };
}

export function createViewedTimelineOwner(input: {
  serverId: string;
  replica: TimelineReplica;
  replaceDemandedAgentIds: (agentIds: string[]) => void;
  applyTurnLiveness: (agentId: string, transitions: readonly TurnLivenessTransition[]) => void;
  ports: ViewedTimelineOwnerPorts;
}): ViewedTimelineOwner {
  const forcedTailReplacements = new Set<string>();
  const isArchived = (agentId: string) =>
    isAgentArchived(useSessionStore.getState().sessions[input.serverId], agentId);
  const retirements = createRetirementHighWater();
  const readCursor = (agentId: string) =>
    input.replica.readCursor(agentId) ??
    selectSyncedTimelineEnd(useSessionStore.getState().sessions[input.serverId], agentId);
  const initialSession = useSessionStore.getState().sessions[input.serverId];
  const sync = createViewedTimelineSync({
    ...input.ports,
    isArchived,
    isInUse: (agentId) => {
      const session = useSessionStore.getState().sessions[input.serverId];
      if (!session) return false;
      // A send the host has not acknowledged exists only in this transcript.
      return (
        session.mountedAgentTimelines.has(agentId) ||
        hasActiveMessageSubmission(session.messageSubmissions.get(agentId))
      );
    },
    hiddenTimelineLimit: hiddenTimelineRetentionLimit,
    residentAgentIds: initialSession ? selectInheritedTimelineAgentIds(initialSession) : [],
    onMembershipPublished: () => releaseHiddenTimelines(),
    fetchLatestTail: async (agentId) => {
      forcedTailReplacements.add(agentId);
      try {
        await input.ports.fetchLatestTail(agentId);
      } finally {
        forcedTailReplacements.delete(agentId);
      }
    },
    prepare: (agentId) => {
      const preparation = input.replica.prepare(agentId);
      return {
        withoutHistory: preparation.withoutHistory,
        // A cache read that lands after its chat was released paints a chat nobody keeps.
        done: preparation.done
          .then(() => releaseHiddenTimelines())
          .then(() => void streamQueue.flushAgent(agentId)),
      };
    },
    readCursor,
    replaceDemandedAgentIds: input.replaceDemandedAgentIds,
    applyCurrentTimeline: (agentId) => {
      const cursor = readCursor(agentId);
      if (!cursor) return;
      const { changed } = applyAuthoritativeTimelineResponse({
        serverId: input.serverId,
        payload: buildCurrentTimelinePage(agentId, cursor),
        recoverGap: (id, gapCursor) => sync.recoverGap(id, gapCursor),
      });
      if (changed) input.replica.timelineUpdated(agentId);
      streamQueue.historyLoaded(agentId);
    },
    onCatchUpEnded: (agentId) =>
      useCreateFlowStore.getState().clearByAgent({ serverId: input.serverId, agentId }),
    onCatchUpOwed: (agentId) => input.replica.catchUpOwed(agentId),
    onCatchUpSettled: (agentId) => input.replica.catchUpSettled(agentId),
    flushStreamAgent: (agentId) => streamQueue.flushAgent(agentId),
  });
  const streamQueue = createSessionAgentStreamReducerQueue({
    serverId: input.serverId,
    setAgentStreamState: (...args) => useSessionStore.getState().setAgentStreamState(...args),
    setAgentTimelineCursor: (...args) => useSessionStore.getState().setAgentTimelineCursor(...args),
    recoverTimelineGap: (agentId, cursor) => sync.recoverGap(agentId, cursor),
    onCommitted: (agentId) => input.replica.timelineUpdated(agentId),
  });
  const releaseHiddenTimelines = () => {
    input.replica.pruneRetainedTails?.(isArchived);
    const session = useSessionStore.getState().sessions[input.serverId];
    if (!session) return;
    // A chat whose first rows all wait has nothing in the store yet.
    const held = new Set([...selectResidentTimelineAgentIds(session), ...streamQueue.agentIds()]);
    for (const agentId of held) {
      if (sync.isResident(agentId)) continue;
      streamQueue.flushAgent(agentId);
      streamQueue.discardAgent(agentId);
      let releaseOptions: TimelineReleaseOptions | undefined;
      if (!isArchived(agentId)) {
        const currentSession = useSessionStore.getState().sessions[input.serverId];
        const timeline = selectAgentTimelineState(currentSession, agentId);
        if (timeline.status !== "cold") {
          const allItems = [
            ...timeline.items,
            ...(currentSession?.agentStreamHead.get(agentId) ?? []),
          ];
          if (allItems.length > 0) {
            const retainTail = trimCachedTimelineTail(
              {
                agentId,
                items: allItems,
                range: timeline.range,
                hasOlder: timeline.older === "available",
                unsettledTurn: selectAgentUnsettledTurn(currentSession, agentId),
              },
              RETAINED_EVICTED_TAIL_ITEMS,
            );
            releaseOptions = {
              retainTail,
              trimmed: retainTail.items.length < allItems.length,
            };
          }
        }
      }
      input.replica.release(agentId, releaseOptions);
      useSessionStore.getState().releaseAgentTimeline(input.serverId, agentId);
    }
  };
  // Archiving an agent or its workspace reaches this host as the agent leaving the active list.
  let observedSession = useSessionStore.getState().sessions[input.serverId];
  const stopObservingArchive = useSessionStore.subscribe((state) => {
    const session = state.sessions[input.serverId];
    const changed =
      session?.agents !== observedSession?.agents ||
      session?.agentDetails !== observedSession?.agentDetails ||
      session?.hasHydratedAgents !== observedSession?.hasHydratedAgents ||
      session?.workspaces !== observedSession?.workspaces ||
      session?.hasHydratedWorkspaces !== observedSession?.hasHydratedWorkspaces;
    observedSession = session;
    if (changed) sync.archiveChanged();
  });
  return {
    ...sync,
    applyTimelineResponse(receivedPayload, options) {
      // A read that answers after its chat was released must not bring it back.
      if (!sync.isResident(receivedPayload.agentId)) return "discarded";
      // A page is judged against the loaded end, so queued rows that follow it go first. A page
      // starting right after one would otherwise read as a gap and replace the rows shown.
      streamQueue.flushAgent(receivedPayload.agentId);
      if (retirements.servedBefore(receivedPayload)) return "stale";
      retirements.notePage(receivedPayload);
      // An overflowing resume after-page is immediately superseded by fetchLatestTail.
      // Signaling "overflow" keeps the cached timeline stable until the authoritative tail lands.
      if (
        options?.discardOnOverflow &&
        receivedPayload.direction === "after" &&
        receivedPayload.hasNewer &&
        receivedPayload.endCursor !== null &&
        !receivedPayload.error
      ) {
        return "overflow";
      }
      const payload = consumeForcedTimelineTailReplacement(receivedPayload, forcedTailReplacements);
      const { changed } = applyAuthoritativeTimelineResponse({
        serverId: input.serverId,
        payload,
        recoverGap: (agentId, cursor) => sync.recoverGap(agentId, cursor),
      });
      if (changed) input.replica.timelineUpdated(payload.agentId);
      if (payload.direction !== "before" && !payload.error) {
        streamQueue.historyLoaded(payload.agentId);
      }
      return "applied";
    },
    applyStreamEvent(agentId, event) {
      if (!sync.isResident(agentId)) return;
      if (event.event.type === "rewind" && event.epoch !== undefined && event.seq !== undefined) {
        retirements.note(agentId, { epoch: event.epoch, seq: event.seq });
      }
      streamQueue.enqueue(agentId, event);
      const turnLiveness = deriveAgentStreamTurnLiveness([event]);
      if (turnLiveness.length === 0 && !isImmediateCommitStreamEvent(event.event)) return;
      streamQueue.flushAgent(agentId);
      if (turnLiveness.length > 0) {
        input.applyTurnLiveness(agentId, turnLiveness);
      }
      input.replica.timelineUpdated(agentId);
    },
    flushStreamAgent(agentId) {
      streamQueue.flushAgent(agentId);
    },
    dispose() {
      // The next owner over this session, as after a connection switch, releases in this order.
      useSessionStore.getState().rememberShownAgentTimelines(input.serverId, sync.shownAgentIds());
      stopObservingArchive();
      streamQueue.dispose({ flush: true });
      input.replica.clearRetainedTails?.();
      sync.dispose();
    },
  };
}

/**
 * Queued-message handoff events commit synchronously so timeline insertion lands in the same
 * render frame as queue-tray collapse rather than waiting for the next animation frame.
 */
function isImmediateCommitStreamEvent(event: AgentStreamReducerEvent["event"]): boolean {
  if (event.type !== "timeline") return false;
  if (event.item.type === "user_message" || event.item.type === "provider_switch") return true;
  if (event.item.type === "tool_call") {
    return (
      event.item.callId.startsWith("paseo-agent-message:") ||
      event.item.callId.startsWith("paseo-change-request:")
    );
  }
  return false;
}

/**
 * An agent is archived once the hydrated active list lacks it, its row carries an archive
 * timestamp, or the hydrated workspace list lacks its workspace. Workspace archive can leave
 * an agent row without a timestamp. Until a list hydrates, it rules nothing out.
 */
function isAgentArchived(session: SessionState | undefined, agentId: string): boolean {
  if (!session?.hasHydratedAgents) return false;
  const agent = session.agents.get(agentId) ?? session.agentDetails.get(agentId);
  if (!agent || agent.archivedAt != null) return true;
  return (
    session.hasHydratedWorkspaces &&
    agent.workspaceId !== undefined &&
    !session.workspaces.has(agent.workspaceId)
  );
}

function selectResidentTimelineAgentIds(session: SessionState): Set<string> {
  return new Set([
    ...session.agentStreamTail.keys(),
    ...session.agentStreamHead.keys(),
    ...session.agentTimelineCursor.keys(),
    ...session.agentAuthoritativeHistoryApplied.keys(),
  ]);
}

/** The transcripts a previous owner left in memory, least recently shown first. */
function selectInheritedTimelineAgentIds(session: SessionState): string[] {
  const resident = selectResidentTimelineAgentIds(session);
  const shown = session.shownAgentTimelines.filter((agentId) => resident.has(agentId));
  const neverShown = [...resident].filter((agentId) => !shown.includes(agentId));
  return [...neverShown, ...shown];
}

const MAX_HIDDEN_CATCH_UPS = 2;

type CatchUpStatus = "running" | "complete" | "error";

interface CatchUpRequest {
  page: ProjectedTimelineForwardFetchPlan;
  kind: "resume" | "gap";
}

interface CatchUpState {
  generation: number;
  status: CatchUpStatus;
  request?: CatchUpRequest;
}

function planCatchUpRequest(
  request: CatchUpRequest | undefined,
  applied: { epoch: string; endSeq: number } | undefined,
): CatchUpRequest {
  if (!request) return { page: planTimelineResumeFetch(applied), kind: "resume" };
  return { ...request, page: planTimelineCatchUpPastApplied(request.page, applied) };
}

function isSameCatchUpRequest(
  left: ProjectedTimelineForwardFetchPlan | undefined,
  right: ProjectedTimelineForwardFetchPlan | undefined,
): boolean {
  if (!left || !right || left.direction !== right.direction) return false;
  if (left.direction !== "after" || right.direction !== "after") return true;
  return left.cursor.epoch === right.cursor.epoch && left.cursor.seq === right.cursor.seq;
}

type CatchUpDecision = "keep" | "keep-and-park" | "replace";

function decideCatchUp(input: {
  current: CatchUpState | undefined;
  request: ProjectedTimelineForwardFetchPlan;
  supersede: boolean;
}): CatchUpDecision {
  if (!input.current) return "replace";
  if (input.supersede) {
    if (
      input.current.status === "running" &&
      isSameCatchUpRequest(input.current.request?.page, input.request)
    ) {
      return "keep";
    }
    if (input.current.status === "running" && input.current.request?.page.direction === "tail") {
      return "keep-and-park";
    }
    return "replace";
  }
  return "keep";
}

function normalizeAgentIds(agentIds: string[]): string[] {
  return [...new Set(agentIds)].filter(Boolean).sort();
}

function sameAgentIds(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((agentId, index) => agentId === right[index]);
}

export function createViewedTimelineSync(ports: ViewedTimelineSyncPorts): ViewedTimelineMembership {
  const sources = new Map<string, string[]>();
  const catchUps = new Map<string, CatchUpState>();
  const catchUpGenerations = new Map<string, number>();
  // Fetches can outlive their catch-up generation when superseded or when a tab closes.
  const inFlightCatchUps = new Set<{ agentId: string }>();
  // Authoritative fetch owed but not runnable yet: disconnected, unacknowledged, or queued.
  // Membership acknowledgement and catch-up completion drain parked requests.
  const pendingCatchUps = new Map<string, CatchUpRequest>();
  const visibilityCatchUpPending = new Set<string>();
  const visibilityCatchUpErrors = new Map<string, string>();
  // A user-initiated retry owes a pending state until it settles.
  const manualRetries = new Set<string>();
  /** Chats whose failed read was already repeated without the user. A successful read ends this. */
  const automaticRetries = new Set<string>();
  const loadedCache = new Set<string>();
  const cacheLoads = new Map<string, Promise<void>>();
  // Chats whose freshness answer is outstanding. No catch-up starts for them until it arrives.
  // `asked` marks an "open" check whose quiet window has started.
  const freshnessChecks = new Map<string, { reason: FreshnessCheckReason; asked: boolean }>();
  // An opened chat reports "checking", short of "pending", for FRESHNESS_CHECK_QUIET_MS. The window
  // covers the daemon's answer and the catch-up behind it, or the subscribe and tail fetch of a
  // chat that has no cursor to ask about.
  const openQuiet = new Map<string, ReturnType<typeof setTimeout>>();
  const listeners = new Set<() => void>();
  let active = true;
  let connected = false;
  let observation: {
    handle: ReturnType<ViewedTimelineSyncPorts["observe"]>;
    generation: number;
  } | null = null;
  let disposed = false;
  let desired: string[] = [];
  let acknowledged: string[] = [];
  // Chats whose preparation found no history and that have not caught up since.
  const withoutHistory = new Set<string>();
  // Those that fetch without waiting for the attach. A row appended between that read and the
  // attach reaches neither path, so each owes another read that starts after the answer.
  const fetchedAhead = new Set<string>();
  // Those reads that are waiting for paint, with their cancellers.
  const readsAwaitingPaint = new Map<string, () => void>();
  let membershipGeneration = 0;
  let membershipNeedsRetry = false;
  let freshnessCheckOwed = false;
  // Chats this session has opened. Visibility is the only way in, so an agent is never
  // subscribed — and never resumed on the daemon — until the user actually opens it.
  // Membership then survives hiding, workspace switches, backgrounding and reconnect;
  // only closing the tab or ending the session takes it out.
  let openedAgentIds: string[] = [];
  // Every chat that still has its transcript, least recently shown first. A closed tab stays
  // here: its transcript is in memory until this order releases it.
  const shownOrder = new Set<string>(ports.residentAgentIds);
  const evicted = new Set<string>();

  const visibleAgentIds = () => normalizeAgentIds([...sources.values()].flat());
  const isVisible = (agentId: string) => {
    for (const agentIds of sources.values()) if (agentIds.includes(agentId)) return true;
    return false;
  };

  const rememberOpenedAgentIds = (agentIds: string[]) => {
    if (agentIds.length === 0) return;
    const next = normalizeAgentIds([...openedAgentIds, ...agentIds]);
    if (sameAgentIds(next, openedAgentIds)) return;
    openedAgentIds = next;
  };

  const markShown = (agentIds: string[]) => {
    for (const agentId of agentIds) {
      shownOrder.delete(agentId);
      shownOrder.add(agentId);
      evicted.delete(agentId);
    }
  };

  // Showing a released chat again reads the cache and catches up as if it were new.
  const endResidency = (agentId: string) => {
    shownOrder.delete(agentId);
    loadedCache.delete(agentId);
    cacheLoads.delete(agentId);
    withoutHistory.delete(agentId);
  };

  const endHiddenResidencies = (visible: string[]) => {
    for (const agentId of shownOrder) {
      if (!visible.includes(agentId) && ports.isArchived(agentId)) endResidency(agentId);
    }
    const hidden = [...shownOrder].filter(
      (agentId) => !visible.includes(agentId) && !ports.isInUse(agentId),
    );
    const excess = Math.max(0, hidden.length - ports.hiddenTimelineLimit);
    for (const agentId of hidden.slice(0, excess)) {
      endResidency(agentId);
      evicted.add(agentId);
    }
  };

  const isAcknowledged = (agentId: string) => acknowledged.includes(agentId);
  const isDesired = (agentId: string) => desired.includes(agentId);
  const canCatchUp = (agentId: string) =>
    !disposed &&
    connected &&
    isDesired(agentId) &&
    (isAcknowledged(agentId) || fetchedAhead.has(agentId));
  /** The early tail has landed and the read that follows it has not started. */
  const owesReadAgain = (agentId: string) =>
    fetchedAhead.has(agentId) && catchUps.get(agentId)?.status === "complete";
  const ownsCatchUp = (agentId: string, generation: number) =>
    canCatchUp(agentId) && catchUps.get(agentId)?.generation === generation;

  const notifyListeners = () => {
    for (const listener of listeners) listener();
  };

  const startOpenQuiet = (agentId: string) => {
    if (openQuiet.has(agentId)) return;
    const timer = setTimeout(() => {
      openQuiet.delete(agentId);
      notifyListeners();
    }, FRESHNESS_CHECK_QUIET_MS);
    openQuiet.set(agentId, timer);
  };

  const endOpenQuiet = (agentId: string) => {
    const timer = openQuiet.get(agentId);
    if (!timer) return;
    clearTimeout(timer);
    openQuiet.delete(agentId);
  };

  const endAllOpenQuiet = () => {
    for (const agentId of openQuiet.keys()) endOpenQuiet(agentId);
  };

  const setVisibilityCatchUpReady = (agentId: string) => {
    withoutHistory.delete(agentId);
    endOpenQuiet(agentId);
    const wasPending = visibilityCatchUpPending.delete(agentId);
    const hadError = visibilityCatchUpErrors.delete(agentId);
    const wasRetrying = manualRetries.delete(agentId);
    ports.onCatchUpSettled(agentId);
    ports.onCatchUpEnded(agentId);
    if (wasPending || hadError || wasRetrying) notifyListeners();
  };

  const setVisibilityCatchUpError = (agentIds: string[], error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    let changed = false;
    for (const agentId of agentIds) {
      endOpenQuiet(agentId);
      ports.onCatchUpSettled(agentId);
      if (manualRetries.delete(agentId)) changed = true;
      if (visibilityCatchUpPending.delete(agentId)) changed = true;
      if (visibilityCatchUpErrors.get(agentId) !== message) {
        visibilityCatchUpErrors.set(agentId, message);
        changed = true;
      }
    }
    if (changed) notifyListeners();
  };

  const markCatchUpOwed = (agentId: string) => {
    visibilityCatchUpPending.add(agentId);
    ports.onCatchUpOwed(agentId);
  };

  const startFreshnessCheck = (agentId: string, reason: FreshnessCheckReason = "open") => {
    if (freshnessChecks.has(agentId)) return;
    freshnessChecks.set(agentId, { reason, asked: false });
  };

  // The quiet window measures the daemon's answer, so it starts when the question is sent. On a
  // cold start the cache read that precedes the question can outlast it on its own. Only opening a
  // chat escalates. A reconnect already shows Reconnecting until the answer. A resume
  // kept its socket subscribed, so a slow answer is no reason to doubt the chat; a socket that
  // died quietly is caught by the foreground liveness probe and becomes a reconnect.
  const markFreshnessAsked = (agentId: string) => {
    const check = freshnessChecks.get(agentId);
    if (!check || check.asked || check.reason !== "open") return;
    check.asked = true;
    endOpenQuiet(agentId);
    startOpenQuiet(agentId);
  };

  const cancelReadAwaitingPaint = (agentId: string) => {
    readsAwaitingPaint.get(agentId)?.();
    readsAwaitingPaint.delete(agentId);
  };

  const cancelCatchUp = (agentId: string) => {
    cancelReadAwaitingPaint(agentId);
    catchUpGenerations.set(agentId, (catchUpGenerations.get(agentId) ?? 0) + 1);
    catchUps.delete(agentId);
    pendingCatchUps.delete(agentId);
    fetchedAhead.delete(agentId);
  };

  const fetchUntilCurrent = async (
    agentId: string,
    generation: number,
    request: CatchUpRequest,
    fallbackToLatestTailOnOverflow: boolean,
  ): Promise<void> => {
    if (!ownsCatchUp(agentId, generation)) return;

    try {
      const discardOnOverflow =
        request.page.direction === "after" && fallbackToLatestTailOnOverflow;
      const page = await ports.fetchPage(
        agentId,
        request.page,
        discardOnOverflow ? { discardOnOverflow: true } : undefined,
      );
      if (!ownsCatchUp(agentId, generation)) return;
      if (page.outcome === "overflow") {
        await ports.fetchLatestTail(agentId);
        if (!ownsCatchUp(agentId, generation)) return;
        automaticRetries.delete(agentId);
        catchUps.set(agentId, { generation, status: "complete" });
        setVisibilityCatchUpReady(agentId);
        return;
      }
      if (page.outcome === "discarded") {
        catchUps.set(agentId, { generation, status: "complete" });
        return;
      }
      if (page.hasNewer && page.endCursor) {
        automaticRetries.delete(agentId);
        await fetchUntilCurrent(
          agentId,
          generation,
          {
            ...request,
            page: planTimelineCatchUpPastApplied(
              planTimelineCatchUpAfter(page.endCursor),
              ports.readCursor(agentId),
            ),
          },
          false,
        );
        return;
      }
      if (page.hasNewer) {
        throw new Error(`Timeline page for ${agentId} hasNewer without an end cursor`);
      }
      automaticRetries.delete(agentId);
      catchUps.set(agentId, { generation, status: "complete" });
      if (!pendingCatchUps.has(agentId)) setVisibilityCatchUpReady(agentId);
    } catch (error) {
      if (catchUps.get(agentId)?.generation === generation) {
        // The parked follow-up belongs to the failed attempt. A retry owns the next request.
        pendingCatchUps.delete(agentId);
        catchUps.set(agentId, { generation, status: "error", request });
        ports.reportError(error);
        const rowsWait = ports.flushStreamAgent(agentId);
        // Waiting rows show only after a read succeeds, so one failure is not the user's to fix. A
        // read that failed with its connection is left to the reconnect, which reads again.
        if (rowsWait && !automaticRetries.has(agentId) && !isDaemonConnectionLostError(error)) {
          automaticRetries.add(agentId);
          retryFailedCatchUp(agentId);
          return;
        }
        setVisibilityCatchUpError([agentId], error);
      }
    }
  };

  const ensureCacheLoaded = (agentId: string): void => {
    if (loadedCache.has(agentId) || cacheLoads.has(agentId)) return;
    const preparation = ports.prepare(agentId);
    const load: Promise<void> = preparation.done
      .catch((error) => ports.reportError(error))
      .finally(() => {
        // A released chat forgot this load; showing it again starts its own.
        if (cacheLoads.get(agentId) !== load) return;
        cacheLoads.delete(agentId);
        loadedCache.add(agentId);
        const pending = pendingCatchUps.get(agentId);
        startCatchUp(agentId, { request: pending, supersede: Boolean(pending) });
      });
    // With nothing to restore, the chat's fetch does not wait for the rest of its preparation.
    if (preparation.withoutHistory) {
      loadedCache.add(agentId);
      withoutHistory.add(agentId);
    } else {
      cacheLoads.set(agentId, load);
    }
  };

  // Existing streams and retries continue; only initial hidden catch-ups wait.
  const shouldWaitForVisibleCatchUp = (agentId: string) => {
    if (!active || catchUps.has(agentId)) return false;
    const visible = visibleAgentIds();
    return (
      !visible.includes(agentId) &&
      visible.some((id) => {
        const status = catchUps.get(id)?.status;
        return isDesired(id) && (status === undefined || status === "running");
      })
    );
  };

  const hiddenCatchUpSlotsAreFull = (agentId: string) => {
    const visible = new Set(visibleAgentIds());
    if (visible.has(agentId)) return false;
    let hidden = 0;
    for (const attempt of inFlightCatchUps) {
      if (!visible.has(attempt.agentId)) hidden += 1;
    }
    return hidden >= MAX_HIDDEN_CATCH_UPS;
  };

  const runCatchUp = (
    agentId: string,
    options: {
      request?: CatchUpRequest;
      supersede?: boolean;
    } = {},
  ) => {
    const { request, supersede = false } = options;
    if (
      freshnessChecks.has(agentId) ||
      !canCatchUp(agentId) ||
      shouldWaitForVisibleCatchUp(agentId)
    ) {
      if (request) pendingCatchUps.set(agentId, request);
      return;
    }
    if (!loadedCache.has(agentId)) ensureCacheLoaded(agentId);
    if (!loadedCache.has(agentId)) {
      if (request) pendingCatchUps.set(agentId, request);
      return;
    }
    const applied = ports.readCursor(agentId);
    const nextRequest = planCatchUpRequest(request, applied);
    const current = catchUps.get(agentId);
    const decision = decideCatchUp({ current, request: nextRequest.page, supersede });
    if (decision === "keep-and-park") {
      pendingCatchUps.set(agentId, nextRequest);
      return;
    }
    if (decision === "keep") {
      return;
    }
    if (hiddenCatchUpSlotsAreFull(agentId)) {
      if (request) pendingCatchUps.set(agentId, request);
      return;
    }
    const generation = (catchUpGenerations.get(agentId) ?? 0) + 1;
    catchUpGenerations.set(agentId, generation);
    catchUps.set(agentId, { generation, status: "running", request: nextRequest });
    pendingCatchUps.delete(agentId);
    if (isAcknowledged(agentId)) fetchedAhead.delete(agentId);
    const attempt = { agentId };
    inFlightCatchUps.add(attempt);
    if (current?.status === "error" && !manualRetries.has(agentId)) {
      visibilityCatchUpErrors.delete(agentId);
      markCatchUpOwed(agentId);
      notifyListeners();
    }
    // A queued gap uses the coverage available when its fetch starts.
    void fetchUntilCurrent(
      agentId,
      generation,
      nextRequest,
      nextRequest.kind === "resume" || !applied,
    ).finally(() => {
      inFlightCatchUps.delete(attempt);
      startAcknowledgedCatchUps();
    });
  };

  // A hidden chat keeps the read owed and takes it when it is shown again.
  const readAfterPaint = (agentId: string) => {
    if (!isVisible(agentId) || readsAwaitingPaint.has(agentId)) return;
    const cancel = ports.afterPaint.schedule(() => {
      readsAwaitingPaint.delete(agentId);
      runCatchUp(agentId, { request: pendingCatchUps.get(agentId), supersede: true });
    });
    readsAwaitingPaint.set(agentId, cancel);
  };

  const startCatchUp = (agentId: string, options: Parameters<typeof runCatchUp>[1] = {}) => {
    // Whatever asks for the read after an early fetch, a live gap included, it follows the paint.
    if (owesReadAgain(agentId)) {
      if (options.request) pendingCatchUps.set(agentId, options.request);
      readAfterPaint(agentId);
      return;
    }
    runCatchUp(agentId, options);
  };

  const startAcknowledgedCatchUps = () => {
    const visible = visibleAgentIds();
    const ordered = [
      ...visible.filter(isAcknowledged),
      ...acknowledged.filter((id) => !visible.includes(id)),
    ];
    for (const agentId of ordered) {
      const pendingCatchUp = pendingCatchUps.get(agentId);
      const current = catchUps.get(agentId);
      const readAgain = owesReadAgain(agentId);
      // A running tail owns its parked gap. A failed catch-up can only have a queued retry.
      if (current?.status === "running" || (current && !pendingCatchUp && !readAgain)) continue;
      startCatchUp(agentId, {
        request: pendingCatchUp,
        supersede: Boolean(pendingCatchUp) || readAgain,
      });
    }
  };

  // Only for an attach with no cursors: the daemon answers it in the turn it attaches, so no row
  // can reach the client on a subscription it does not know yet.
  const fetchWhileAttaching = (requested: string[]) => {
    for (const agentId of requested) {
      if (catchUps.has(agentId) || !withoutHistory.has(agentId)) continue;
      fetchedAhead.add(agentId);
      startCatchUp(agentId);
    }
  };

  const retryFailedCatchUp = (agentId: string) => {
    const catchUp = catchUps.get(agentId);
    if (catchUp?.status === "error") {
      startCatchUp(agentId, { request: catchUp.request, supersede: true });
    }
  };

  // A request from an earlier generation can have the same IDs after a tab
  // closes and reopens. Its answer will be ignored, so it cannot satisfy this one.
  const membershipIsCovered = (generation: number, requested: string[]) =>
    !membershipNeedsRetry &&
    !freshnessCheckOwed &&
    (observation ? observation.generation === generation : requested.length === 0);

  // A chat with no fetch running and a cursor to compare; the daemon can answer without a fetch.
  const collectFreshnessCursors = (requested: string[]) => {
    const cursors: Record<string, { epoch: string; seq: number }> = {};
    for (const agentId of requested) {
      if (catchUps.has(agentId) || pendingCatchUps.has(agentId)) continue;
      const cursor = ports.readCursor(agentId);
      if (cursor) cursors[agentId] = { epoch: cursor.epoch, seq: cursor.endSeq };
    }
    return cursors;
  };

  const completeCurrentCatchUp = (agentId: string) => {
    const generation = (catchUpGenerations.get(agentId) ?? 0) + 1;
    catchUpGenerations.set(agentId, generation);
    catchUps.set(agentId, { generation, status: "complete" });
    ports.applyCurrentTimeline(agentId);
    setVisibilityCatchUpReady(agentId);
  };

  const applyFreshnessAnswer = (
    checked: string[],
    timelines: Record<string, TimelineFreshness> | undefined,
  ) => {
    for (const agentId of checked) {
      freshnessChecks.delete(agentId);
      // A gap found during the check still needs its fetch; "current" only speaks for the cursor.
      if (timelines?.[agentId] === "current" && !pendingCatchUps.has(agentId)) {
        completeCurrentCatchUp(agentId);
      }
    }
    if (checked.length > 0) notifyListeners();
  };

  const isReconcileSuperseded = (generation: number) =>
    disposed || !connected || generation !== membershipGeneration;

  const askDaemonAboutFreshness = (checked: string[]) => {
    for (const agentId of checked) {
      startFreshnessCheck(agentId);
      markFreshnessAsked(agentId);
    }
    for (const [agentId, check] of freshnessChecks.entries()) {
      if (checked.includes(agentId)) continue;
      freshnessChecks.delete(agentId);
      if (check.reason === "open" && !check.asked) startOpenQuiet(agentId);
    }
  };

  const reconcileMembership = async (): Promise<void> => {
    if (disposed || !connected) return;
    const generation = membershipGeneration;
    const requested = desired;
    if (membershipIsCovered(generation, requested)) return;
    const canCheck = ports.canCheckFreshness();
    if (canCheck) {
      // The cursor sent to the daemon must include whatever the cache restores.
      await Promise.all(requested.map((agentId) => cacheLoads.get(agentId)));
      if (isReconcileSuperseded(generation)) return;
      if (membershipIsCovered(generation, requested)) return;
    }
    membershipNeedsRetry = false;
    freshnessCheckOwed = false;
    const compared = canCheck ? collectFreshnessCursors(requested) : {};
    const checked = Object.keys(compared);
    const cursors = checked.length > 0 ? compared : undefined;
    askDaemonAboutFreshness(checked);
    notifyListeners();
    let timelines: Record<string, TimelineFreshness> | undefined;
    try {
      const previous = observation;
      const handle = ports.observe(requested, cursors);
      observation = { handle, generation };
      // Sent after the attach request, but the daemon may read history before it has attached.
      if (!cursors) fetchWhileAttaching(requested);
      // A subscription routes events only once the daemon accepts it, so the old one delivers until then.
      const answer = await handle.ready.finally(() => {
        void previous?.handle.release().catch(ports.reportError);
      });
      timelines = answer ? answer.timelines : undefined;
    } catch (error) {
      if (isReconcileSuperseded(generation)) return;
      membershipNeedsRetry = true;
      acknowledged = [];
      for (const agentId of checked) freshnessChecks.delete(agentId);
      for (const agentId of requested) cancelCatchUp(agentId);
      setVisibilityCatchUpError(requested, error);
      ports.reportError(error);
      return;
    }
    if (isReconcileSuperseded(generation)) return;
    acknowledged = requested;
    applyFreshnessAnswer(checked, timelines);
    startAcknowledgedCatchUps();
  };

  const retryVisibleAgentTimeline = (agentId: string) => {
    if (!connected || !isDesired(agentId) || manualRetries.has(agentId)) return;
    const catchUp = catchUps.get(agentId);
    const membershipRetryable = membershipNeedsRetry && connected;
    if (catchUp?.status !== "error" && !membershipRetryable) return;
    manualRetries.add(agentId);
    notifyListeners();
    if (membershipRetryable) {
      void reconcileMembership();
      return;
    }
    retryFailedCatchUp(agentId);
  };

  const commitDesiredMembership = (
    nextDesired: string[],
    options: { resetCatchUpStatus?: boolean } = {},
  ) => {
    let statusChanged = false;
    if (options.resetCatchUpStatus) {
      for (const agentId of nextDesired) {
        if (!visibilityCatchUpPending.has(agentId)) {
          markCatchUpOwed(agentId);
          statusChanged = true;
        }
        if (visibilityCatchUpErrors.delete(agentId)) statusChanged = true;
        if (manualRetries.delete(agentId)) statusChanged = true;
      }
    }
    if (sameAgentIds(nextDesired, desired)) {
      if (statusChanged) notifyListeners();
      return;
    }

    const released: string[] = [];
    for (const agentId of desired) {
      if (!nextDesired.includes(agentId)) {
        cancelCatchUp(agentId);
        freshnessChecks.delete(agentId);
        endOpenQuiet(agentId);
        visibilityCatchUpPending.delete(agentId);
        visibilityCatchUpErrors.delete(agentId);
        manualRetries.delete(agentId);
        ports.onCatchUpOwed(agentId);
        released.push(agentId);
      }
    }
    for (const agentId of nextDesired) {
      if (!desired.includes(agentId)) {
        markCatchUpOwed(agentId);
        visibilityCatchUpErrors.delete(agentId);
        manualRetries.delete(agentId);
        if (connected && ports.canCheckFreshness()) startFreshnessCheck(agentId);
        ensureCacheLoaded(agentId);
      }
    }
    desired = nextDesired;
    ports.replaceDemandedAgentIds(desired);
    membershipGeneration += 1;
    for (const agentId of released) ports.onCatchUpEnded(agentId);
    notifyListeners();
    void reconcileMembership();
  };

  // A render can see the connection return, or a chat become visible, before this owner hears
  // about it, so those two states answer as if the check had already started.
  const getUnconfirmedStatus = (agentId: string): ViewedTimelineStatus => {
    const check = freshnessChecks.get(agentId);
    if (check) {
      if (check.reason === "reconnect") return "reattaching";
      return check.asked && !openQuiet.has(agentId) ? "pending" : "checking";
    }
    if (openQuiet.has(agentId)) return "checking";
    if (!ports.canCheckFreshness()) return "pending";
    if (!connected) return "reattaching";
    return isDesired(agentId) ? "pending" : "checking";
  };

  const isResident = (agentId: string) =>
    isVisible(agentId) || (!evicted.has(agentId) && !ports.isArchived(agentId));

  const publishVisibleMembership = () => {
    const visible = visibleAgentIds();
    endHiddenResidencies(visible);
    openedAgentIds = openedAgentIds.filter(isResident);
    commitDesiredMembership(normalizeAgentIds([...openedAgentIds, ...visible]));
    ports.onMembershipPublished();
  };

  return {
    isResident,
    shownAgentIds: () => [...shownOrder],
    archiveChanged() {
      publishVisibleMembership();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getAgentTimelineStatus(agentId) {
      if (manualRetries.has(agentId)) return "retrying";
      if (visibilityCatchUpErrors.has(agentId)) return "error";
      if (isDesired(agentId) && !visibilityCatchUpPending.has(agentId)) return "ready";
      return getUnconfirmedStatus(agentId);
    },
    getAgentTimelineError(agentId) {
      return visibilityCatchUpErrors.get(agentId) ?? null;
    },
    replaceOpenTabAgentIds(agentIds) {
      const openTabs = new Set(agentIds);
      const next = openedAgentIds.filter((agentId) => openTabs.has(agentId));
      if (sameAgentIds(next, openedAgentIds)) return;
      openedAgentIds = next;
      publishVisibleMembership();
    },
    replaceVisibleAgentIds(sourceId, agentIds) {
      const previouslyVisible = new Set(visibleAgentIds());
      const normalized = normalizeAgentIds(agentIds);
      // Chats leaving this source were on screen until now.
      markShown(sources.get(sourceId) ?? []);
      markShown(normalized);
      if (normalized.length === 0) sources.delete(sourceId);
      else sources.set(sourceId, normalized);
      for (const agentId of readsAwaitingPaint.keys()) {
        if (!isVisible(agentId)) cancelReadAwaitingPaint(agentId);
      }
      rememberOpenedAgentIds(normalized);
      publishVisibleMembership();
      if (active) {
        for (const agentId of normalized) {
          if (!previouslyVisible.has(agentId)) retryFailedCatchUp(agentId);
        }
      }
      startAcknowledgedCatchUps();
    },
    setActive(nextActive) {
      if (active === nextActive) return;
      active = nextActive;
      publishVisibleMembership();
      if (!active) {
        startAcknowledgedCatchUps();
        return;
      }
      const canCheck = connected && ports.canCheckFreshness();
      for (const agentId of visibleAgentIds()) {
        if (visibilityCatchUpErrors.has(agentId)) {
          retryFailedCatchUp(agentId);
          continue;
        }
        markCatchUpOwed(agentId);
        if (
          canCheck &&
          catchUps.get(agentId)?.status === "complete" &&
          !pendingCatchUps.has(agentId) &&
          ports.readCursor(agentId)
        ) {
          catchUps.delete(agentId);
          startFreshnessCheck(agentId, "resume");
          freshnessCheckOwed = true;
          continue;
        }
        startCatchUp(agentId, { supersede: true });
      }
      if (freshnessCheckOwed) {
        membershipGeneration += 1;
        void reconcileMembership();
      }
      notifyListeners();
    },
    setConnected(nextConnected) {
      if (connected === nextConnected) return;
      connected = nextConnected;
      if (!connected) {
        commitDesiredMembership(desired, { resetCatchUpStatus: true });
        void observation?.handle.release().catch(ports.reportError);
        observation = null;
        acknowledged = [];
        membershipGeneration += 1;
        freshnessCheckOwed = false;
        freshnessChecks.clear();
        endAllOpenQuiet();
        for (const agentId of desired) cancelCatchUp(agentId);
        return;
      }
      if (ports.canCheckFreshness()) {
        for (const agentId of desired) {
          if (visibilityCatchUpPending.has(agentId)) startFreshnessCheck(agentId, "reconnect");
        }
      }
      membershipGeneration += 1;
      notifyListeners();
      void reconcileMembership();
    },
    recoverGap(agentId, cursor) {
      if (!isDesired(agentId) || catchUps.get(agentId)?.status === "error") return;
      startCatchUp(agentId, {
        request: {
          page: planTimelineCatchUpAfter({ epoch: cursor.epoch, seq: cursor.endSeq }),
          kind: "gap",
        },
        supersede: true,
      });
    },
    dispose() {
      disposed = true;
      void observation?.handle.release().catch(ports.reportError);
      observation = null;
      membershipNeedsRetry = false;
      sources.clear();
      membershipGeneration += 1;
      for (const agentId of desired) cancelCatchUp(agentId);
      desired = [];
      ports.replaceDemandedAgentIds([]);
      acknowledged = [];
      openedAgentIds = [];
      shownOrder.clear();
      evicted.clear();
      loadedCache.clear();
      cacheLoads.clear();
      withoutHistory.clear();
      visibilityCatchUpPending.clear();
      visibilityCatchUpErrors.clear();
      manualRetries.clear();
      automaticRetries.clear();
      freshnessChecks.clear();
      endAllOpenQuiet();
      notifyListeners();
      listeners.clear();
    },
    retryVisibleAgentTimeline,
  };
}
