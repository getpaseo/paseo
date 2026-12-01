import { setTimeout as pause } from "node:timers/promises";
import { HostObservationError } from "../host-operations/index.js";
import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { WaitForFinishResult } from "@getpaseo/client/internal/daemon-client";
import type { FinishObservationResult } from "./internal/observation-buffer.js";
import type { AgentMessageDelivery } from "../agent-messages/index.js";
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
export { createJsonFinishSubscriptionStore } from "./internal/json-store.js";

type NoticeEvent = (typeof finishNotificationEvents)[FinishNotificationReason];
interface StoredNotice {
  id: string;
  text: string;
  title: string;
  event: NoticeEvent;
  done?: boolean;
  paths?: string[][];
}

interface AdmittedTurn {
  sessionId: string;
  turnId: string;
}
interface LinkedTurn extends AdmittedTurn {
  paths: string[][];
}
interface LinkedAssignment {
  assignmentId: string;
  path: string[];
}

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
  trackAdmission?: boolean;
  commandAccepted?: boolean;
  turn?: AdmittedTurn;
  links?: LinkedAssignment[];
  returns?: Record<string, LinkedTurn>;
  outcomes?: FinishObservationResult[];
  lastOutcome?: FinishObservationResult;
  reported?: string[];
  outbox?: StoredNotice;
  retired?: boolean;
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
  "dispatchOf" | "enqueue" | "hasPending" | "waitForDispatch"
>;
export interface FinishObservation {
  open(
    subscription: FinishSubscription,
    signal: AbortSignal,
    remember?: (outcome: FinishObservationResult) => Promise<void>,
  ): Promise<FinishObservationSession>;
  /** The child's own pending work. Empty when its host cannot tell, as for remote children. */
  pendingWork(subscription: FinishSubscription): readonly PendingWork[];
}
interface Dependencies extends FinishObservation {
  store: FinishSubscriptionStore;
  messages(): FinishMessages;
  currentTurn?(agentId: string): AdmittedTurn | undefined;
  enqueueNotice?(
    message: Parameters<FinishMessages["enqueue"]>[0] & { messageId: string },
  ): Promise<void>;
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
}
export interface FinishSubscriptions {
  start(): Promise<void>;
  recordAdmission(
    input: AdmittedTurn & {
      agentId: string;
      messageIds: readonly string[];
      wakeFromTurnIds?: readonly string[];
    },
  ): Promise<void>;
  /** Pending notification intent, including registration, recovery and unacknowledged delivery. */
  hasPendingForCaller(agentId: string): boolean;
  recordCommand(agentId: string, messageIds: readonly string[]): Promise<void>;
  register(
    input: Omit<FinishSubscription, "id">,
    pendingDispatch?: boolean,
  ): Promise<FinishRegistration>;
  /** The message was withdrawn before delivery, so there is no completion to report. */
  withdraw(messageId: string): Promise<void>;
  close(): Promise<void>;
}
interface Watch {
  records: FinishSubscription[];
  controller: AbortController;
  decision: Promise<boolean>;
  decide(accepted: boolean): void;
  pending: boolean;
  restored?: boolean;
  task?: Promise<void>;
  observation?: Promise<FinishObservationSession>;
  /** Decides a followed child's state again; see `createFollowing`. */
  recheck?(): void;
}
function key(record: FinishSubscription): string {
  return JSON.stringify([record.callerAgentId, record.childAgentId, record.serverId]);
}
const DEFAULT_FOLLOW_LIMIT_MS = 24 * 60 * 60_000;

