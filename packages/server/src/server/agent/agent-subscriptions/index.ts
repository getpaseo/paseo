import { setTimeout as pause } from "node:timers/promises";
import type { Logger } from "pino";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";

type AgentStatus = AgentSnapshotPayload["status"];
import type {
  AgentMessageDelivery,
  AgentPromptSource,
  RecipientClosureReason,
} from "../agent-messages/index.js";
import { HostObservationError, isRemoteSnapshotActive } from "../host-operations/index.js";
import {
  formatSubscriptionNotificationBody,
  subscriptionNotificationEvents,
  type SubscriptionNotificationReason,
} from "./internal/notification.js";
import type { SubscriptionObservationEvent } from "./internal/observation-buffer.js";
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
  createSqliteAgentSubscriptionStore,
  migrateLegacyFinishSubscriptions,
} from "./internal/sqlite-store.js";
export { createMemoryAgentSubscriptionStore } from "./internal/memory-store.js";
export { createSubscriptionObservation } from "./internal/observation.js";
export { PERMISSION_NOTICE_GRACE_MS } from "./internal/observation-buffer.js";

export interface SubscriptionObservationSession {
  next(): Promise<SubscriptionObservationEvent>;
  readTurnReply(turnId: string | undefined, signal: AbortSignal): Promise<string | null>;
  isCanceled?(notificationKey: string): boolean;
  close(): Promise<void>;
}

/** What agent subscriptions need from message delivery. */
export type SubscriptionMessages = Pick<
  AgentMessageDelivery,
  "enqueue" | "hasPending" | "onEnqueued" | "onChange"
>;

export type SubscriptionReportTracker = Pick<ReportTracker, "onActivity" | "isReported">;

export interface LocalTargetInfo {
  title?: string;
  status: AgentStatus;
  waitingOn: number;
  archived: boolean;
  lastSettledTurnId: string | null;
}

