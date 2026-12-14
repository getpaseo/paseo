import { setTimeout as pause } from "node:timers/promises";
import { HostObservationError } from "../host-operations/index.js";
import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { WaitForFinishResult } from "@getpaseo/client/internal/daemon-client";
import type { FinishObservationResult } from "./internal/observation-buffer.js";
import {
  AgentMessageWithdrawnError,
  type AgentMessageDelivery,
  type RecipientClosureReason,
} from "../agent-messages/index.js";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import {
  formatFinishNotificationBody,
  finishNotificationEvents,
  type FinishNotificationReason,
} from "./internal/notification.js";
import {
  createFollowing,
  FOLLOW_LIMIT,
  type Decision,
  type FollowOutcome,
  type Notice,
} from "./internal/following.js";
import { createReportTracker, type ReportTracker } from "./internal/report-tracker.js";
export { createJsonFinishSubscriptionStore } from "./internal/json-store.js";

export interface FinishSubscription {
  id: string;
  callerAgentId: string;
  childAgentId: string;
  serverId?: string;
  /** Creation subscriptions stop reporting after the child is detached. */
  requireParentOwnership?: boolean;
  /**
   * Set once the child ended a turn with work pending that will start its next turn. The
   * subscription then follows the child silently until it settles or the follow limit passes.
   */
  followingSince?: string;
  /** The agent message whose completion this reports. Withdrawing it ends the subscription. */
  messageId?: string;
  /** Set when the recipient was archived or deleted before the queued prompt was delivered. */
  undeliveredReason?: RecipientClosureReason;
}
/**
 * Work that will start the child's next turn without a new prompt from the caller.
 * Recurring triggers such as heartbeats are not pending work: they never settle.
 */
export type PendingWork = "turn" | "background work" | "queued messages" | "delegated agents";
export interface FinishSubscriptionStore {
  list(): Promise<FinishSubscription[]>;
  put(subscription: FinishSubscription): Promise<void>;
  remove(id: string): Promise<void>;
}
export interface FinishObservationSession {
  next(): Promise<FinishObservationResult>;
  close(): Promise<void>;
}
/** What finish subscriptions need from message delivery. */
export type FinishMessages = Pick<
  AgentMessageDelivery,
  "dispatchOf" | "enqueue" | "hasPending" | "onEnqueued" | "waitForDispatch"
>;
export type FinishObservationReportTracker = Pick<ReportTracker, "onActivity" | "isReported">;
export interface FinishObservation {
  open(
    subscription: FinishSubscription,
    signal: AbortSignal,
    reportTracker?: FinishObservationReportTracker,
  ): Promise<FinishObservationSession>;
  /** The child's own pending work. Empty when its host cannot tell, as for remote children. */
  pendingWork(subscription: FinishSubscription): readonly PendingWork[];
  /** Whether the child currently has an in-flight turn (including starting turns). */
  isTurnRunning?(subscription: FinishSubscription): boolean;
}
interface Dependencies extends FinishObservation {
  store: FinishSubscriptionStore;
  messages(): FinishMessages;
  callerIsActive(agentId: string): Promise<boolean>;
  serverId: string;
  logger: Logger;
  retryDelayMs?: number;
  /** How long a child with pending work is followed before its last reply is reported. */
  followLimitMs?: number;
}
export interface FinishRegistration {
  /** The prompt was accepted. Replaces preceding registrations for this pair. */
  accept(): void;
  /** Rejected dispatch preserves preceding registrations. */
  reject(): Promise<void>;
  /** Follow a queued prompt's dispatch promise through acceptance or non-withdrawal failure. */
  followDispatch(dispatched: Promise<unknown>): void;
}
export interface FinishSubscriptions {
  start(): Promise<void>;
  /** Pending notification intent, including registration, recovery and unacknowledged delivery. */
  hasPendingForCaller(agentId: string): boolean;
  /** How many distinct agents, on any host, the caller holds an open subscription on. */
  awaitedCount(agentId: string): number;
  /** Called with the caller whenever its `awaitedCount` changed. Returns the way to stop. */
  onAwaitedChange(listener: (callerAgentId: string) => void): () => void;
  register(
    input: Omit<FinishSubscription, "id">,
    pendingDispatch?: boolean,
  ): Promise<FinishRegistration>;
  /** The message was withdrawn before delivery, so there is no completion to report. */
  withdraw(messageId: string): Promise<void>;
  /** The recipient was archived or deleted before the queued prompt was delivered. */
  recipientClosed(messageId: string, reason: RecipientClosureReason): Promise<void>;
  close(): Promise<void>;
}
interface Watch {
  records: FinishSubscription[];
  controller: AbortController;
  decision: Promise<boolean>;
  decide(accepted: boolean): void;
  pending: boolean;
  finishing?: boolean;
  recheckOnStop?: Set<Watch>;
  reportTracker: ReportTracker;
  task?: Promise<void>;
  /** Decides a followed child's state again; see `createFollowing`. */
  recheck?(): void;
}
function key(
  record: Pick<FinishSubscription, "callerAgentId" | "childAgentId" | "serverId">,
): string {
  return JSON.stringify([record.callerAgentId, record.childAgentId, record.serverId]);
}
function isUndelivered(watch: Watch): boolean {
  return watch.records.some((record) => record.undeliveredReason !== undefined);
}
const DEFAULT_FOLLOW_LIMIT_MS = 24 * 60 * 60_000;

