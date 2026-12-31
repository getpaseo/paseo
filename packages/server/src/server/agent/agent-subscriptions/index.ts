import { setTimeout as pause } from "node:timers/promises";
import type { Logger } from "pino";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import type { ManagedTurnObserver } from "../agent-manager.js";

type AgentStatus = AgentSnapshotPayload["status"];
import type {
  AgentMessageDelivery,
  AgentPromptSource,
  EnqueueStoreInput,
  RecipientClosureReason,
} from "../agent-messages/index.js";
import {
  type AgentObservation,
  HostObservationError,
  isLegacySettledToken,
  type SettledAgent,
  remoteSettledToken,
  isRemoteSnapshotActive,
} from "../host-operations/index.js";
import {
  formatSubscriptionNotificationBody,
  subscriptionNotificationEvents,
  type SubscriptionNotificationReason,
} from "./internal/notification.js";
import {
  createObservationBuffer,
  type BufferedObservation,
  type FrozenCompletion,
  type SubscriptionObservationEvent,
} from "./internal/observation-buffer.js";
import { createReportTracker, type ReportTracker } from "./internal/report-tracker.js";
import { migrateLegacyFinishSubscriptions } from "./internal/sqlite-store.js";
import type { AgentSubscription, AgentSubscriptionStore } from "./store.js";

export type {
  AgentSubscription,
  AgentSubscriptionStore,
  AgentSubscriptionUpsertInput,
} from "./store.js";
export {
  agentSubscriptionsSchema,
  commitManagedCompletion,
  createSqliteAgentSubscriptionStore,
  migrateLegacyFinishSubscriptions,
} from "./internal/sqlite-store.js";
export { createMemoryAgentSubscriptionStore } from "./internal/memory-store.js";
export { createSubscriptionObservation } from "./internal/observation.js";
export { PERMISSION_NOTICE_GRACE_MS } from "./internal/observation-buffer.js";

export interface SubscriptionObservationSession extends Pick<AgentObservation, "readTurnReply"> {
  next(): Promise<BufferedObservation>;
  close(): Promise<void>;
}

/** What agent subscriptions need from message delivery. */
export type SubscriptionMessages = Pick<
  AgentMessageDelivery,
  "enqueue" | "enqueueManagedCompletion" | "hasPending" | "onEnqueued" | "onChange"
>;

export type SubscriptionReportTracker = Pick<ReportTracker, "onActivity">;

export interface LocalTargetInfo {
  title?: string;
  status: AgentStatus;
  waitingOn: number;
  archived: boolean;
  lastSettledTurnId: string | null;
}

export interface SubscriptionObservation {
  holdPermissionNotices?: () => boolean;
  open(
    subscription: AgentSubscription,
    signal: AbortSignal,
    reportTracker?: SubscriptionReportTracker,
    buffer?: ReturnType<typeof createObservationBuffer>,
  ): Promise<SubscriptionObservationSession>;
  /**
   * True when the local agent has real root work of its own (active turn not triggered solely by
   * notifications from `excludedNotificationFrom`, counted background work including PR watches,
   * provider pending wakeups, pending permissions, or pending queued messages not solely from
   * `excludedNotificationFrom`).
   */
  hasLocalRootWork(agentId: string, excludedNotificationFrom?: ReadonlySet<string>): boolean;
  /** A continuation has reserved the next turn but has not started it yet. */
  hasPendingTurnClaim?(agentId: string): boolean;
  retainManagedFinalizedTurns?(agentId: string, signal: AbortSignal): Set<string>;
  /** True when the completed turn on `targetAgentId` was triggered solely by agent-notifications from `subscriberAgentId`. */
  wasTurnTriggeredOnlyByNotificationFrom(
    targetAgentId: string,
    turnId: string | undefined,
    subscriberAgentId: string,
  ): boolean;
  getLocalTargetInfo(agentId: string): Promise<LocalTargetInfo | null>;
  /** Optional live activity hook for local agents so `awaitedCount` updates reactively. */
  subscribeLocalActivity?(listener: (agentId: string, kind?: "settled") => void): () => void;
}

/** What the target is doing when it is subscribed to. */
export type InitialTargetState =
  /** Created with a prompt whose turn has not started yet. */
  | { kind: "starting" }
  /** Running or waiting, so its next finish is announced. */
  | { kind: "active" }
  /** Already finished. The turn it settled on is not announced. */
  | { kind: "idle"; settled: SettledAgent }
  /** Created without a prompt. */
  | { kind: "created" };

export interface SubscribeAgentInput {
  subscriberAgentId: string;
  targetAgentId: string;
  targetServerId?: string | null;
  boundToParent?: boolean;
  managedCompletion?: true;
  initialState: InitialTargetState;
}

export interface AgentSubscriptionView {
  agentId: string;
  serverId?: string;
  title?: string;
  targetStatus?: AgentStatus;
  targetWaitingOn?: number;
  boundToParent: boolean;
  createdAt: string;
}

export interface AgentClosedInput {
  agentId: string;
  reason: RecipientClosureReason;
  actorAgentId?: string;
  title?: string | null;
  /** True when target had active turn, waitingOn > 0, pending wakeup, pending permissions, or queued prompts. */
  wasActive: boolean;
  /**
   * Optional check: whether `subscriberAgentId` has a queued `agent-message` on this target.
   * When true, `subscriberAgentId` already receives the `#13284` undelivered-message receipt
   * for the closure, so `onAgentClosed` skips a duplicate `closed` notice.
   */
  hasQueuedMessageFrom?: (subscriberAgentId: string) => boolean;
}

export interface QueuedMessageDroppedInput {
  recipientId: string;
  title?: string | null;
  messageId: string;
  reason: RecipientClosureReason;
  source: AgentPromptSource | null;
  actorAgentId?: string;
}

export interface AgentSubscriptionsDependencies extends SubscriptionObservation {
  store: AgentSubscriptionStore;
  commitManagedCompletion?(
    record: AgentSubscription,
    token: string,
    message: EnqueueStoreInput,
  ): "inserted" | "duplicate" | "full";
  messages(): SubscriptionMessages;
  callerIsActive(agentId: string): Promise<boolean>;
  serverId: string;
  logger: Logger;
  paseoHome?: string;
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
}

export interface AgentSubscriptions {
  start(): Promise<void>;
  close(): Promise<void>;
  subscribe(input: SubscribeAgentInput): Promise<AgentSubscription>;
  unsubscribe(input: {
    subscriberAgentId: string;
    targetAgentId: string;
    targetServerId?: string | null;
  }): Promise<boolean>;
  isSubscribed(input: {
    subscriberAgentId: string;
    targetAgentId: string;
    targetServerId?: string | null;
  }): boolean;
  listBySubscriber(subscriberAgentId: string): Promise<AgentSubscriptionView[]>;
  /** Number of distinct active subscribed targets currently awaited by `agentId` (cycle-safe). */
  awaitedCount(agentId: string): number;
  /** Number of distinct local active subscribed targets awaited by `agentId` (excludes remote hops). */
  localAwaitedCount(agentId: string): number;
  managedTurnObserver(targetAgentId: string): ManagedTurnObserver | undefined;
  /** Subscriber agent IDs currently awaiting at least one active target (`awaitedCount > 0`). */
  listAwaitedAgentIds(): string[];
  /** Called with `subscriberAgentId` whenever its `awaitedCount` changes. */
  onAwaitedChange(listener: (subscriberAgentId: string) => void): () => void;
  /** True while `agentId` awaits active targets, is registering, recovering, or receiving delivery. */
  hasPendingForCaller(agentId: string): boolean;
  /** Eagerly removes `boundToParent: true` subscriptions targeting `targetAgentId` on human detach. */
  onAgentDetached(targetAgentId: string): Promise<void>;
  /** Marks a local target as archiving so intermediate `turn_canceled` does not fire before `onAgentClosed`. */
  beginAgentArchive(targetAgentId: string): () => void;
  /** Handles terminal local target archive or delete according to self/idle/active rules. */
  onAgentClosed(input: AgentClosedInput): Promise<void>;
  /** Delivers `#13284` delivery-failure receipt when a queued `send_agent_prompt` is dropped by archive/delete. */
  onQueuedMessageDropped(input: QueuedMessageDroppedInput): Promise<void>;
}