export interface SubscriptionObservation {
  open(
    subscription: AgentSubscription,
    signal: AbortSignal,
    reportTracker?: SubscriptionReportTracker,
  ): Promise<SubscriptionObservationSession>;
  /**
   * True when the local agent has real root work of its own (active turn not triggered solely by
   * notifications from `excludedNotificationFrom`, counted background work including PR watches,
   * provider pending wakeups, pending permissions, or pending queued messages not solely from
   * `excludedNotificationFrom`).
   */
  hasLocalRootWork(agentId: string, excludedNotificationFrom?: ReadonlySet<string>): boolean;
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

export interface SubscribeAgentInput {
  subscriberAgentId: string;
  targetAgentId: string;
  targetServerId?: string | null;
  boundToParent?: boolean;
  /** True when target is known active (e.g., freshly created with initialPrompt or currently running/waiting). */
  initiallyActive?: boolean;
  /** True only when subscribing before an initial turn has started (e.g., `create_agent`). */
  awaitingInitialRun?: boolean;
  /** Initial `lastNotifiedTurnId` when subscribing to an already-settled target so old turns are not replayed. */
  initialSettledTurnId?: string | null;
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
  messages(): SubscriptionMessages;
  callerIsActive(agentId: string): Promise<boolean>;
  serverId: string;
  logger: Logger;
  paseoHome?: string;
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
  readReplyRetryDelayMs?: number;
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
  /** Latest observed snapshot/message/identity while waiting for `waitingOn === 0`. */
  latestSnapshot: AgentSnapshotPayload | null;
  latestMessage: string | null;
  latestNotificationKey: string | undefined;
  latestTurnId: string | undefined;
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
const READ_TURN_REPLY_MAX_ATTEMPTS = 3;
const DEFAULT_READ_REPLY_RETRY_DELAY_MS = 100;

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
    options?: { localOnly?: boolean },
  ): boolean {
    const { targetAgentId, targetServerId } = watch.record;
    if (targetServerId !== null) {
      if (options?.localOnly) return false;
      if (watch.awaitingInitialRun) return true;
      return watch.remoteActive || watch.activeDeliveries > 0;
    }
    if (watch.awaitingInitialRun) return true;
    if (visited.has(targetAgentId)) return false;
    if (watch.pendingHandoff || watch.activeDeliveries > 0) return true;
    if (deps.hasLocalRootWork(targetAgentId, visited)) return true;
    const nextVisited = new Set(visited);
    nextVisited.add(targetAgentId);
    for (const childWatch of outgoingWatches(targetAgentId)) {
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

  function ensureEventHooks(): void {
    if (closed) return;
    if (!unsubscribeEnqueued) {
      unsubscribeEnqueued = deps.messages().onEnqueued(({ recipientId, source }) => {
        if (source?.kind === "agent-message") {
          const watch = watches.get(
            edgeKey(recipientId, source.agentId, normalizeServerId(source.serverId)),
          );
          if (watch) watch.reportTracker.markReported();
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
      unsubscribeQueueChange = deps.messages().onChange((recipientId) => {
        refreshAwaitedCounts([recipientId]);
        for (const watcher of incomingLocalWatches(recipientId)) {
          triggerRecheck(watcher);
        }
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
              if (deps.hasLocalRootWork(agentId, new Set([watcher.record.subscriberAgentId]))) {
                watcher.wasActive = true;
                watcher.awaitingInitialRun = false;
                watcher.pendingHandoff = false;
              }
            }
          } else if (kind === "settled") {
            // Keep subscribers awaiting this target until its in-flight settlement event has been
            // processed and handed off to each subscriber's message queue (preventing premature
            // grandparent settlement in multi-level trees).
            for (const watcher of watchers) {
              if (watcher.wasActive) {
                watcher.pendingHandoff = true;
              }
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
    lastAssistantMessage: string | null;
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
          lastAssistantMessage: input.lastAssistantMessage,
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
      const acknowledged = receipt.dispatched.catch((error) => {
        if (!(error instanceof DOMException) || error.name !== "AbortError") throw error;
      });
      if (input.awaitDispatch === false) {
        return;
      }
      if (input.signal) {
        await abortable(acknowledged, input.signal);
      } else {
        await acknowledged;
      }
    } finally {
      if (input.watch) input.watch.activeDeliveries -= 1;
    }
  }

  function attachWatch(
    record: AgentSubscription,
    options: { initiallyActive: boolean; awaitingInitialRun: boolean },
  ): Watch {
    const key = edgeKey(record.subscriberAgentId, record.targetAgentId, record.targetServerId);
    const existing = watches.get(key);
    if (existing) {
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
      latestMessage: null,
      latestNotificationKey: undefined,
      latestTurnId: undefined,
      activeDeliveries: 0,
      pendingHandoff: false,
      recheckPending: false,
    };
    watches.set(key, watch);
    refreshAwaitedCounts([record.subscriberAgentId]);

    watch.task = runWatch(watch).catch((error) => {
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
    watch.record.lastNotifiedTurnId = token;
    await deps.store.updateLastNotifiedTurnId(watch.record.id, token);
  }

  async function runWatch(watch: Watch): Promise<void> {
    const signal = watch.controller.signal;
    const deliveredPermissions = new Set<string>();
    let observation: SubscriptionObservationSession | undefined;
    let pendingNext: Promise<SubscriptionObservationEvent> | undefined;
    let retries = 0;
    let warned = false;

    async function nextEvent(): Promise<SubscriptionObservationEvent | "recheck" | undefined> {
      try {
        observation ??= await deps.open(watch.record, signal, watch.reportTracker);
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
              await deliverNotification({
                watch,
                subscriberAgentId: watch.record.subscriberAgentId,
                targetAgentId: watch.record.targetAgentId,
                targetServerId: watch.record.targetServerId,
                title: watch.remoteSnapshot?.title ?? watch.record.targetAgentId,
                reason: "host removed",
                lastAssistantMessage: null,
                messageId: `${watch.record.id}:host-removed`,
                signal,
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

    async function pauseForReplyRetry(delayMs: number, originalError: unknown): Promise<void> {
      if (delayMs <= 0) return;
      try {
        await pause(delayMs, undefined, { signal });
      } catch (pauseError) {
        if (!signal.aborted) throw pauseError;
        throw originalError;
      }
    }

    async function readTurnReplyWithRetry(turnId: string | undefined): Promise<string | null> {
      const reader = observation?.readTurnReply;
      if (!reader) return null;
      const baseDelay = deps.readReplyRetryDelayMs ?? DEFAULT_READ_REPLY_RETRY_DELAY_MS;
      for (let attempt = 0; attempt < READ_TURN_REPLY_MAX_ATTEMPTS; attempt++) {
        try {
          return await reader(turnId, signal);
        } catch (error) {
          if (signal.aborted) throw error;
          if (attempt + 1 >= READ_TURN_REPLY_MAX_ATTEMPTS) {
            deps.logger.warn(
              { err: error, subscriptionId: watch.record.id, turnId },
              "Failed to read settled turn reply; delivering notification without reply text",
            );
            return null;
          }
          await pauseForReplyRetry(baseDelay * (attempt + 1), error);
        }
      }
      return null;
    }

    async function rebaselineLegacyRemoteTokenIfNeeded(
      snapshot: AgentSnapshotPayload | null,
    ): Promise<void> {
      // COMPAT(remoteSettledTurnId): added in v0.23.0, remove after 2027-02-01 once
      // persisted remote:<updatedAt> subscription rows have aged out.
      if (
        watch.record.targetServerId !== null &&
        watch.record.lastNotifiedTurnId?.startsWith("remote:") &&
        snapshot !== null &&
        snapshot.lastSettledTurnId !== undefined
      ) {
        await persistLastNotified(watch, snapshot.lastSettledTurnId ?? "settled:initial");
      }
    }

    function resolveOutcomeIdentity(input: {
      notificationKey?: string;
      turnId?: string;
      snapshot: AgentSnapshotPayload | null;
    }): { notificationKey: string | undefined; replyTurnId: string | undefined } {
      const replyTurnId =
        input.turnId ?? input.snapshot?.lastSettledTurnId ?? watch.latestTurnId ?? undefined;
      const notificationKey =
        input.notificationKey ?? replyTurnId ?? watch.latestNotificationKey ?? undefined;
      return { notificationKey, replyTurnId };
    }

    function markSettledWithoutNotify(): void {
      watch.wasActive = false;
      watch.awaitingInitialRun = false;
      refreshAwaitedCounts([watch.record.subscriberAgentId]);
    }

    async function shouldSuppressSettledIdle(input: {
      notificationKey: string | undefined;
      replyTurnId: string | undefined;
      reportedToCaller?: boolean;
    }): Promise<boolean> {
      const { notificationKey, replyTurnId } = input;
      if (!notificationKey) {
        refreshAwaitedCounts([watch.record.subscriberAgentId]);
        return true;
      }
      if (notificationKey === watch.record.lastNotifiedTurnId) {
        markSettledWithoutNotify();
        return true;
      }
      const isNotificationLoop =
        watch.record.targetServerId === null &&
        deps.wasTurnTriggeredOnlyByNotificationFrom(
          watch.record.targetAgentId,
          replyTurnId,
          watch.record.subscriberAgentId,
        );
      const alreadyReported = input.reportedToCaller ?? watch.reportTracker.isReported(replyTurnId);
      if (isNotificationLoop || alreadyReported) {
        await persistLastNotified(watch, notificationKey);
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

    function deferSettlementUntilQuiet(input: {
      snapshot: AgentSnapshotPayload | null;
      lastMessage: string | null;
      notificationKey: string | undefined;
      replyTurnId: string | undefined;
    }): void {
      watch.wasActive = true;
      if (watch.record.targetServerId !== null && input.snapshot) {
        watch.remoteActive = true;
        watch.remoteSnapshot = input.snapshot;
      }
      watch.latestSnapshot = input.snapshot;
      watch.latestMessage = input.lastMessage;
      if (input.notificationKey) watch.latestNotificationKey = input.notificationKey;
      if (input.replyTurnId) watch.latestTurnId = input.replyTurnId;
      refreshAwaitedCounts([watch.record.subscriberAgentId]);
    }

    async function commitSettledDelivery(
      deliveryKey: string,
      snapshot?: AgentSnapshotPayload | null,
    ): Promise<void> {
      signal.throwIfAborted();
      await persistLastNotified(watch, deliveryKey);
      watch.awaitingInitialRun = false;
      watch.latestNotificationKey = undefined;
      watch.latestTurnId = undefined;
      watch.latestMessage = null;
      watch.wasActive = !isTargetSettledForWatch(watch, snapshot);
      if (watch.record.targetServerId !== null) {
        const current = snapshot !== undefined ? snapshot : watch.remoteSnapshot;
        watch.remoteActive = current ? isRemoteSnapshotActive(current) : false;
      }
      refreshAwaitedCounts([watch.record.subscriberAgentId]);
    }

    async function handleSettledIdle(input: {
      localInfo?: LocalTargetInfo | null;
      snapshot: AgentSnapshotPayload | null;
      lastMessage: string | null;
      notificationKey?: string;
      turnId: string | undefined;
      reportedToCaller?: boolean;
      fromInitial?: true;
    }): Promise<void> {
      const { notificationKey, replyTurnId } = resolveOutcomeIdentity(input);
      if (watch.awaitingInitialRun && input.fromInitial && !notificationKey) {
        return;
      }
      if (!isTargetSettledForWatch(watch, input.snapshot)) {
        deferSettlementUntilQuiet({
          snapshot: input.snapshot,
          lastMessage: input.lastMessage,
          notificationKey,
          replyTurnId,
        });
        return;
      }

      if (watch.record.targetServerId !== null) {
        watch.remoteActive = false;
        if (input.snapshot) watch.remoteSnapshot = input.snapshot;
      }

      if (
        await shouldSuppressSettledIdle({
          notificationKey,
          replyTurnId,
          reportedToCaller: input.reportedToCaller,
        })
      ) {
        return;
      }

      const title = await watchTitle(
        input.snapshot?.title ?? watch.latestSnapshot?.title,
        input.localInfo,
      );
      const lastMessage =
        input.lastMessage ?? watch.latestMessage ?? (await readTurnReplyWithRetry(replyTurnId));
      const deliveryKey = notificationKey!;
      const wasCanceled = observation?.isCanceled?.(deliveryKey) === true;
      const reason: SubscriptionNotificationReason = wasCanceled ? "was canceled" : "finished";
      const messageId = wasCanceled
        ? `${watch.record.id}:was canceled:${deliveryKey}`
        : `${watch.record.id}:idle:${deliveryKey}`;
      await deliverNotification({
        watch,
        subscriberAgentId: watch.record.subscriberAgentId,
        targetAgentId: watch.record.targetAgentId,
        targetServerId: watch.record.targetServerId,
        title,
        reason,
        lastAssistantMessage: lastMessage,
        messageId,
        signal,
      });
      await commitSettledDelivery(deliveryKey);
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
        await deliverNotification({
          watch,
          subscriberAgentId: watch.record.subscriberAgentId,
          targetAgentId: watch.record.targetAgentId,
          targetServerId: watch.record.targetServerId,
          title: await watchTitle(snapshot?.title ?? watch.remoteSnapshot?.title),
          reason,
          lastAssistantMessage: null,
          messageId: `${watch.record.id}:closed:${reason}`,
          signal,
        });
      }
      await removeSubscriptionAndStop(watch);
      return true;
    }

    async function settleLocalStateIfReady(input: {
      snapshot: AgentSnapshotPayload | null;
      lastMessage: string | null;
      reportedToCaller?: boolean;
    }): Promise<void> {
      const info =
        watch.record.targetServerId === null
          ? await deps.getLocalTargetInfo(watch.record.targetAgentId)
          : null;
      if (info?.status === "error") {
        return;
      }
      const expectedTurnId = watch.latestTurnId ?? input.snapshot?.lastSettledTurnId ?? undefined;
      if (
        expectedTurnId !== undefined &&
        info?.lastSettledTurnId &&
        info.lastSettledTurnId !== expectedTurnId
      ) {
        return;
      }
      await handleSettledIdle({
        localInfo: info,
        snapshot: input.snapshot,
        lastMessage: input.lastMessage,
        turnId: info?.lastSettledTurnId ?? watch.latestTurnId ?? undefined,
        reportedToCaller: input.reportedToCaller,
      });
    }

    function handleActivityEvent(): void {
      watch.awaitingInitialRun = false;
      watch.latestNotificationKey = undefined;
      watch.latestTurnId = undefined;
      watch.latestMessage = null;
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
      if (event.lastMessage !== null) watch.latestMessage = event.lastMessage;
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
      const hasUnnotifiedSettlement = Boolean(
        snapshot?.lastSettledTurnId &&
        snapshot.lastSettledTurnId !== watch.record.lastNotifiedTurnId,
      );
      if (
        isLocalNonIdleSnapshot ||
        (!watch.wasActive && !hasUnnotifiedSettlement) ||
        !isTargetSettledForWatch(watch, snapshot)
      ) {
        refreshAwaitedCounts([watch.record.subscriberAgentId]);
        return;
      }
      await settleLocalStateIfReady({
        snapshot,
        lastMessage: event.lastMessage,
        reportedToCaller: event.reportedToCaller,
      });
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
        const lastMessage = event.lastMessage ?? (await readTurnReplyWithRetry(undefined));
        await deliverNotification({
          watch,
          subscriberAgentId: watch.record.subscriberAgentId,
          targetAgentId: watch.record.targetAgentId,
          targetServerId: watch.record.targetServerId,
          title: await watchTitle(event.snapshot.title),
          reason: "needs permission",
          lastAssistantMessage: lastMessage,
          permissionRequest: request,
          messageId: `${watch.record.id}:permission:${request.id}`,
          signal,
        });
        deliveredPermissions.add(request.id);
      }
    }

    function resolveErrorToken(
      event: Extract<SubscriptionObservationEvent, { kind: "outcome" }>,
      errorDetail: string | null,
      notificationKey: string | undefined,
    ): string {
      if (notificationKey) return notificationKey;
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
      const { notificationKey, replyTurnId } = resolveOutcomeIdentity({
        notificationKey: event.notificationKey,
        turnId: event.turnId,
        snapshot: event.final,
      });
      if (
        archivingLocalCancel ||
        (watch.awaitingInitialRun && event.fromInitial && !notificationKey)
      ) {
        return;
      }
      const errorDetail = event.error ?? event.final?.lastError ?? null;
      const token = resolveErrorToken(event, errorDetail, notificationKey);
      if (!watch.wasActive && !notificationKey && !event.fromInitial) {
        refreshAwaitedCounts([watch.record.subscriberAgentId]);
        return;
      }
      if (token === watch.record.lastNotifiedTurnId) {
        markSettledWithoutNotify();
        return;
      }
      const reason: SubscriptionNotificationReason =
        event.reason === "was canceled" ? "was canceled" : "errored";
      const lastMessage = event.lastMessage ?? (await readTurnReplyWithRetry(replyTurnId));
      await deliverNotification({
        watch,
        subscriberAgentId: watch.record.subscriberAgentId,
        targetAgentId: watch.record.targetAgentId,
        targetServerId: watch.record.targetServerId,
        title: await watchTitle(event.final?.title),
        reason,
        lastAssistantMessage: lastMessage,
        error: errorDetail,
        messageId: `${watch.record.id}:${reason}:${token}`,
        signal,
      });
      signal.throwIfAborted();
      await persistLastNotified(watch, token);
      watch.awaitingInitialRun = false;
      watch.latestNotificationKey = undefined;
      watch.latestTurnId = undefined;
      watch.latestMessage = null;
      watch.wasActive = !isTargetSettledForWatch(watch, event.final);
      if (watch.record.targetServerId !== null) {
        watch.remoteActive = event.final ? isRemoteSnapshotActive(event.final) : false;
      }
      refreshAwaitedCounts([watch.record.subscriberAgentId]);
    }

    async function handleOutcomeEvent(
      event: Extract<SubscriptionObservationEvent, { kind: "outcome" }>,
    ): Promise<void> {
      if (event.final) watch.latestSnapshot = event.final;
      if (event.lastMessage !== null) watch.latestMessage = event.lastMessage;
      const { notificationKey, replyTurnId } = resolveOutcomeIdentity({
        notificationKey: event.notificationKey,
        turnId: event.turnId,
        snapshot: event.final,
      });
      if (notificationKey) watch.latestNotificationKey = notificationKey;
      if (replyTurnId) watch.latestTurnId = replyTurnId;
      if (event.status === "error" || event.reason === "was canceled") {
        await handleErrorOutcomeEvent(event);
        return;
      }
      await handleSettledIdle({
        snapshot: event.final,
        lastMessage: event.lastMessage,
        notificationKey: event.notificationKey,
        turnId: event.turnId,
        reportedToCaller: event.reportedToCaller,
        fromInitial: event.fromInitial,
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
          await settleLocalStateIfReady({
            snapshot: watch.latestSnapshot,
            lastMessage: watch.latestMessage,
          });
        } else {
          refreshAwaitedCounts([watch.record.subscriberAgentId]);
        }
        return false;
      }

      const snapshot = event.kind === "outcome" ? event.final : event.snapshot;
      if (snapshot) {
        if (watch.record.targetServerId !== null) {
          watch.remoteSnapshot = snapshot;
          await rebaselineLegacyRemoteTokenIfNeeded(snapshot);
        }
        if (isDetachedFromParent(watch.record, snapshot)) {
          await removeSubscriptionAndStop(watch);
          return true;
        }
      }
      if (
        (event.kind === "state_change" || event.kind === "outcome") &&
        (await handleRemoteClosure(snapshot))
      ) {
        return true;
      }

      if (event.kind === "activity") {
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

    let retryEvent: SubscriptionObservationEvent | "recheck" | undefined;

    async function runStep(): Promise<boolean> {
      const event = retryEvent ?? (await nextEvent());
      if (!event) return false;
      retryEvent = event;
      const hadPendingHandoff =
        watch.pendingHandoff &&
        (event === "recheck" || event.kind === "outcome" || event.kind === "state_change");
      try {
        const done = await processEvent(event);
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
      attachWatch(record, {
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
    attachWatch(record, {
      initiallyActive: active,
      awaitingInitialRun: false,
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
        const initiallyActive = input.initiallyActive ?? false;
        const existing =
          input.boundToParent === undefined
            ? await deps.store.get(input.subscriberAgentId, input.targetAgentId, targetServerId)
            : null;
        const boundToParent = input.boundToParent ?? existing?.boundToParent ?? false;
        const record = await deps.store.upsert({
          subscriberAgentId: input.subscriberAgentId,
          targetAgentId: input.targetAgentId,
          targetServerId,
          boundToParent,
          ...(input.initialSettledTurnId !== undefined
            ? { lastNotifiedTurnId: input.initialSettledTurnId }
            : {}),
        });
        attachWatch(record, {
          initiallyActive,
          awaitingInitialRun: input.awaitingInitialRun ?? false,
        });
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
      }
      await mutations;
      await Promise.all(tasks);
      watches.clear();
      lastAwaitedCounts.clear();
    },
  };
}