/** Owns durable intent, live observation, supersession, and dispatch acknowledgment. */
export function createFinishSubscriptions(deps: Dependencies): FinishSubscriptions {
  const tasks = new Set<Promise<void>>();
  const watches = new Map<string, Set<Watch>>();
  let closed = false;
  let recovering = true;
  const registering = new Map<string, number>();
  let mutations = Promise.resolve();
  function serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = mutations.then(action);
    mutations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  function attach(records: FinishSubscription[], pending: boolean, restored = false): Watch {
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
      restored,
    };
    const group = watches.get(key(records[0]!)) ?? new Set<Watch>();
    group.add(watch);
    watches.set(key(records[0]!), group);
    if (pending && records[0]?.trackAdmission) {
      watch.observation = openObservation(records[0], watch.controller.signal);
      void watch.observation.catch(() => undefined);
    }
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
    group.delete(watch);
    if (!group.size && watches.get(key(watch.records[0]!)) === group)
      watches.delete(key(watch.records[0]!));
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
  function attachPending(record: FinishSubscription, restored = false): FinishRegistration {
    const predecessors = [...(watches.get(key(record)) ?? [])];
    const watch = attach([record], true, restored);
    const group = watches.get(key(record))!;
    return {
      accept() {
        void serialize(async () => {
          if (!watch.pending || closed) return;
          watch.pending = false;
          const superseded = predecessors.filter(
            (prior) =>
              !prior.records.some(
                (intent) => intent.trackAdmission || intent.outbox || intent.retired,
              ),
          );
          for (const prior of superseded) stop(prior, group);
          watch.decide(true);
          for (const prior of superseded) await remove(prior);
        }).catch((error) =>
          deps.logger.error({ err: error }, "Failed to accept finish subscription"),
        );
      },
      reject: () =>
        serialize(async () => {
          if (!watch.pending || watch.controller.signal.aborted) return;
          if (record.turn && record.trackAdmission) {
            watch.pending = false;
            watch.decide(true);
            return;
          }
          await remove(watch);
          stop(watch, group);
          recheckCallerOf(watch);
        }),
    };
  }
  /** A subscription whose prompt is still queued waits for it, as it did before the restart. */
  function restore(records: FinishSubscription[]): void {
    const queued = records.flatMap((record) => {
      if (record.serverId || !record.messageId) return [];
      const dispatched = deps.messages().dispatchOf(record.childAgentId, record.messageId);
      return dispatched ? [{ record, dispatched }] : [];
    });
    const accepted = records.filter((record) => !queued.some((entry) => entry.record === record));
    const legacy = accepted.filter(
      (record) => !record.trackAdmission && !record.outbox && !record.retired,
    );
    if (legacy.length) attach(legacy, false);
    for (const record of accepted) if (!legacy.includes(record)) attach([record], false, true);
    for (const { record, dispatched } of queued) {
      const registration = attachPending(record, true);
      void dispatched
        .then(registration.accept, registration.reject)
        .catch((error) =>
          deps.logger.error({ err: error }, "Failed to remove rejected finish subscription"),
        );
    }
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
  const stopping = new AbortController();
  async function retryAdmission(
    action: () => Promise<void>,
    signal = stopping.signal,
  ): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        await action();
        return;
      } catch (error) {
        if (attempt === 0) deps.logger.warn({ err: error }, "Retrying durable finish admission");
        await delay(signal, attempt);
      }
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
  async function save(record: FinishSubscription, update: Partial<FinishSubscription>) {
    await deps.store.put({ ...record, ...update });
    Object.assign(record, update);
  }
  function sameTurn(first: AdmittedTurn, second: AdmittedTurn | undefined): boolean {
    return first.sessionId === second?.sessionId && first.turnId === second?.turnId;
  }
  function ownsTurn(record: FinishSubscription, turn: AdmittedTurn): boolean {
    return (
      sameTurn(turn, record.turn) ||
      Object.values(record.returns ?? {}).some((seen) => sameTurn(turn, seen))
    );
  }
  function pathsForTurn(record: FinishSubscription, turn: AdmittedTurn): string[][] {
    const paths = Object.values(record.returns ?? {})
      .filter((seen) => sameTurn(turn, seen))
      .flatMap((seen) => seen.paths);
    if (sameTurn(turn, record.turn))
      paths.push(
        ...(record.links?.map((link) => link.path) ?? [
          [record.callerAgentId, record.childAgentId],
        ]),
      );
    return paths;
  }

  function assignmentLinks(input: Omit<FinishSubscription, "id">): LinkedAssignment[] | undefined {
    if (!input.trackAdmission || input.serverId) return undefined;
    const turn = deps.currentTurn?.(input.callerAgentId);
    if (!turn) return undefined;
    const parents = delegationsForChild(input.callerAgentId).filter((parent) =>
      ownsTurn(parent, turn),
    );
    if (!parents.length) return undefined;
    return parents.flatMap((parent) =>
      pathsForTurn(parent, turn)
        .filter((path) => path.length < 16 && !path.includes(input.childAgentId))
        .map((path) => ({ assignmentId: parent.id, path: [...path, input.childAgentId] })),
    );
  }
  function delegationsForChild(agentId: string): FinishSubscription[] {
    return [...watches.values()].flatMap((group) =>
      [...group].flatMap((watch) =>
        watch.records.filter((record) => !record.serverId && record.childAgentId === agentId),
      ),
    );
  }
  async function dispatchNotice(record: FinishSubscription, signal: AbortSignal) {
    const notice = record.outbox;
    if (!notice) return;
    const message = {
      recipientId: record.callerAgentId,
      messageId: notice.id,
      text: notice.text,
      source: {
        kind: "agent-notification" as const,
        agentId: record.childAgentId,
        serverId: record.serverId ?? deps.serverId,
        title: notice.title,
        event: notice.event,
      },
      activeTurnBehavior: "queue" as const,
      unarchive: false,
    };
    try {
      const dispatched: Promise<unknown> = deps.enqueueNotice
        ? deps.enqueueNotice(message)
        : deps
            .messages()
            .enqueue(message)
            .then((receipt) => receipt.dispatched);
      await abortable(dispatched, signal);
    } catch (error) {
      signal.throwIfAborted();
      // A withdrawn notice was removed on purpose. Replay would undo that decision.
      if (!(error instanceof DOMException) || error.name !== "AbortError") throw error;
    }
    await serialize(() =>
      save(record, {
        outbox: undefined,
        outcomes: record.outcomes?.filter((item) => getResultReceipt(record, item) !== notice.id),
        reported: [...(record.reported ?? []), notice.id],
        retired: notice.done || undefined,
      }),
    );
  }
  function getResultReceipt(
    record: FinishSubscription,
    result: FinishObservationResult | null | undefined,
  ) {
    if (!result?.turnId || result.workChanged) return undefined;
    return `${record.id}:result:${result.sessionId ?? ""}:${result.turnId}`;
  }
  function matchesOutcome(record: FinishSubscription, outcome: FinishObservationResult) {
    return Boolean(
      outcome.sessionId &&
      outcome.turnId &&
      ownsTurn(record, {
        sessionId: outcome.sessionId,
        turnId: outcome.turnId,
      }),
    );
  }

  function openObservation(record: FinishSubscription, signal: AbortSignal) {
    const remember = async (outcome: FinishObservationResult) => {
      const id = getResultReceipt(record, outcome);
      if (!id || !matchesOutcome(record, outcome)) return;
      await retryAdmission(
        () =>
          serialize(async () => {
            if (signal.aborted || record.reported?.includes(id)) return;
            if (record.outcomes?.some((item) => getResultReceipt(record, item) === id)) return;
            await save(record, { outcomes: [...(record.outcomes ?? []), outcome] });
          }),
        signal,
      );
    };
    return deps.open(record, signal, record.trackAdmission ? remember : undefined);
  }

  async function deliver(
    record: FinishSubscription,
    notice: Notice,
    done: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const { reason, result } = notice;
    const requests = result?.final?.pendingPermissions ?? [];
    for (const request of reason === "needs permission" ? requests : [undefined]) {
      signal.throwIfAborted();
      const resultId = getResultReceipt(record, result);
      const id = request
        ? `permission:${record.serverId ?? deps.serverId}:${record.childAgentId}:${request.id}`
        : (resultId ?? `${record.id}:${done ? "final" : randomUUID()}`);
      if (record.reported?.includes(id)) continue;
      const title = result?.final?.title ?? record.childAgentId;
      await serialize(() =>
        save(record, {
          outbox: {
            id,
            title,
            done,
            paths:
              result?.sessionId &&
              result.turnId &&
              reason === "finished" &&
              !result.workChanged &&
              !notice.followLimit
                ? pathsForTurn(record, { sessionId: result.sessionId, turnId: result.turnId })
                : undefined,
            event: finishNotificationEvents[reason],
            text: formatFinishNotificationBody({
              childAgentId: record.childAgentId,
              serverId: record.serverId ?? deps.serverId,
              title,
              reason,
              lastAssistantMessage: result?.lastMessage ?? null,
              permissionRequest: request,
              pendingWork: notice.pendingWork,
              followLimit: notice.followLimit,
            }),
          },
        }),
      );
      await dispatchNotice(record, signal);
    }
  }
  function delegations(agentId: string): FinishSubscription[] {
    const records: FinishSubscription[] = [];
    for (const group of watches.values())
      for (const watch of group)
        if (watch.records[0]!.callerAgentId === agentId) records.push(watch.records[0]!);
    return records;
  }
  function delegates(agentId: string): boolean {
    return registering.has(agentId) || delegations(agentId).length > 0;
  }
  /**
   * Whether one of the agent's delegations can still bring it a notice. A delegate that has settled
   * is about to report; a delegate that only waits on agents in `chain` never will, so agents that
   * wait on each other settle together.
   */
  function awaitsDelegates(agentId: string, chain: Set<string>): boolean {
    if (registering.has(agentId)) return true;
    chain = new Set(chain).add(agentId);
    return delegations(agentId).some((delegation) => {
      // A remote delegate's work is known only to its host.
      if (delegation.serverId) return true;
      const delegate = delegation.childAgentId;
      if (chain.has(delegate)) return false;
      if (deps.pendingWork(delegation).length > 0 || delegations(delegate).length === 0)
        return true;
      return awaitsDelegates(delegate, chain);
    });
  }
  /** Everything that will start the child's next turn by itself. */
  function pendingWork(
    record: FinishSubscription,
    outcome?: FinishObservationResult,
  ): PendingWork[] {
    const active = deps.currentTurn?.(record.childAgentId);
    const work = deps.pendingWork(record).filter((kind) => {
      if (!record.trackAdmission) return true;
      if (kind === "queued messages") return false;
      return kind !== "turn" || Boolean(active && ownsTurn(record, active));
    });
    const unresolvedReturn = Object.values(record.returns ?? {}).some((turn) => {
      if (
        sameTurn(
          turn,
          outcome?.turnId && outcome.sessionId
            ? { turnId: outcome.turnId, sessionId: outcome.sessionId }
            : undefined,
        )
      )
        return false;
      return !record.reported?.includes(`${record.id}:result:${turn.sessionId}:${turn.turnId}`);
    });
    if (unresolvedReturn && !work.includes("turn")) work.push("turn");
    // A remote child's own subscriptions live on its host.
    const delegatesOnAssignment = record.trackAdmission
      ? delegations(record.childAgentId).some((child) =>
          child.links?.some((link) => link.assignmentId === record.id),
        )
      : awaitsDelegates(record.childAgentId, new Set());
    if (!record.serverId && delegatesOnAssignment) work.push("delegated agents");
    return work;
  }
  async function run(watch: Watch, group: Set<Watch>): Promise<void> {
    const signal = watch.controller.signal;
    if (!(await watch.decision) || signal.aborted) {
      await (await watch.observation?.catch(() => undefined))?.close();
      return;
    }
    const record =
      watch.records.find((intent) => intent.outbox || intent.retired) ?? watch.records[0]!;
    const ownership = {
      ...record,
      requireParentOwnership: watch.records.every(
        (intent) => intent.requireParentOwnership === true,
      ),
    };
    const following = createFollowing({
      records: watch.records,
      limitMs: deps.followLimitMs ?? DEFAULT_FOLLOW_LIMIT_MS,
      pendingWork: (outcome) => pendingWork(record, outcome),
      isAttributed: (outcome) => !record.trackAdmission || matchesOutcome(record, outcome),
      boundedLegacy: Boolean(!record.serverId && !record.trackAdmission && deps.currentTurn),
      persistFollowing: (followingSince, lastOutcome) =>
        serialize(async () => {
          for (const intent of watch.records) await save(intent, { followingSince, lastOutcome });
        }),
      reasonFor,
    });
    watch.recheck = following.recheck;
    let observation: FinishObservationSession | undefined;
    /** One outcome and how far it got. Retries resume it: nothing is lost or sent twice. */
    let current: { outcome: FollowOutcome; decision?: Decision; sent: boolean } | undefined;
    let nextObservation: Promise<FinishObservationResult> | undefined;
    let remoteFailures = 0;
    let retries = 0;
    let warned = false;
    async function observeNext(): Promise<FollowOutcome | undefined> {
      try {
        observation ??= await (watch.observation ?? openObservation(record, signal));
        watch.observation = undefined;
        nextObservation ??= abortable(observation.next(), signal);
        const result = await following.next(nextObservation, signal);
        if (result !== FOLLOW_LIMIT && !result.rechecked) nextObservation = undefined;
        remoteFailures = 0;
        return result;
      } catch (error) {
        await observation?.close();
        observation = undefined;
        watch.observation = undefined;
        nextObservation = undefined;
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
    async function end(notified: boolean): Promise<true> {
      await serialize(async () => {
        if (signal.aborted) return;
        await remove(watch);
        stop(watch, group);
        if (!notified || record.trackAdmission) recheckCallerOf(watch);
      });
      return true;
    }
    function decideTracked(outcome: FinishObservationResult): Decision | undefined {
      const id = getResultReceipt(record, outcome);
      if (id && outcome.status !== "permission" && record.reported?.includes(id))
        return { done: false };
      if (!outcome.initial) return undefined;
      if (!record.turn) return { done: false };
      if (
        watch.restored &&
        !record.followingSince &&
        !matchesOutcome(record, outcome) &&
        (outcome.final?.status === "idle" || outcome.final?.status === "error")
      )
        return {
          notice: { reason: "is unavailable", result: { ...outcome, lastMessage: null } },
          done: true,
        };
    }
    async function decide(outcome: FollowOutcome): Promise<Decision | "suppressed"> {
      // An unrelated legacy candidate cannot hold the active permission checkpoint.
      if (!record.trackAdmission && (outcome === FOLLOW_LIMIT || outcome.status !== "permission"))
        await decisions(group);
      signal.throwIfAborted();
      if (await suppressed(ownership, outcome === FOLLOW_LIMIT ? undefined : outcome))
        return "suppressed";
      if (outcome === FOLLOW_LIMIT || !record.trackAdmission) return following.decide(outcome);
      const tracked = decideTracked(outcome);
      if (tracked) return tracked;
      return following.decide(
        matchesOutcome(record, outcome) ? outcome : { ...outcome, lastMessage: null },
      );
    }
    /** Handles one outcome. Returns true once the subscription has ended. */
    async function step(): Promise<boolean> {
      if (await suppressed(ownership)) return end(false);
      await dispatchNotice(record, signal);
      if (record.retired) return end(true);
      if (record.trackAdmission && !record.turn && !record.commandAccepted && watch.restored) {
        return end(false);
      }
      if (record.commandAccepted) {
        await deliver(record, { reason: "finished", result: null }, true, signal);
        return end(true);
      }
      if (!current) {
        const outcome = record.outcomes?.[0] ?? (await observeNext());
        if (!outcome) {
          await delay(signal, retries++);
          return false;
        }
        current = { outcome, sent: false };
      }
      signal.throwIfAborted();
      let { decision } = current;
      if (!decision) {
        const decided = await decide(current.outcome);
        if (decided === "suppressed") return end(false);
        decision = decided;
        current = { ...current, decision };
      }
      const { notice, done } = decision;
      if (notice && !current.sent) {
        await deliver(record, notice, done, signal);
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

  async function trackReturn(record: FinishSubscription, receiptId: string, turn: LinkedTurn) {
    if (record.returns?.[receiptId] || !turn.paths.length) return;
    await save(record, { returns: { ...record.returns, [receiptId]: turn } });
  }

  async function recordAdmission({
    agentId,
    messageIds,
    sessionId,
    turnId,
    wakeFromTurnIds,
  }: Parameters<FinishSubscriptions["recordAdmission"]>[0]) {
    const turn = { sessionId, turnId };
    const inputs = new Set(messageIds);
    const assignments = delegationsForChild(agentId);
    for (const record of assignments) {
      if (
        record.trackAdmission &&
        record.messageId &&
        inputs.has(record.messageId) &&
        !record.turn
      ) {
        await save(record, { turn });
        acknowledgeTracked(record);
      }
      if (wakeFromTurnIds?.length) {
        const paths = wakeFromTurnIds.flatMap((origin) =>
          pathsForTurn(record, { sessionId, turnId: origin }),
        );
        await trackReturn(record, `wake:${sessionId}:${turnId}`, { ...turn, paths });
      }
    }
    for (const child of delegations(agentId)) {
      const receipt = child.outbox;
      if (!receipt?.paths?.length || !inputs.has(receipt.id)) continue;
      for (const parent of assignments) {
        const links = child.links?.filter((link) => link.assignmentId === parent.id) ?? [];
        const paths = receipt.paths.filter((path) =>
          links.some((link) => link.path.every((agent, index) => path[index] === agent)),
        );
        await trackReturn(parent, receipt.id, { ...turn, paths });
      }
    }
  }

  function acknowledgeTracked(record: FinishSubscription): void {
    const group = watches.get(key(record));
    for (const watch of group ?? []) {
      if (!watch.records.includes(record)) continue;
      watch.pending = false;
      watch.decide(true);
      break;
    }
  }

  return {
    hasPendingForCaller(agentId) {
      return recovering || delegates(agentId);
    },
    recordCommand: (agentId, messageIds) =>
      retryAdmission(() =>
        serialize(async () => {
          for (const record of delegationsForChild(agentId)) {
            if (
              !record.trackAdmission ||
              !record.messageId ||
              !messageIds.includes(record.messageId)
            )
              continue;
            if (!record.commandAccepted) await save(record, { commandAccepted: true });
            acknowledgeTracked(record);
          }
        }),
      ),
    recordAdmission: ({ agentId, messageIds, sessionId, turnId, wakeFromTurnIds }) =>
      retryAdmission(() =>
        serialize(() =>
          recordAdmission({ agentId, messageIds, sessionId, turnId, wakeFromTurnIds }),
        ),
      ),
    start: () =>
      serialize(async () => {
        const groups = new Map<string, FinishSubscription[]>();
        for (const record of await deps.store.list()) {
          const records = groups.get(key(record)) ?? [];
          records.push(record);
          groups.set(key(record), records);
        }
        for (const records of groups.values()) restore(records);
        recovering = false;
      }),
    register: (input, pendingDispatch = false) => {
      registering.set(input.callerAgentId, (registering.get(input.callerAgentId) ?? 0) + 1);
      return serialize(async () => {
        if (closed) throw new Error("Finish subscriptions are closed");
        const record: FinishSubscription = {
          ...input,
          links: assignmentLinks(input),
          serverId: input.serverId === deps.serverId ? undefined : input.serverId,
          id: randomUUID(),
        };
        await deps.store.put(record);
        const registration = attachPending(record);
        if (!pendingDispatch) registration.accept();
        return {
          registration,
          ready: [...(watches.get(key(record)) ?? [])].find((watch) =>
            watch.records.includes(record),
          )?.observation,
        };
      })
        .then(async ({ registration, ready }) => {
          try {
            await ready;
          } catch (error) {
            await registration.reject();
            throw error;
          }
          return registration;
        })
        .finally(() => {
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
    async close() {
      closed = true;
      stopping.abort();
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