interface Watch {
  record: AgentSubscription;
  controller: AbortController;
  reportTracker: ReportTracker;
  /** True once target has active work since the last settled notification (or freshly created). */
  wasActive: boolean;
  /** True between `create_agent` subscribing and initial turn starting/finishing. */
  awaitingInitialRun: boolean;
  /** Latest known remote active state (remote targets only). */
  remoteActive: boolean;
  /** Latest known remote snapshot (remote targets only). */
  remoteSnapshot: AgentSnapshotPayload | null;
  /** Latest observed snapshot/turnId while waiting for `waitingOn === 0`. */
  latestSnapshot: AgentSnapshotPayload | null;
  latestTurnId: string | undefined;
  pendingCommandId?: string;
  managed?: ReturnType<typeof createObservationBuffer>;
  turns?: ManagedTurnObserver;
  wakeForOrder?: () => void;
  pendingPermissionOrdinal?: number;
  capacityWait?: AbortController;
  /** Count of in-flight notification deliveries for this watch. */
  activeDeliveries: number;
  /** True while a local target's settlement event is in flight to this watch for handoff to subscriber. */
  pendingHandoff: boolean;
  /** Triggers re-evaluation of settled state without waiting for a new stream event. */
  wakeRecheck?: () => void;
  recheckPending: boolean;
  task?: Promise<void>;
}

const DEFAULT_RETRY_DELAY_MS = 1000;
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;
const REPLY_READ_ATTEMPTS = 3;
/** Saved for a target that had settled no turn when it was subscribed to. */
const NO_SETTLED_TURN = "settled:initial";

function edgeKey(
  subscriberAgentId: string,
  targetAgentId: string,
  targetServerId: string | null,
): string {
  return JSON.stringify([subscriberAgentId, targetAgentId, targetServerId ?? ""]);
}

/**
 * Owns durable SQLite-backed agent subscriptions, reactive cycle-safe `waitingOn`,
 * settled-lifecycle notifications, loop prevention, and archive/delete receipts.
 */