/** Owns durable intent, live observation, supersession, and dispatch acknowledgment. */
export function createFinishSubscriptions(deps: Dependencies): FinishSubscriptions {
  const tasks = new Set<Promise<void>>();
  const watches = new Map<string, Set<Watch>>();
  let closed = false;
  let recovering = true;
  const recoveredClosures = new Map<string, RecipientClosureReason>();
  let unsubscribeEnqueued: (() => void) | undefined;
  const registering = new Map<string, number>();
  const awaitedListeners = new Set<(callerAgentId: string) => void>();
  let mutations = Promise.resolve();
  function normalizeServerId(serverId: string | undefined): string | undefined {
    return serverId === deps.serverId ? undefined : serverId;
  }
  function awaitedCount(agentId: string): number {
    const awaited = new Set<string>();
    for (const group of watches.values())
      for (const watch of group) {
        const { callerAgentId, childAgentId, serverId } = watch.records[0]!;
        if (callerAgentId === agentId) awaited.add(JSON.stringify([childAgentId, serverId]));
      }
    return awaited.size;
  }
  /** Runs a change to the watches and tells listeners if it changed what the caller awaits. */
  function changingAwaited(callerAgentId: string, change: () => void): void {
    const before = awaitedCount(callerAgentId);
    change();
    if (awaitedCount(callerAgentId) === before) return;
    for (const listener of awaitedListeners) {
      try {
        listener(callerAgentId);
      } catch (error) {
        deps.logger.error({ err: error }, "Awaited agents listener failed");
      }
    }
  }
  function ensureMessageSubscription(): void {
    if (unsubscribeEnqueued || closed) return;
    unsubscribeEnqueued = deps.messages().onEnqueued(({ recipientId, source }) => {
      if (source?.kind !== "agent-message") return;
      const group = watches.get(
        key({
          callerAgentId: recipientId,
          childAgentId: source.agentId,
          serverId: normalizeServerId(source.serverId),
        }),
      );
      if (!group) return;
      for (const watch of group) {
        if (!watch.pending) watch.reportTracker.markReported();
      }
    });
  }
  function serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = mutations.then(action);
    mutations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  function attach(records: FinishSubscription[], pending: boolean): Watch {
    let decide!: Watch["decide"];
    const decision = new Promise<boolean>((resolve) => {
      decide = resolve;
    });
    const watch: Watch = {
      records,
      controller: new AbortController(),
      pending,
      decision,
      decide,
      reportTracker: createReportTracker({ remote: Boolean(records[0]!.serverId) }),
    };
    const group = watches.get(key(records[0]!)) ?? new Set<Watch>();
    changingAwaited(records[0]!.callerAgentId, () => {
      group.add(watch);
      watches.set(key(records[0]!), group);
    });
    if (!pending) decide(true);
    watch.task = run(watch, group).catch((error) =>
      deps.logger.error({ err: error }, "Finish subscription failed"),
    );
    tasks.add(watch.task);
    void watch.task.then(() => tasks.delete(watch.task!));
    return watch;
  }
  function stop(watch: Watch, group: Set<Watch>): void {
    watch.controller.abort();
    watch.decide(false);
    changingAwaited(watch.records[0]!.callerAgentId, () => {
      group.delete(watch);
      if (!group.size && watches.get(key(watch.records[0]!)) === group)
        watches.delete(key(watch.records[0]!));
    });
  }
  /**
   * A watch that ends without telling its caller leaves that caller's own watchers with no event:
   * the caller may have no work left now.
   */
  function recheckCallerOf(watch: Watch): void {
    const { callerAgentId } = watch.records[0]!;
    for (const group of watches.values())
      for (const watcher of group) {
        const record = watcher.records[0]!;
        if (record.childAgentId === callerAgentId && !record.serverId) watcher.recheck?.();
      }
  }
  async function remove(watch: Watch): Promise<void> {
    // Only IDs captured by this observer are eligible; newer registrations survive.
    for (const record of watch.records) await deps.store.remove(record.id);
  }
  /** A watch that supersedes its group's older ones once its prompt is dispatched. */
  function attachPending(record: FinishSubscription): FinishRegistration {
    const predecessors = [...(watches.get(key(record)) ?? [])];
    const watch = attach([record], true);
    const group = watches.get(key(record))!;
    function accept(): void {
      if (!watch.pending || closed) return;
      watch.pending = false;
      const superseded = predecessors.filter((prior) => !isUndelivered(prior));
      for (const prior of superseded) stop(prior, group);
      watch.decide(true);
      void serialize(async () => {
        for (const prior of superseded) await remove(prior);
      }).catch((error) =>
        deps.logger.error({ err: error }, "Failed to remove superseded finish subscriptions"),
      );
    }
    function reject(): Promise<void> {
      return serialize(async () => {
        if (isUndelivered(watch)) return;
        await remove(watch);
        stop(watch, group);
      });
    }
    return {
      accept,
      reject,
      followDispatch(dispatched) {
        void dispatched
          .then(
            () => accept(),
            (error) => {
              if (error instanceof AgentMessageWithdrawnError) return;
              return reject();
            },
          )
          .catch((error) =>
            deps.logger.error({ err: error }, "Failed to remove rejected finish subscription"),
          );
      },
    };
  }
  /** A subscription whose prompt is still queued waits for it, as it did before the restart. */
  function restore(records: FinishSubscription[]): void {
    const accepted: FinishSubscription[] = [];
    const queued: Array<{ record: FinishSubscription; dispatched: Promise<unknown> }> = [];
    for (const record of records) {
      if (record.undeliveredReason) {
        attach([record], false);
        continue;
      }
      const dispatched =
        !record.serverId && record.messageId
          ? deps.messages().dispatchOf(record.childAgentId, record.messageId)
          : undefined;
      if (dispatched) queued.push({ record, dispatched });
      else accepted.push(record);
    }
    if (accepted.length) attach(accepted, false);
    for (const { record, dispatched } of queued) attachPending(record).followDispatch(dispatched);
  }
  async function delay(signal: AbortSignal, attempt: number): Promise<void> {
    try {
      await pause(
        Math.min((deps.retryDelayMs ?? 1000) * 2 ** Math.min(attempt, 3), 5000),
        undefined,
        { signal },
      );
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
  async function decisions(group: Set<Watch>): Promise<void> {
    // New candidates may arrive while an older dispatch decision is pending.
    while (true) {
      if (closed) return;
      const pending = [...group].filter((watch) => watch.pending);
      if (!pending.length) return;
      await Promise.all(pending.map((watch) => watch.decision));
    }
  }
  async function suppressed(
    record: FinishSubscription,
    result?: WaitForFinishResult,
  ): Promise<boolean> {
    if (!(await deps.callerIsActive(record.callerAgentId))) return true;
    if (!record.requireParentOwnership || !result?.final) return false;
    const parent = getParentAddressFromLabels(
      result.final.labels,
      record.serverId ?? deps.serverId,
    );
    return parent?.agentId !== record.callerAgentId || parent.serverId !== deps.serverId;
  }
  function reasonFor(result: FinishObservationResult): FinishNotificationReason {
    if (result.reason === "host unreachable" || result.reason === "host removed")
      return result.reason;
    if (!result.final) return "is unavailable";
    if (result.final.status === "closed") return "was closed";
    if (result.status === "error") return "errored";
    if (result.status === "permission") return "needs permission";
    return result.reason ?? "finished";
  }
  /** Interim notices repeat, so each is its own message. */
  function noticeId(
    record: FinishSubscription,
    notice: Notice,
    permissionId: string | undefined,
  ): string | undefined {
    if (permissionId) return `${record.id}:permission:${permissionId}`;
    return notice.pendingWork ? undefined : `${record.id}:final`;
  }
  async function deliver(
    record: FinishSubscription,
    notice: Notice,
    permissions: Set<string>,
    signal: AbortSignal,
  ): Promise<void> {
    const { reason, result } = notice;
    const requests = result?.final?.pendingPermissions ?? [];
    for (const id of permissions)
      if (!requests.some((request) => request.id === id)) permissions.delete(id);
    const acknowledgments: Promise<unknown>[] = [];
    for (const request of reason === "needs permission" ? requests : [undefined]) {
      if (signal.aborted) return;
      if (request && permissions.has(request.id)) continue;
      const title = result?.final?.title ?? record.childAgentId;
      const receipt = await deps.messages().enqueue({
        recipientId: record.callerAgentId,
        // A restart can observe the same outcome again while its notice is still queued.
        // Naming the notice after the outcome makes that the same message.
        messageId: noticeId(record, notice, request?.id),
        text: formatFinishNotificationBody({
          childAgentId: record.childAgentId,
          serverId: record.serverId ?? deps.serverId,
          title,
          reason,
          lastAssistantMessage: result?.lastMessage ?? null,
          permissionRequest: request,
          pendingWork: notice.pendingWork,
          followLimit: notice.followLimit,
          undeliveredMessageId: record.undeliveredReason ? record.messageId : undefined,
        }),
        source: {
          kind: "agent-notification",
          agentId: record.childAgentId,
          serverId: record.serverId ?? deps.serverId,
          title,
          event: finishNotificationEvents[reason],
        },
        // A finish report steers when the provider supports it and queues until turn end otherwise.
        activeTurnBehavior: "steer",
        unarchive: false,
      });
      const acknowledge = () => {
        if (request) permissions.add(request.id);
      };
      acknowledgments.push(
        receipt.dispatched.then(acknowledge, (error) => {
          // A withdrawn notice was removed on purpose. Sending it again would undo that.
          if (!(error instanceof DOMException) || error.name !== "AbortError") throw error;
          acknowledge();
        }),
      );
    }
    await abortable(Promise.all(acknowledgments), signal);
  }
  function delegationWatches(agentId: string): Watch[] {
    const matching: Watch[] = [];
    for (const group of watches.values())
      for (const watch of group)
        if (watch.records[0]!.callerAgentId === agentId) matching.push(watch);
    return matching;
  }
  function delegations(agentId: string): FinishSubscription[] {
    return delegationWatches(agentId).map((watch) => watch.records[0]!);
  }
  function delegates(agentId: string): boolean {
    return registering.has(agentId) || delegations(agentId).length > 0;
  }
  /**
   * Whether one of the agent's delegations can still bring it a notice. A delegate that has settled
   * is about to report; a delegate that only waits on agents in `chain` never will, so agents that
   * wait on each other settle together.
   */
  function awaitsDelegates(agentId: string, chain: Set<string>, observer?: Watch): boolean {
    if (registering.has(agentId)) return true;
    chain.add(agentId);
    return delegationWatches(agentId).some((watch) => {
      const delegation = watch.records[0]!;
      // A remote delegate's work is known only to its host.
      if (delegation.serverId) return true;
      const delegate = delegation.childAgentId;
      if (chain.has(delegate)) return false;
      const awaits =
        deps.pendingWork(delegation).length > 0 ||
        delegations(delegate).length === 0 ||
        awaitsDelegates(delegate, chain, observer);
      if (awaits && watch.finishing && observer) {
        watch.recheckOnStop ??= new Set();
        watch.recheckOnStop.add(observer);
      }
      return awaits;
    });
  }
  /** Everything that will start the child's next turn by itself. */
  function pendingWork(record: FinishSubscription, observer?: Watch): PendingWork[] {
    const work = [...deps.pendingWork(record)];
    // A remote child's own subscriptions live on its host.
    if (!record.serverId && awaitsDelegates(record.childAgentId, new Set(), observer))
      work.push("delegated agents");
    return work;
  }
  async function run(watch: Watch, group: Set<Watch>): Promise<void> {
    const signal = watch.controller.signal;
    if (!(await watch.decision) || signal.aborted) return;
    const record = {
      ...watch.records[0]!,
      requireParentOwnership: watch.records.every(
        (intent) => intent.requireParentOwnership === true,
      ),
    };
    async function end(notified: boolean): Promise<true> {
      await remove(watch);
      stop(watch, group);
      if (!notified) recheckCallerOf(watch);
      else if (watch.recheckOnStop?.size) {
        for (const watcher of watch.recheckOnStop) watcher.recheck?.();
      }
      return true;
    }
    const following = record.undeliveredReason
      ? undefined
      : createFollowing({
          records: watch.records,
          store: deps.store,
          limitMs: deps.followLimitMs ?? DEFAULT_FOLLOW_LIMIT_MS,
          pendingWork: () => pendingWork(record, watch),
          isTurnRunning: () => deps.isTurnRunning?.(record) ?? false,
          reportedToCaller: () => watch.reportTracker.isReported(),
          onTurnCompleted: () => watch.reportTracker.onActivity({ type: "turn_completed" }),
          reasonFor,
        });
    watch.recheck = following?.recheck;
    const permissions = new Set<string>();
    let observation: FinishObservationSession | undefined;
    /** One outcome and how far it got. Retries resume it: nothing is lost or sent twice. */
    let current: { outcome?: FollowOutcome; decision?: Decision; sent: boolean } | undefined =
      record.undeliveredReason
        ? {
            decision: {
              notice: {
                reason: record.undeliveredReason === "deleted" ? "was deleted" : "was archived",
                result: null,
              },
              done: true,
            },
            sent: false,
          }
        : undefined;
    let remoteFailures = 0;
    let retries = 0;
    let warned = false;
    async function observeNext(): Promise<FollowOutcome | undefined> {
      try {
        observation ??= await deps.open(record, signal, watch.reportTracker);
        const result = await following!.next(abortable(observation.next(), signal), signal);
        remoteFailures = 0;
        return result;
      } catch (error) {
        await observation?.close();
        observation = undefined;
        signal.throwIfAborted();
        if (!(error instanceof HostObservationError) || !record.serverId) throw error;
        if (error.reason === "connecting") return undefined;
        if (error.reason === "unreachable" && ++remoteFailures < 3) return undefined;
        // Host visibility ends this subscription; it says nothing about child completion.
        return {
          status: "error",
          final: null,
          lastMessage: null,
          error: null,
          reason: error.reason === "removed" ? "host removed" : "host unreachable",
        };
      }
    }
    async function decide(outcome: FollowOutcome): Promise<Decision | "suppressed"> {
      // A queued follow-up cannot start until the current permission is answered.
      // Its pending registration must not hold the running turn's checkpoint.
      if (outcome === FOLLOW_LIMIT || outcome.status !== "permission" || watch.pending)
        await decisions(group);
      signal.throwIfAborted();
      if (await suppressed(record, outcome === FOLLOW_LIMIT ? undefined : outcome))
        return "suppressed";
      return following!.decide(outcome);
    }
    /** Handles one outcome. Returns true once the subscription has ended. */
    async function step(): Promise<boolean> {
      if (!current?.sent && (await suppressed(record))) return end(false);
      if (!current) {
        const outcome = await observeNext();
        if (!outcome) {
          await delay(signal, retries++);
          return false;
        }
        current = { outcome, sent: false };
      }
      signal.throwIfAborted();
      let { decision } = current;
      if (!decision) {
        const decided = await decide(current.outcome!);
        if (decided === "suppressed") return end(false);
        decision = decided;
        current = { ...current, decision };
      }
      const { notice, done } = decision;
      if (done) watch.finishing = true;
      if (notice && !current.sent) {
        await deliver(record, notice, permissions, signal);
        signal.throwIfAborted();
        current.sent = true;
      }
      // A removal failure retries only the commit, never the already accepted callback.
      if (done) return end(notice !== undefined);
      current = undefined;
      retries = 0;
      warned = false;
      return false;
    }
    try {
      while (!signal.aborted) {
        try {
          if (await step()) return;
        } catch (error) {
          if (signal.aborted) return;
          // Delivery and storage failures retain the captured outcome and durable intent.
          // They do not spend the remote-observation budget or change the child's outcome.
          if (!warned) {
            deps.logger.warn(
              { err: error, subscription: record.id },
              "Retrying finish subscription",
            );
            warned = true;
          }
          await delay(signal, retries++);
        }
      }
    } finally {
      await observation?.close();
    }
  }

  return {
    hasPendingForCaller(agentId) {
      return recovering || delegates(agentId);
    },
    awaitedCount,
    onAwaitedChange(listener) {
      awaitedListeners.add(listener);
      return () => awaitedListeners.delete(listener);
    },
    start: () =>
      serialize(async () => {
        ensureMessageSubscription();
        const groups = new Map<string, FinishSubscription[]>();
        for (const stored of await deps.store.list()) {
          const recoveredReason =
            !stored.undeliveredReason && stored.messageId
              ? recoveredClosures.get(stored.messageId)
              : undefined;
          const record: FinishSubscription = recoveredReason
            ? { ...stored, undeliveredReason: recoveredReason }
            : stored;
          const records = groups.get(key(record)) ?? [];
          records.push(record);
          groups.set(key(record), records);
        }
        recoveredClosures.clear();
        for (const records of groups.values()) restore(records);
        recovering = false;
      }),
    register: (input, pendingDispatch = false) => {
      registering.set(input.callerAgentId, (registering.get(input.callerAgentId) ?? 0) + 1);
      return serialize(async () => {
        if (closed) throw new Error("Finish subscriptions are closed");
        ensureMessageSubscription();
        const record: FinishSubscription = {
          ...input,
          serverId: normalizeServerId(input.serverId),
          id: randomUUID(),
        };
        await deps.store.put(record);
        const registration = attachPending(record);
        if (!pendingDispatch) registration.accept();
        return registration;
      }).finally(() => {
        const remaining = registering.get(input.callerAgentId)! - 1;
        if (remaining) registering.set(input.callerAgentId, remaining);
        else registering.delete(input.callerAgentId);
      });
    },
    withdraw: (messageId) =>
      serialize(async () => {
        for (const record of await deps.store.list())
          if (record.messageId === messageId) await deps.store.remove(record.id);
        for (const group of watches.values())
          for (const watch of group) {
            const kept = watch.records.filter((record) => record.messageId !== messageId);
            if (kept.length === watch.records.length) continue;
            if (kept.length) {
              watch.records.splice(0, watch.records.length, ...kept);
              continue;
            }
            stop(watch, group);
            recheckCallerOf(watch);
          }
      }),
    recipientClosed: (messageId, reason) =>
      serialize(async () => {
        if (closed) return;
        const matchedWatches: Array<{ watch: Watch; record: FinishSubscription }> = [];
        for (const group of watches.values()) {
          for (const watch of group) {
            if (!watch.pending) continue;
            const record = watch.records.find(
              (entry) => entry.messageId === messageId && !entry.undeliveredReason,
            );
            if (record) matchedWatches.push({ watch, record });
          }
        }
        if (matchedWatches.length) {
          for (const { watch, record } of matchedWatches) {
            const updated: FinishSubscription = { ...record, undeliveredReason: reason };
            try {
              await deps.store.put(updated);
            } catch (error) {
              deps.logger.warn(
                { err: error, subscription: record.id, messageId, reason },
                "Could not persist closure reason for finish subscription; delivering live",
              );
            }
            const index = watch.records.indexOf(record);
            if (index >= 0) watch.records[index] = updated;
            watch.pending = false;
            watch.decide(true);
          }
          return;
        }
        if (recovering) {
          recoveredClosures.set(messageId, reason);
          try {
            for (const record of await deps.store.list()) {
              if (record.messageId === messageId && !record.undeliveredReason) {
                await deps.store.put({ ...record, undeliveredReason: reason });
              }
            }
          } catch (error) {
            deps.logger.warn(
              { err: error, messageId, reason },
              "Could not persist recovered closure reason for finish subscription",
            );
          }
        }
      }),
    async close() {
      closed = true;
      unsubscribeEnqueued?.();
      unsubscribeEnqueued = undefined;
      await mutations;
      for (const group of watches.values())
        for (const watch of group) {
          watch.controller.abort();
          watch.decide(false);
        }
      await mutations;
      await Promise.all(tasks);
      await deps.store.list();
      // Dispatch may still be pending. The delivery owner drains it after observers stop.
    },
  };
}

export { createFinishObservation } from "./internal/observation.js";
