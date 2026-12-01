import { setTimeout as pause } from "node:timers/promises";
import type { FinishSubscription, PendingWork } from "../index.js";
import type { FinishObservationResult } from "./observation-buffer.js";
import type { FinishNotificationReason } from "./notification.js";

/** The followed child still has pending work when the follow limit passes. */
export const FOLLOW_LIMIT = Symbol("follow limit");
export type FollowOutcome = FinishObservationResult | typeof FOLLOW_LIMIT;

/** What the caller is told about one outcome. */
export interface Notice {
  reason: FinishNotificationReason;
  result: FinishObservationResult | null;
  /** The turn ended with this work pending; the watch keeps following the child. */
  pendingWork?: readonly PendingWork[];
  /** The follow limit passed while the child still had pending work; the watch ends. */
  followLimit?: true;
}

/** What one outcome means for the watch: what to tell the caller, and whether to stop watching. */
export interface Decision {
  notice?: Notice;
  done: boolean;
}

const KEEP_WATCHING: Decision = { done: false };

interface Options {
  /** The watch's coalesced records; any one already following makes the watch follow. */
  records: readonly FinishSubscription[];
  persistFollowing(followingSince: string): Promise<void>;
  isAttributed(outcome: FinishObservationResult): boolean;
  boundedLegacy: boolean;
  limitMs: number;
  /** Work that will start the child's next turn by itself, read when a turn ends. */
  pendingWork(outcome: FinishObservationResult): readonly PendingWork[];
  reasonFor(result: FinishObservationResult): FinishNotificationReason;
}

/** Reports attributable results while work can still wake the assignment. */
export function createFollowing(options: Options) {
  let since = options.records
    .map((record) => record.followingSince)
    .filter((value) => value !== undefined)
    .sort()[0];
  let latest: FinishObservationResult | null = null;
  /** Set when something outside the child's own events may have settled it. */
  let stale = false;
  let wake: (() => void) | undefined;

  /** The child's last idle outcome, decided again. Nothing while it waits on a permission. */
  function recheckOutcome(): FinishObservationResult | undefined {
    stale = false;
    if (latest?.status !== "idle") return undefined;
    return { ...latest, workChanged: true, rechecked: true };
  }

  async function follow(): Promise<void> {
    const followingSince = new Date().toISOString();
    // A restart keeps following instead of waiting for another turn end.
    await options.persistFollowing(followingSince);
    since = followingSince;
  }

  function terminal(
    reason: FinishNotificationReason,
    outcome: FinishObservationResult,
    attributed: boolean,
  ): Decision {
    if (reason === "needs permission") return { notice: { reason, result: outcome }, done: false };
    if (!attributed && (reason === "errored" || reason === "was canceled")) return KEEP_WATCHING;
    return { notice: { reason, result: outcome }, done: true };
  }

  return {
    /** The observed outcome, or the follow limit once a followed child runs out of time. */
    async next(observed: Promise<FinishObservationResult>, signal: AbortSignal) {
      if (!since) return observed;
      // The losing side settles when the observation closes.
      observed.catch(() => undefined);
      const rechecked = stale && recheckOutcome();
      if (rechecked) return rechecked;
      const timer = new AbortController();
      const limit = pause(
        Math.max(0, Date.parse(since) + options.limitMs - Date.now()),
        FOLLOW_LIMIT,
        { signal: AbortSignal.any([signal, timer.signal]) },
      );
      limit.catch(() => undefined);
      const recheck = new Promise<FinishObservationResult>((resolve) => {
        wake = () => {
          const outcome = recheckOutcome();
          if (outcome) resolve(outcome);
        };
      });
      try {
        return await Promise.race<FollowOutcome>([observed, limit, recheck]);
      } finally {
        wake = undefined;
        timer.abort();
      }
    },
    /**
     * Decides the child's state again without an event from it, as when a delegation of its
     * own ended without reporting back. Only a followed child is decided again.
     */
    recheck() {
      if (!since) return;
      stale = true;
      wake?.();
    },
    async decide(outcome: FollowOutcome): Promise<Decision> {
      if (outcome === FOLLOW_LIMIT)
        return { notice: { reason: "finished", result: latest, followLimit: true }, done: true };
      const reason = options.reasonFor(outcome);
      const attributed = options.isAttributed(outcome);
      if (reason !== "finished") {
        if (reason === "needs permission") latest = outcome;
        return terminal(reason, outcome, attributed);
      }
      const isResult = attributed && !outcome.workChanged;
      if (!since && !isResult) return KEEP_WATCHING;
      const pendingWork = options.pendingWork(outcome);
      if (isResult && !(since && options.boundedLegacy)) {
        latest = outcome;
        if (!pendingWork.length) return { notice: { reason, result: outcome }, done: true };
        if (!since) await follow();
        return { notice: { reason, result: outcome, pendingWork }, done: false };
      }
      if (since && !pendingWork.length)
        return {
          notice: {
            reason,
            result: { ...(latest ?? outcome), lastMessage: null, workChanged: true },
          },
          done: true,
        };
      return KEEP_WATCHING;
    },
  };
}