export function createAgentSubscriptions(deps: AgentSubscriptionsDependencies): AgentSubscriptions {
  const watches = new Map<string, Watch>();
  const tasks = new Set<Promise<void>>();
  const awaitedListeners = new Set<(subscriberAgentId: string) => void>();
  const lastAwaitedCounts = new Map<string, number>();
  const lastLocalAwaitedCounts = new Map<string, number>();
  const registering = new Map<string, number>();
  const archivingTargets = new Map<string, number>();

  let closed = false;
  let ordinal = 0;
  let recovering = true;
  let mutations = Promise.resolve();
  let unsubscribeEnqueued: (() => void) | undefined;
  let unsubscribeQueueChange: (() => void) | undefined;
  let unsubscribeLocalActivity: (() => void) | undefined;

  function normalizeServerId(serverId: string | null | undefined): string | null {
    if (!serverId || serverId === deps.serverId) return null;
    return serverId;
  }

  function serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = mutations.then(action);
    mutations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function outgoingWatches(subscriberAgentId: string): Watch[] {
    const matching: Watch[] = [];
    for (const watch of watches.values()) {
      if (watch.record.subscriberAgentId === subscriberAgentId) matching.push(watch);
    }
    return matching;
  }

  function incomingLocalWatches(targetAgentId: string): Watch[] {
    const matching: Watch[] = [];
    for (const watch of watches.values()) {
      if (watch.record.targetAgentId === targetAgentId && watch.record.targetServerId === null) {
        matching.push(watch);
      }
    }
    return matching;
  }

  /**
   * Cycle-safe graph reachability: true iff `watch`'s target can reach real root work without
   * traversing any agent already in `visited`.
   */
  function canWatchReachWork(
    watch: Watch,
    visited: Set<string>,
    options?: { localOnly?: boolean; outgoing?: ReadonlyMap<string, readonly Watch[]> },
  ): boolean {
    const { targetAgentId, targetServerId } = watch.record;
    if (targetServerId !== null) {
      if (options?.localOnly) return false;
      if (watch.awaitingInitialRun) return true;
      return watch.remoteActive || watch.activeDeliveries > 0;
    }
    if (watch.awaitingInitialRun) return true;
    if (visited.has(targetAgentId)) return false;
    if (watch.pendingHandoff || watch.managed?.head() || watch.activeDeliveries > 0) return true;
    if (deps.hasLocalRootWork(targetAgentId, visited)) return true;
    const nextVisited = new Set(visited);
    nextVisited.add(targetAgentId);
    const children = options?.outgoing
      ? (options.outgoing.get(targetAgentId) ?? [])
      : outgoingWatches(targetAgentId);
    for (const childWatch of children) {
      if (canWatchReachWork(childWatch, nextVisited, options)) return true;
    }
    return false;
  }

  function awaitedCount(agentId: string): number {
    const activeTargets = new Set<string>();
    const visited = new Set<string>([agentId]);
    for (const watch of outgoingWatches(agentId)) {
      if (canWatchReachWork(watch, visited)) {
        activeTargets.add(
          JSON.stringify([watch.record.targetAgentId, watch.record.targetServerId ?? ""]),
        );
      }
    }
    return activeTargets.size;
  }

  function localAwaitedCount(agentId: string): number {
    const activeTargets = new Set<string>();
    const visited = new Set<string>([agentId]);
    for (const watch of outgoingWatches(agentId)) {
      if (watch.record.targetServerId !== null) continue;
      if (canWatchReachWork(watch, visited, { localOnly: true })) {
        activeTargets.add(watch.record.targetAgentId);
      }
    }
    return activeTargets.size;
  }

  function listAwaitedAgentIds(): string[] {
    const outgoing = new Map<string, Watch[]>();
    for (const watch of watches.values()) {
      const list = outgoing.get(watch.record.subscriberAgentId);
      if (list) list.push(watch);
      else outgoing.set(watch.record.subscriberAgentId, [watch]);
    }
    const busy: string[] = [];
    for (const [subscriberId, subscriberWatches] of outgoing) {
      const visited = new Set<string>([subscriberId]);
      if (subscriberWatches.some((watch) => canWatchReachWork(watch, visited, { outgoing }))) {
        busy.push(subscriberId);
      }
    }
    return busy;
  }

  function emitAwaitedChange(subscriberAgentId: string): void {
    for (const listener of awaitedListeners) {
      try {
        listener(subscriberAgentId);
      } catch (error) {
        deps.logger.error({ err: error }, "Awaited agents listener failed");
      }
    }
  }

  function triggerRecheck(watch: Watch): void {
    if (watch.managed) {
      watch.managed.recheck();
      return;
    }
    watch.recheckPending = true;
    watch.wakeRecheck?.();
  }

  /**
   * Recomputes `awaitedCount` for every subscriber whose count may have changed and notifies
   * listeners. When a subscriber's count drops to 0, triggers recheck on watches targeting it.
   */
  function refreshAwaitedCounts(seedAgentIds?: Iterable<string>): void {
    const candidates = new Set<string>();
    if (seedAgentIds) {
      // Walk reverse edges from changed local agents up to all transitive subscribers.
      const queue = [...seedAgentIds];
      const seen = new Set<string>(queue);
      while (queue.length > 0) {
        const current = queue.shift()!;
        candidates.add(current);
        for (const watcher of incomingLocalWatches(current)) {
          const subscriber = watcher.record.subscriberAgentId;
          if (!seen.has(subscriber)) {
            seen.add(subscriber);
            queue.push(subscriber);
          }
        }
      }
    } else {
      for (const id of lastAwaitedCounts.keys()) candidates.add(id);
      for (const id of lastLocalAwaitedCounts.keys()) candidates.add(id);
      for (const watch of watches.values()) candidates.add(watch.record.subscriberAgentId);
    }

    for (const subscriberId of candidates) {
      const next = awaitedCount(subscriberId);
      const previous = lastAwaitedCounts.get(subscriberId) ?? 0;
      if (next === 0) lastAwaitedCounts.delete(subscriberId);
      else lastAwaitedCounts.set(subscriberId, next);

      const nextLocal = localAwaitedCount(subscriberId);
      const previousLocal = lastLocalAwaitedCounts.get(subscriberId) ?? 0;
      if (nextLocal === 0) lastLocalAwaitedCounts.delete(subscriberId);
      else lastLocalAwaitedCounts.set(subscriberId, nextLocal);

      if (next !== previous || nextLocal !== previousLocal) {
        emitAwaitedChange(subscriberId);
        if (next === 0) {
          for (const watcher of incomingLocalWatches(subscriberId)) {
            triggerRecheck(watcher);
          }
        }
      }
    }
  }

  function oldestPending(subscriberId: string): Watch | undefined {
    let oldest: Watch | undefined;
    let first = Infinity;
    for (const watch of outgoingWatches(subscriberId)) {
      const next = watch.pendingPermissionOrdinal ?? watch.managed?.head()?.ordinal;
      if (next !== undefined && next < first) {
        first = next;
        oldest = watch;
      }
    }
    return oldest;
  }

  function ensureEventHooks(): void {
    if (closed) return;
    if (!unsubscribeEnqueued) {
      unsubscribeEnqueued = deps.messages().onEnqueued(({ recipientId, source }) => {
        if (source?.kind === "agent-message") {
          const watch = watches.get(
            edgeKey(recipientId, source.agentId, normalizeServerId(source.serverId)),
          );
          if (watch && !watch.managed) watch.reportTracker.markReported();
        }
        // Any queued message for a local watched target makes it active for non-sender observers.
        const watchers = incomingLocalWatches(recipientId);
        if (watchers.length > 0) {
          for (const watcher of watchers) {
            if (
              source?.kind !== "agent-notification" ||
              source.agentId !== watcher.record.subscriberAgentId
            ) {
              watcher.wasActive = true;
            }
          }
          refreshAwaitedCounts([recipientId]);
        }
      });
    }
    if (!unsubscribeQueueChange) {
      unsubscribeQueueChange = deps.messages().onChange((recipientId, hasCapacity) => {
        if (hasCapacity) oldestPending(recipientId)?.capacityWait?.abort();
        for (const watcher of incomingLocalWatches(recipientId)) {
          triggerRecheck(watcher);
        }
        refreshAwaitedCounts([recipientId]);
      });
    }
    if (!unsubscribeLocalActivity && deps.subscribeLocalActivity) {
      unsubscribeLocalActivity = deps.subscribeLocalActivity((agentId, kind) => {
        const watchers = incomingLocalWatches(agentId);
        if (watchers.length > 0) {
          const hasRootWork = deps.hasLocalRootWork(agentId);
          if (hasRootWork) {
            for (const watcher of watchers) {
              // Only mark active when the target's work is not solely a notification from this subscriber.
              if (!deps.hasLocalRootWork(agentId, new Set([watcher.record.subscriberAgentId])))
                continue;
              watcher.wasActive = true;
              watcher.awaitingInitialRun = false;
              if (!watcher.managed) watcher.pendingHandoff = false;
            }
          } else {
            // Capture cleared dependencies before a count drop can settle an ancestor.
            // Legacy watches instead hold the handoff until they process the event.
            for (const watcher of watchers) {
              if (watcher.managed) watcher.managed.recheck();
              else if (kind === "settled" && watcher.wasActive) watcher.pendingHandoff = true;
            }
          }
        }
        refreshAwaitedCounts([agentId]);
      });
    }
  }

  function stopWatch(watch: Watch): void {
    const key = edgeKey(
      watch.record.subscriberAgentId,
      watch.record.targetAgentId,
      watch.record.targetServerId,
    );
    if (watches.get(key) === watch) {
      watches.delete(key);
    }
    watch.controller.abort();
    watch.wakeRecheck?.();
    watch.wakeForOrder?.();
    if (watch.managed) oldestPending(watch.record.subscriberAgentId)?.wakeForOrder?.();
    refreshAwaitedCounts([watch.record.subscriberAgentId]);
  }

  function isTargetSettledForWatch(watch: Watch, snapshot?: AgentSnapshotPayload | null): boolean {
    if (watch.record.targetServerId !== null) {
      const current = snapshot ?? watch.remoteSnapshot;
      if (!current) return true;
      return !isRemoteSnapshotActive(current);
    }
    const visited = new Set<string>([watch.record.subscriberAgentId]);
    if (deps.hasLocalRootWork(watch.record.targetAgentId, visited)) return false;
    visited.add(watch.record.targetAgentId);
    for (const childWatch of outgoingWatches(watch.record.targetAgentId)) {
      if (canWatchReachWork(childWatch, visited)) return false;
    }
    return true;
  }

  function isDetachedFromParent(
    record: AgentSubscription,
    snapshot?: AgentSnapshotPayload | null,
  ): boolean {
    if (!record.boundToParent || !snapshot) return false;
    const parent = getParentAddressFromLabels(
      snapshot.labels,
      record.targetServerId ?? deps.serverId,
    );
    return parent?.agentId !== record.subscriberAgentId || parent.serverId !== deps.serverId;
  }

  async function delay(signal: AbortSignal, attempt: number): Promise<void> {
    const base = deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    const max = deps.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
    const ms = Math.min(base * 2 ** Math.min(attempt, 5), max);
    try {
      await pause(ms, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }

  async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    let abort!: () => void;
    const cancellation = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return await Promise.race([operation, cancellation]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  async function deliverNotification(input: {
    watch?: Watch;
    subscriberAgentId: string;
    targetAgentId: string;
    targetServerId: string | null;
    title: string;
    reason: SubscriptionNotificationReason;
    lastAssistantMessage: string | null | Promise<string | null>;
    error?: string | null;
    permissionRequest?: AgentSnapshotPayload["pendingPermissions"][number];
    messageId?: string;
    undeliveredMessageId?: string;
    signal?: AbortSignal;
    /** Default true. Set false when only durable enqueue into SQLite should be awaited. */
    awaitDispatch?: boolean;
  }): Promise<void> {
    const serverId = input.targetServerId ?? deps.serverId;
    if (input.watch) input.watch.activeDeliveries += 1;
    try {
      const receipt = await deps.messages().enqueue({
        recipientId: input.subscriberAgentId,
        messageId: input.messageId,
        text: formatSubscriptionNotificationBody({
          targetAgentId: input.targetAgentId,
          serverId,
          title: input.title,
          reason: input.reason,
          lastAssistantMessage: await input.lastAssistantMessage,
          error: input.error,
          permissionRequest: input.permissionRequest,
          undeliveredMessageId: input.undeliveredMessageId,
        }),
        source: {
          kind: "agent-notification",
          agentId: input.targetAgentId,
          serverId,
          title: input.title,
          event: subscriptionNotificationEvents[input.reason],
        },
        activeTurnBehavior: "steer",
        unarchive: false,
      });
      if (input.awaitDispatch === false) return;
      const acknowledged = receipt.dispatched.catch((error) => {
        if (!(error instanceof DOMException) || error.name !== "AbortError") throw error;
      });
      if (input.signal) {
        await abortable(acknowledged, input.signal);
      } else {
        await acknowledged;
      }
    } finally {
      if (input.watch) input.watch.activeDeliveries -= 1;
    }
  }

  /** Only a candidate still waiting for child work may be superseded by a newer turn.
   * Once qualified, the buffer owns the immutable reference until publication. */
  function managedBuffer(watch: Watch) {
    const { subscriberAgentId, targetAgentId } = watch.record;
    let candidate: Omit<FrozenCompletion, "kind" | "ordinal"> | undefined;

    function alreadyCaptured(token: string): boolean {
      return token === watch.latestTurnId || token === watch.record.lastNotifiedTurnId;
    }

    function observeOutcome(
      event: Extract<SubscriptionObservationEvent, { kind: "outcome" }>,
      turnId?: string,
    ) {
      if (event.fromInitial && watch.awaitingInitialRun) return;
      const settled = event.final?.lastSettledTurnId;
      const token = event.turnId ?? settled;
      if (!token || (settled && token !== settled) || alreadyCaptured(token)) return;
      watch.awaitingInitialRun = false;
      candidate = {
        token,
        turnId: turnId ?? (watch.turns?.settledTurnId === token ? token : undefined),
        reason: event.reason ?? (event.status === "error" ? "errored" : "finished"),
      };
    }

    function observeActivity(snapshot: AgentSnapshotPayload | null, turnId?: string) {
      // A duplicate terminal will be ignored, so its start must not reserve a handoff.
      if (turnId && alreadyCaptured(turnId)) return;
      if (!snapshot || snapshot.activeTurn) candidate = undefined;
      if (!snapshot) {
        // The manager emits idle state before the terminal frame. Keep ancestors waiting
        // across that gap, but not across work triggered only by the subscriber.
        watch.pendingHandoff = deps.hasLocalRootWork(targetAgentId, new Set([subscriberAgentId]));
      }
      watch.awaitingInitialRun = false;
    }

    function capture(
      event?: SubscriptionObservationEvent,
      turnId?: string,
    ): BufferedObservation | undefined {
      if (watch.controller.signal.aborted || archivingTargets.has(targetAgentId)) return;
      const snapshot = event?.kind === "outcome" ? event.final : event?.snapshot;
      if (snapshot?.archivedAt) return;
      if (isDetachedFromParent(watch.record, snapshot)) {
        return { kind: "state_change", snapshot: snapshot ?? null };
      }
      switch (event?.kind) {
        case "permission":
          return { ...event, ordinal: ++ordinal };
        case "activity":
          observeActivity(event.snapshot, turnId);
          return;
        case "out_of_band_completed":
          candidate = { reason: "command", token: event.commandId };
          break;
        case "outcome":
          observeOutcome(event, turnId);
          break;
      }
      return qualifyCandidate();
    }

    function qualifyCandidate(): FrozenCompletion | undefined {
      if (!candidate || deps.hasPendingTurnClaim?.(targetAgentId)) return;
      if (candidate.reason !== "command") watch.pendingHandoff = false;
      if (!isTargetSettledForWatch(watch)) return;
      const outcome = candidate;
      candidate = undefined;
      if (outcome.reason !== "command") watch.latestTurnId = outcome.token;
      if (
        outcome.reason === "finished" &&
        deps.wasTurnTriggeredOnlyByNotificationFrom(targetAgentId, outcome.token, subscriberAgentId)
      ) {
        outcome.reason = "suppressed";
      }
      watch.wasActive = false;
      return { kind: "completion", ordinal: ++ordinal, ...outcome };
    }
    return createObservationBuffer(
      watch.controller.signal,
      deps.holdPermissionNotices,
      capture,
      () => refreshAwaitedCounts([subscriberAgentId]),
    );
  }

  async function attachWatch(
    record: AgentSubscription,
    options: { initiallyActive: boolean; awaitingInitialRun: boolean; restoring?: boolean },
  ): Promise<Watch> {
    const key = edgeKey(record.subscriberAgentId, record.targetAgentId, record.targetServerId);
    const existing = watches.get(key);
    if (existing) {
      if (existing.managed) return existing;
      existing.record = { ...record };
      if (options.initiallyActive) existing.wasActive = true;
      if (options.awaitingInitialRun) existing.awaitingInitialRun = true;
      if (record.targetServerId !== null && options.initiallyActive) existing.remoteActive = true;
      refreshAwaitedCounts([record.subscriberAgentId]);
      return existing;
    }

    const watch: Watch = {
      record: { ...record },
      controller: new AbortController(),
      reportTracker: createReportTracker({ remote: record.targetServerId !== null }),
      wasActive: options.initiallyActive,
      awaitingInitialRun: options.awaitingInitialRun,
      remoteActive: record.targetServerId !== null && options.initiallyActive,
      remoteSnapshot: null,
      latestSnapshot: null,
      latestTurnId: undefined,
      activeDeliveries: 0,
      pendingHandoff: false,
      recheckPending: false,
    };
    if (record.managedCompletion) {
      watch.managed = managedBuffer(watch);
      const finalizedTurnIds = deps.retainManagedFinalizedTurns?.(
        record.targetAgentId,
        watch.controller.signal,
      );
      if (finalizedTurnIds) {
        watch.turns = { finalizedTurnIds, recheck: watch.managed.recheck };
      }
    }
    watches.set(key, watch);
    refreshAwaitedCounts([record.subscriberAgentId]);

    let opened: SubscriptionObservationSession | undefined;
    if (watch.managed && !options.restoring) {
      try {
        opened = await deps.open(watch.record, watch.controller.signal, undefined, watch.managed);
      } catch (error) {
        stopWatch(watch);
        throw error;
      }
    }
    watch.task = runWatch(watch, opened).catch((error) => {
      deps.logger.error(
        { err: error, subscriptionId: watch.record.id },
        "Agent subscription failed",
      );
    });
    tasks.add(watch.task);
    void watch.task.then(() => tasks.delete(watch.task!));
    return watch;
  }

  async function removeSubscriptionAndStop(watch: Watch): Promise<void> {
    await deps.store.remove(watch.record.id);
    stopWatch(watch);
  }

  async function persistLastNotified(watch: Watch, token: string): Promise<void> {
    await deps.store.updateLastNotifiedTurnId(watch.record.id, token);
    watch.record.lastNotifiedTurnId = token;
  }

  async function runWatch(
    watch: Watch,
    observation?: SubscriptionObservationSession,
  ): Promise<void> {
    const signal = watch.controller.signal;
    const deliveredPermissions = new Set<string>();
    let pendingNext: Promise<BufferedObservation> | undefined;
    let retries = 0;
    let warned = false;

    /** The reply only enriches a notice, so a read that keeps failing does not hold it back. */
    async function readTurnReply(turnId: string | undefined): Promise<string | null> {
      for (let attempt = 0; attempt < REPLY_READ_ATTEMPTS; attempt++) {
        if (attempt > 0) await delay(signal, attempt - 1);
        signal.throwIfAborted();
        try {
          return (await observation?.readTurnReply(turnId)) ?? null;
        } catch (error) {
          deps.logger.warn(
            { err: error, subscriptionId: watch.record.id, turnId },
            "Failed to read the reply for an agent notification",
          );
        }
      }
      return null;
    }

    async function notifySubscriber(notice: {
      reason: SubscriptionNotificationReason;
      title: string;
      messageId: string;
      reply?: { turnId: string | undefined };
      error?: string | null;
      permissionRequest?: AgentSnapshotPayload["pendingPermissions"][number];
    }): Promise<void> {
      const { reply, messageId, ...content } = notice;
      await deliverNotification({
        watch,
        subscriberAgentId: watch.record.subscriberAgentId,
        targetAgentId: watch.record.targetAgentId,
        targetServerId: watch.record.targetServerId,
        ...content,
        lastAssistantMessage: reply ? abortable(readTurnReply(reply.turnId), signal) : null,
        messageId: `${watch.record.id}:${messageId}`,
        signal,
        awaitDispatch: !watch.managed,
      });
    }

    async function nextEvent(): Promise<BufferedObservation | "recheck" | undefined> {
      try {
        observation ??= await deps.open(
          watch.record,
          signal,
          watch.managed ? undefined : watch.reportTracker,
          watch.managed,
        );
        if (watch.managed) return await observation.next();
        if (watch.recheckPending) {
          watch.recheckPending = false;
          return "recheck";
        }
        if (!pendingNext) {
          pendingNext = observation.next();
          pendingNext.catch(() => undefined);
        }
        const observed = abortable(pendingNext, signal);
        observed.catch(() => undefined);
        const recheck = new Promise<"recheck">((resolve) => {
          watch.wakeRecheck = () => resolve("recheck");
        });
        try {
          const result = await Promise.race([observed, recheck]);
          if (result === "recheck") {
            watch.recheckPending = false;
          } else {
            pendingNext = undefined;
          }
          retries = 0;
          warned = false;
          return result;
        } finally {
          watch.wakeRecheck = undefined;
        }
      } catch (error) {
        pendingNext = undefined;
        await observation?.close().catch(() => undefined);
        observation = undefined;
        if (signal.aborted) return undefined;
        if (error instanceof HostObservationError && watch.record.targetServerId !== null) {
          if (error.reason === "removed") {
            if (await deps.callerIsActive(watch.record.subscriberAgentId)) {
              await notifySubscriber({
                title: watch.remoteSnapshot?.title ?? watch.record.targetAgentId,
                reason: "host removed",
                messageId: "host-removed",
              });
            }
            await removeSubscriptionAndStop(watch);
            return undefined;
          }
          // Transient offline blip ("connecting" or "unreachable"): retry with backoff forever.
          watch.remoteActive = false;
          refreshAwaitedCounts([watch.record.subscriberAgentId]);
          await delay(signal, retries++);
          return undefined;
        }
        throw error;
      }
    }

    /**
     * COMPAT(remoteSettledTurnId): remove after 2027-02-01. A host that starts naming its settled
     * turns replaces the token saved from its older version. The two cannot be compared.
     */
    async function replaceLegacyToken(snapshot: AgentSnapshotPayload): Promise<void> {
      const settledTurnId = snapshot.lastSettledTurnId;
      if (
        watch.wasActive ||
        settledTurnId === undefined ||
        isLegacySettledToken(settledTurnId) ||
        !isLegacySettledToken(watch.record.lastNotifiedTurnId)
      ) {
        return;
      }
      await persistLastNotified(watch, settledTurnId ?? NO_SETTLED_TURN);
    }

    function markSettledWithoutNotify(): void {
      watch.wasActive = false;
      watch.awaitingInitialRun = false;
      refreshAwaitedCounts([watch.record.subscriberAgentId]);
    }

    async function shouldSuppressSettledIdle(input: {
      token: string | undefined;
      fromInitial?: true;
      liveOutcome?: boolean;
    }): Promise<boolean> {
      const { token } = input;
      if (!watch.wasActive && !input.liveOutcome) {
        const missedAcrossRestart =
          Boolean(input.fromInitial) &&
          token !== undefined &&
          token !== watch.record.lastNotifiedTurnId &&
          watch.record.lastNotifiedTurnId !== null;
        if (!missedAcrossRestart) {
          refreshAwaitedCounts([watch.record.subscriberAgentId]);
          return true;
        }
      }
      if (token && token === watch.record.lastNotifiedTurnId) {
        markSettledWithoutNotify();
        return true;
      }
      const isNotificationLoop =
        watch.record.targetServerId === null &&
        deps.wasTurnTriggeredOnlyByNotificationFrom(
          watch.record.targetAgentId,
          token,
          watch.record.subscriberAgentId,
        );
      if (isNotificationLoop || watch.reportTracker.isReported(token)) {
        if (token) await persistLastNotified(watch, token);
        markSettledWithoutNotify();
        return true;
      }
      return false;
    }

    // A watch can outlive a rename. Refresh snapshot titles only for local targets.
    async function watchTitle(
      snapshotTitle: string | null | undefined,
      info?: LocalTargetInfo | null,
    ) {
      if (watch.record.targetServerId === null && info === undefined) {
        info = await deps.getLocalTargetInfo(watch.record.targetAgentId);
      }
      return info?.title ?? snapshotTitle ?? watch.record.targetAgentId;
    }

    async function handleSettledIdle(input: {
      localInfo?: LocalTargetInfo | null;
      snapshot: AgentSnapshotPayload | null;
      turnId: string | undefined;
      fromInitial?: true;
      liveOutcome?: boolean;
    }): Promise<void> {
      if (watch.awaitingInitialRun && input.fromInitial && !input.turnId) {
        return;
      }
      if (!isTargetSettledForWatch(watch, input.snapshot)) {
        watch.wasActive = true;
        if (watch.record.targetServerId !== null && input.snapshot) {
          watch.remoteActive = true;
          watch.remoteSnapshot = input.snapshot;
        }
        watch.latestSnapshot = input.snapshot;
        if (input.turnId) watch.latestTurnId = input.turnId;
        refreshAwaitedCounts([watch.record.subscriberAgentId]);
        return;
      }

      if (watch.record.targetServerId !== null) {
        watch.remoteActive = false;
        if (input.snapshot) watch.remoteSnapshot = input.snapshot;
      }

      const commandId = watch.pendingCommandId;
      const token = input.turnId ?? watch.latestTurnId;
      if (!commandId && (await shouldSuppressSettledIdle({ ...input, token }))) {
        return;
      }

      const title = await watchTitle(
        input.snapshot?.title ?? watch.latestSnapshot?.title,
        input.localInfo,
      );
      await deliverFinished(title, token, commandId);
      watch.pendingCommandId = undefined;
      watch.awaitingInitialRun = false;
      watch.latestTurnId = undefined;
      watch.wasActive = !isTargetSettledForWatch(watch);
      if (watch.record.targetServerId !== null && watch.remoteSnapshot) {
        watch.remoteActive = isRemoteSnapshotActive(watch.remoteSnapshot);
      }
      refreshAwaitedCounts([watch.record.subscriberAgentId]);
    }

    async function deliverFinished(
      title: string,
      turnId: string | undefined,
      commandId: string | undefined,
    ) {
      const deliveryToken = commandId ?? turnId ?? `settled:${Date.now()}`;
      await notifySubscriber({
        title,
        reason: "finished",
        reply: commandId ? undefined : { turnId },
        messageId: commandId ? `command:${commandId}` : `idle:${deliveryToken}`,
      });
      signal.throwIfAborted();
      if (!commandId) await persistLastNotified(watch, deliveryToken);
    }

    async function handleRemoteClosure(snapshot: AgentSnapshotPayload | null): Promise<boolean> {
      if (watch.record.targetServerId === null) return false;
      const deleted = snapshot === null;
      const archived = Boolean(snapshot?.archivedAt);
      if (!deleted && !archived) return false;

      const reason: SubscriptionNotificationReason = deleted ? "was deleted" : "was archived";
      const wasActiveBeforeClose =
        watch.wasActive || watch.remoteActive || watch.awaitingInitialRun;

      if (wasActiveBeforeClose && (await deps.callerIsActive(watch.record.subscriberAgentId))) {
        await notifySubscriber({
          title: await watchTitle(snapshot?.title ?? watch.remoteSnapshot?.title),
          reason,
          messageId: `closed:${reason}`,
        });
      }
      await removeSubscriptionAndStop(watch);
      return true;
    }

    async function settleStateIfReady(snapshot: AgentSnapshotPayload | null): Promise<void> {
      const info =
        watch.record.targetServerId === null
          ? await deps.getLocalTargetInfo(watch.record.targetAgentId)
          : null;
      if (info?.status === "error") {
        return;
      }
      if (
        watch.latestTurnId !== undefined &&
        info?.lastSettledTurnId &&
        info.lastSettledTurnId !== watch.latestTurnId
      ) {
        return;
      }
      await handleSettledIdle({
        localInfo: info,
        snapshot,
        turnId: (info ?? snapshot)?.lastSettledTurnId ?? watch.latestTurnId,
      });
    }

    function handleActivityEvent(): void {
      watch.pendingCommandId = undefined;
      watch.awaitingInitialRun = false;
      watch.latestTurnId = undefined;
      if (
        watch.record.targetServerId !== null ||
        deps.hasLocalRootWork(watch.record.targetAgentId, new Set([watch.record.subscriberAgentId]))
      ) {
        watch.wasActive = true;
      }
      if (watch.record.targetServerId !== null) {
        watch.remoteActive = true;
      }
      refreshAwaitedCounts([watch.record.subscriberAgentId]);
    }

    async function handleStateChangeEvent(
      event: Extract<SubscriptionObservationEvent, { kind: "state_change" }>,
    ): Promise<void> {
      const { snapshot } = event;
      if (snapshot) watch.latestSnapshot = snapshot;
      if (watch.record.targetServerId !== null && snapshot) {
        if (isRemoteSnapshotActive(snapshot)) {
          watch.wasActive = true;
          watch.remoteActive = true;
          refreshAwaitedCounts([watch.record.subscriberAgentId]);
          return;
        }
        watch.remoteActive = false;
      }
      const isLocalNonIdleSnapshot =
        watch.record.targetServerId === null &&
        snapshot !== null &&
        (snapshot.status === "running" ||
          snapshot.status === "initializing" ||
          snapshot.status === "error" ||
          snapshot.pendingPermissions.length > 0);
      if (isLocalNonIdleSnapshot || !watch.wasActive || !isTargetSettledForWatch(watch, snapshot)) {
        refreshAwaitedCounts([watch.record.subscriberAgentId]);
        return;
      }
      await settleStateIfReady(snapshot);
    }

    async function handlePermissionEvent(
      event: Extract<SubscriptionObservationEvent, { kind: "permission" }>,
    ): Promise<void> {
      watch.wasActive = true;
      watch.awaitingInitialRun = false;
      if (watch.record.targetServerId !== null) watch.remoteActive = true;
      refreshAwaitedCounts([watch.record.subscriberAgentId]);
      const requests = event.snapshot.pendingPermissions;
      for (const id of deliveredPermissions) {
        if (!requests.some((request) => request.id === id)) deliveredPermissions.delete(id);
      }
      for (const request of requests) {
        if (signal.aborted) return;
        if (deliveredPermissions.has(request.id)) continue;
        await notifySubscriber({
          title: await watchTitle(event.snapshot.title),
          reason: "needs permission",
          reply: { turnId: undefined },
          permissionRequest: request,
          messageId: `permission:${request.id}`,
        });
        deliveredPermissions.add(request.id);
      }
    }

    function resolveErrorToken(
      event: Extract<SubscriptionObservationEvent, { kind: "outcome" }>,
      errorDetail: string | null,
    ): string {
      if (event.turnId) return event.turnId;
      if (event.final?.updatedAt) return `err:${event.final.updatedAt}:${errorDetail ?? ""}`;
      return `err:${errorDetail ?? ""}`;
    }

    async function handleErrorOutcomeEvent(
      event: Extract<SubscriptionObservationEvent, { kind: "outcome" }>,
    ): Promise<void> {
      const archivingLocalCancel =
        watch.record.targetServerId === null &&
        event.reason === "was canceled" &&
        archivingTargets.has(watch.record.targetAgentId);
      if (archivingLocalCancel || (watch.awaitingInitialRun && event.fromInitial)) {
        return;
      }
      const errorDetail = event.error ?? event.final?.lastError ?? null;
      const token = resolveErrorToken(event, errorDetail);
      if (!watch.wasActive && !event.turnId && !event.fromInitial) {
        refreshAwaitedCounts([watch.record.subscriberAgentId]);
        return;
      }
      if (token === watch.record.lastNotifiedTurnId) {
        markSettledWithoutNotify();
        return;
      }
      const reason: SubscriptionNotificationReason =
        event.reason === "was canceled" ? "was canceled" : "errored";
      await notifySubscriber({
        title: await watchTitle(event.final?.title),
        reason,
        reply: { turnId: event.turnId },
        error: errorDetail,
        messageId: `${reason}:${token}`,
      });
      signal.throwIfAborted();
      await persistLastNotified(watch, token);
      watch.awaitingInitialRun = false;
      watch.wasActive = !isTargetSettledForWatch(watch, event.final);
      if (watch.record.targetServerId !== null) {
        watch.remoteActive = event.final ? isRemoteSnapshotActive(event.final) : false;
      }
      refreshAwaitedCounts([watch.record.subscriberAgentId]);
    }

    async function handleOutcomeEvent(
      event: Extract<SubscriptionObservationEvent, { kind: "outcome" }>,
    ): Promise<void> {
      watch.pendingCommandId = undefined;
      if (event.final) watch.latestSnapshot = event.final;
      if (event.turnId) {
        watch.latestTurnId = event.turnId;
        watch.reportTracker.forgetTurnsBefore(event.turnId);
      }
      if (event.status === "error" || event.reason === "was canceled") {
        await handleErrorOutcomeEvent(event);
        return;
      }
      await handleSettledIdle({
        snapshot: event.final,
        turnId: event.turnId,
        fromInitial: event.fromInitial,
        liveOutcome: !event.fromInitial,
      });
    }

    async function processEvent(event: SubscriptionObservationEvent | "recheck"): Promise<boolean> {
      if (!(await deps.callerIsActive(watch.record.subscriberAgentId))) {
        await removeSubscriptionAndStop(watch);
        return true;
      }
      if (
        watch.record.targetServerId === null &&
        archivingTargets.has(watch.record.targetAgentId)
      ) {
        return false;
      }
      if (event === "recheck") {
        if (watch.wasActive && isTargetSettledForWatch(watch)) {
          await settleStateIfReady(watch.latestSnapshot);
        } else {
          refreshAwaitedCounts([watch.record.subscriberAgentId]);
        }
        return false;
      }

      const snapshot = event.kind === "outcome" ? event.final : event.snapshot;
      if (snapshot) {
        if (watch.record.targetServerId !== null) watch.remoteSnapshot = snapshot;
        if (isDetachedFromParent(watch.record, snapshot)) {
          await removeSubscriptionAndStop(watch);
          return true;
        }
        if (watch.record.targetServerId !== null) await replaceLegacyToken(snapshot);
      }
      if (
        (event.kind === "state_change" || event.kind === "outcome") &&
        (await handleRemoteClosure(snapshot))
      ) {
        return true;
      }

      if (event.kind === "out_of_band_completed") {
        watch.pendingCommandId = event.commandId;
        watch.latestTurnId = undefined;
        await handleSettledIdle({ snapshot: event.snapshot, turnId: undefined });
      } else if (event.kind === "activity") {
        handleActivityEvent();
      } else if (event.kind === "state_change") {
        await handleStateChangeEvent(event);
      } else if (event.kind === "permission") {
        await handlePermissionEvent(event);
      } else {
        await handleOutcomeEvent(event);
      }
      return false;
    }

    async function waitForOrder(): Promise<void> {
      while (!signal.aborted && oldestPending(watch.record.subscriberAgentId) !== watch) {
        await new Promise<void>((resolve) => {
          watch.wakeForOrder = resolve;
        });
        watch.wakeForOrder = undefined;
      }
      signal.throwIfAborted();
    }

    async function transfer(event: FrozenCompletion): Promise<boolean> {
      const record = watch.record;
      const { subscriberAgentId, targetAgentId } = record;
      await waitForOrder();
      if (!(await deps.callerIsActive(subscriberAgentId))) {
        await removeSubscriptionAndStop(watch);
        return true;
      }
      signal.throwIfAborted();
      const { reason, token, turnId } = event;
      if (reason === "suppressed") {
        await persistLastNotified(watch, token);
      } else if (reason === "command") {
        await deliverFinished(await watchTitle(undefined), undefined, token);
      } else {
        const title = await watchTitle(undefined);
        signal.throwIfAborted();
        const result = deps.messages().enqueueManagedCompletion(
          {
            recipientId: subscriberAgentId,
            messageId: `${record.id}:${reason === "finished" ? "idle" : reason}:${token}`,
            text: formatSubscriptionNotificationBody({
              targetAgentId,
              serverId: deps.serverId,
              title,
              reason,
              lastAssistantMessage: null,
              managedCompletion: { turnId },
            }),
            source: {
              kind: "agent-notification",
              agentId: targetAgentId,
              serverId: deps.serverId,
              title,
              event: subscriptionNotificationEvents[reason],
              managedCompletion: true,
            },
          },
          (message) => {
            const status = deps.commitManagedCompletion!(record, token, message);
            if (status !== "full") record.lastNotifiedTurnId = token;
            return status;
          },
        );
        if (result === "full") {
          const wait = new AbortController();
          watch.capacityWait = wait;
          await delay(AbortSignal.any([signal, wait.signal]), retries++);
          watch.capacityWait = undefined;
          return false;
        }
      }
      watch.managed!.transferred();
      retries = 0;
      warned = false;
      oldestPending(subscriberAgentId)?.wakeForOrder?.();
      refreshAwaitedCounts([subscriberAgentId]);
      return false;
    }

    let retryEvent: SubscriptionObservationEvent | "recheck" | undefined;

    async function runStep(): Promise<boolean> {
      const event = retryEvent ?? (await nextEvent());
      if (!event || signal.aborted) return false;
      if (event !== "recheck" && event.kind === "completion") return transfer(event);
      retryEvent = event;
      if (event !== "recheck" && event.kind === "permission" && event.ordinal !== undefined) {
        watch.pendingPermissionOrdinal = event.ordinal;
        await waitForOrder();
      }
      const hadPendingHandoff =
        watch.pendingHandoff &&
        (event === "recheck" || event.kind === "outcome" || event.kind === "state_change");
      try {
        const done = await processEvent(event);
        if (watch.pendingPermissionOrdinal !== undefined) {
          watch.pendingPermissionOrdinal = undefined;
          oldestPending(watch.record.subscriberAgentId)?.wakeForOrder?.();
          refreshAwaitedCounts([watch.record.subscriberAgentId]);
        }
        retryEvent = undefined;
        retries = 0;
        warned = false;
        return done;
      } finally {
        if (
          hadPendingHandoff &&
          watch.pendingHandoff &&
          (retryEvent === undefined || signal.aborted)
        ) {
          watch.pendingHandoff = false;
          refreshAwaitedCounts([watch.record.subscriberAgentId]);
        }
      }
    }

    try {
      while (!signal.aborted) {
        try {
          if (await runStep()) return;
        } catch (error) {
          if (signal.aborted) return;
          if (!warned) {
            deps.logger.warn(
              { err: error, subscriptionId: watch.record.id },
              "Retrying agent subscription step",
            );
            warned = true;
          }
          await delay(signal, retries++);
        }
      }
    } finally {
      await observation?.close().catch(() => undefined);
    }
  }

  async function restoreStoredSubscription(record: AgentSubscription): Promise<void> {
    if (!(await deps.callerIsActive(record.subscriberAgentId))) {
      await deps.store.remove(record.id);
      return;
    }
    if (record.targetServerId !== null) {
      await attachWatch(record, {
        initiallyActive: record.lastNotifiedTurnId === null,
        awaitingInitialRun: false,
      });
      return;
    }
    const info = await deps.getLocalTargetInfo(record.targetAgentId);
    if (!info || info.archived) {
      await deps.store.remove(record.id);
      // Target disappeared while daemon was down; notify only if it had never settled.
      if (record.lastNotifiedTurnId === null) {
        const reason: SubscriptionNotificationReason = !info ? "was deleted" : "was archived";
        await deliverNotification({
          subscriberAgentId: record.subscriberAgentId,
          targetAgentId: record.targetAgentId,
          targetServerId: null,
          title: info?.title ?? record.targetAgentId,
          reason,
          lastAssistantMessage: null,
          messageId: `${record.id}:closed:${reason}`,
          awaitDispatch: false,
        });
      }
      return;
    }
    const active =
      deps.hasLocalRootWork(record.targetAgentId, new Set([record.subscriberAgentId])) ||
      (info.lastSettledTurnId !== null && info.lastSettledTurnId !== record.lastNotifiedTurnId) ||
      (record.lastNotifiedTurnId === null && info.status === "error");
    await attachWatch(record, {
      initiallyActive: active,
      awaitingInitialRun: false,
      restoring: true,
    });
  }

  return {
    start: () =>
      serialize(async () => {
        try {
          ensureEventHooks();
          if (deps.paseoHome) {
            await migrateLegacyFinishSubscriptions({
              paseoHome: deps.paseoHome,
              serverId: deps.serverId,
              store: deps.store,
              logger: deps.logger,
              onLegacyUndelivered: async (notice) => {
                if (!(await deps.callerIsActive(notice.callerAgentId))) return;
                await deliverNotification({
                  subscriberAgentId: notice.callerAgentId,
                  targetAgentId: notice.childAgentId,
                  targetServerId: notice.serverId,
                  title: notice.childAgentId,
                  reason: notice.reason === "deleted" ? "was deleted" : "was archived",
                  lastAssistantMessage: null,
                  undeliveredMessageId: notice.messageId,
                  messageId: notice.messageId
                    ? `undelivered:${notice.childAgentId}:${notice.messageId}`
                    : undefined,
                  awaitDispatch: false,
                });
              },
            });
          }

          const stored = await deps.store.list();
          for (const record of stored) {
            await restoreStoredSubscription(record);
          }
        } finally {
          recovering = false;
          refreshAwaitedCounts();
        }
      }),

    subscribe: (input) => {
      registering.set(input.subscriberAgentId, (registering.get(input.subscriberAgentId) ?? 0) + 1);
      return serialize(async () => {
        if (closed) throw new Error("Agent subscriptions are closed");
        ensureEventHooks();
        const targetServerId = normalizeServerId(input.targetServerId);
        const { initialState } = input;
        if (
          input.managedCompletion &&
          (targetServerId || !input.boundToParent || !deps.commitManagedCompletion)
        ) {
          throw new Error("Managed completions require a local parent and durable publication");
        }
        const existing = await deps.store.get(
          input.subscriberAgentId,
          input.targetAgentId,
          targetServerId,
        );
        if (input.managedCompletion && existing && !existing.managedCompletion) {
          throw new Error("Existing subscription is not a managed completion watch");
        }
        if (existing?.managedCompletion) {
          await attachWatch(existing, { initiallyActive: false, awaitingInitialRun: false });
          return existing;
        }
        const boundToParent = input.boundToParent ?? existing?.boundToParent ?? false;
        const record = await deps.store.upsert({
          subscriberAgentId: input.subscriberAgentId,
          targetAgentId: input.targetAgentId,
          targetServerId,
          boundToParent,
          managedCompletion: input.managedCompletion,
          ...(initialState.kind === "idle"
            ? { lastNotifiedTurnId: remoteSettledToken(initialState.settled) ?? NO_SETTLED_TURN }
            : {}),
        });
        try {
          await attachWatch(record, {
            initiallyActive: initialState.kind === "active" || initialState.kind === "starting",
            awaitingInitialRun: initialState.kind === "starting",
          });
        } catch (error) {
          if (!existing) await deps.store.remove(record.id);
          throw error;
        }
        return record;
      }).finally(() => {
        const remaining = (registering.get(input.subscriberAgentId) ?? 1) - 1;
        if (remaining > 0) registering.set(input.subscriberAgentId, remaining);
        else registering.delete(input.subscriberAgentId);
      });
    },

    unsubscribe: (input) =>
      serialize(async () => {
        const targetServerId = normalizeServerId(input.targetServerId);
        const removed = await deps.store.removeEdge(
          input.subscriberAgentId,
          input.targetAgentId,
          targetServerId,
        );
        const key = edgeKey(input.subscriberAgentId, input.targetAgentId, targetServerId);
        const watch = watches.get(key);
        if (watch) stopWatch(watch);
        return removed;
      }),

    isSubscribed(input) {
      const targetServerId = normalizeServerId(input.targetServerId);
      return watches.has(edgeKey(input.subscriberAgentId, input.targetAgentId, targetServerId));
    },

    async listBySubscriber(subscriberAgentId) {
      const records = await deps.store.listBySubscriber(subscriberAgentId);
      const views: AgentSubscriptionView[] = [];
      for (const record of records) {
        if (record.targetServerId === null) {
          const info = await deps.getLocalTargetInfo(record.targetAgentId);
          views.push({
            agentId: record.targetAgentId,
            ...(info?.title ? { title: info.title } : {}),
            ...(info ? { targetStatus: info.status, targetWaitingOn: info.waitingOn } : {}),
            boundToParent: record.boundToParent,
            createdAt: record.createdAt,
          });
        } else {
          const watch = watches.get(
            edgeKey(record.subscriberAgentId, record.targetAgentId, record.targetServerId),
          );
          const snapshot = watch?.remoteSnapshot;
          views.push({
            agentId: record.targetAgentId,
            serverId: record.targetServerId,
            ...(snapshot?.title ? { title: snapshot.title } : {}),
            ...(snapshot
              ? {
                  targetStatus: snapshot.status,
                  ...(snapshot.waitingOn !== undefined
                    ? { targetWaitingOn: snapshot.waitingOn }
                    : {}),
                }
              : {}),
            boundToParent: record.boundToParent,
            createdAt: record.createdAt,
          });
        }
      }
      return views;
    },

    awaitedCount,
    localAwaitedCount,
    managedTurnObserver(targetAgentId) {
      for (const watch of watches.values()) {
        if (watch.turns && watch.record.targetAgentId === targetAgentId) return watch.turns;
      }
    },
    listAwaitedAgentIds,

    onAwaitedChange(listener) {
      awaitedListeners.add(listener);
      return () => awaitedListeners.delete(listener);
    },

    hasPendingForCaller(agentId) {
      if (recovering || registering.has(agentId) || awaitedCount(agentId) > 0) return true;
      for (const watch of outgoingWatches(agentId)) {
        if (watch.activeDeliveries > 0) return true;
      }
      return false;
    },

    onAgentDetached: (targetAgentId) =>
      serialize(async () => {
        if (closed) return;
        const removed = await deps.store.removeParentBoundForTarget(targetAgentId, null);
        for (const record of removed) {
          const watch = watches.get(
            edgeKey(record.subscriberAgentId, record.targetAgentId, record.targetServerId),
          );
          if (watch) stopWatch(watch);
        }
      }),

    beginAgentArchive(targetAgentId) {
      archivingTargets.set(targetAgentId, (archivingTargets.get(targetAgentId) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const remaining = (archivingTargets.get(targetAgentId) ?? 1) - 1;
        if (remaining > 0) {
          archivingTargets.set(targetAgentId, remaining);
        } else {
          archivingTargets.delete(targetAgentId);
          for (const watcher of incomingLocalWatches(targetAgentId)) {
            triggerRecheck(watcher);
          }
        }
      };
    },

    onAgentClosed: (input) =>
      serialize(async () => {
        if (closed) return;
        // 1. Remove all outgoing subscriptions of the closed agent (it can no longer receive notices).
        const outgoing = await deps.store.removeBySubscriber(input.agentId);
        for (const record of outgoing) {
          const watch = watches.get(
            edgeKey(record.subscriberAgentId, record.targetAgentId, record.targetServerId),
          );
          if (watch) stopWatch(watch);
        }

        // 2. Remove all incoming subscriptions targeting this agent and apply closure notification rules.
        const incoming = await deps.store.removeByTarget(input.agentId, null);
        const reason: SubscriptionNotificationReason =
          input.reason === "deleted" ? "was deleted" : "was archived";
        const title = input.title?.trim() || input.agentId;

        for (const record of incoming) {
          const watch = watches.get(
            edgeKey(record.subscriberAgentId, record.targetAgentId, record.targetServerId),
          );
          if (watch) stopWatch(watch);

          // Rule 1: Self-initiated archive/delete -> silent.
          if (input.actorAgentId && record.subscriberAgentId === input.actorAgentId) {
            continue;
          }
          // Rule 2: Already-idle target -> silent.
          if (!input.wasActive) {
            continue;
          }
          // Avoid duplicating when this subscriber has a queued prompt on the target
          // (which independently emits the #13284 delivery-failure receipt).
          if (input.hasQueuedMessageFrom?.(record.subscriberAgentId)) {
            continue;
          }
          if (!(await deps.callerIsActive(record.subscriberAgentId))) {
            continue;
          }
          // Rule 3: Active/waiting/queued target archived/deleted by someone else -> notify `closed`.
          try {
            await deliverNotification({
              subscriberAgentId: record.subscriberAgentId,
              targetAgentId: input.agentId,
              targetServerId: null,
              title,
              reason,
              lastAssistantMessage: null,
              messageId: `${record.id}:closed:${input.reason}`,
              awaitDispatch: false,
            });
          } catch (error) {
            deps.logger.warn(
              { err: error, subscriptionId: record.id, targetAgentId: input.agentId },
              "Failed to deliver closed subscription notification",
            );
          }
        }
      }),

    async onQueuedMessageDropped(input) {
      if (closed) return;
      if (input.source?.kind !== "agent-message") return;
      if (input.source.serverId && input.source.serverId !== deps.serverId) return;
      if (input.actorAgentId && input.source.agentId === input.actorAgentId) return;
      if (!(await deps.callerIsActive(input.source.agentId))) return;
      const reason: SubscriptionNotificationReason =
        input.reason === "deleted" ? "was deleted" : "was archived";
      const resolvedTitle =
        input.title?.trim() ||
        (await deps.getLocalTargetInfo(input.recipientId))?.title?.trim() ||
        input.recipientId;
      await deliverNotification({
        subscriberAgentId: input.source.agentId,
        targetAgentId: input.recipientId,
        targetServerId: null,
        title: resolvedTitle,
        reason,
        lastAssistantMessage: null,
        undeliveredMessageId: input.messageId,
        messageId: `undelivered:${input.recipientId}:${input.messageId}`,
        awaitDispatch: false,
      });
    },

    async close() {
      closed = true;
      unsubscribeEnqueued?.();
      unsubscribeEnqueued = undefined;
      unsubscribeQueueChange?.();
      unsubscribeQueueChange = undefined;
      unsubscribeLocalActivity?.();
      unsubscribeLocalActivity = undefined;
      await mutations;
      for (const watch of watches.values()) {
        watch.controller.abort();
        watch.wakeRecheck?.();
        watch.wakeForOrder?.();
      }
      await mutations;
      await Promise.all(tasks);
      watches.clear();
      lastAwaitedCounts.clear();
    },
  };
}
