import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { AgentStreamEvent } from "./agent-sdk-types.js";

interface Rewindable {
  rewind(retireFromSeq: number): void;
}

/** State derived from committed events, scoped to one timeline and independent of sessions. */
export class TimelineDeliveryHistory {
  private readonly states = new Set<Rewindable>();

  state<T extends Rewindable>(State: new () => T): T {
    for (const existing of this.states) {
      if (existing instanceof State) return existing;
    }
    const state = new State();
    this.states.add(state);
    return state;
  }

  rewind(retireFromSeq: number): void {
    for (const state of this.states) state.rewind(retireFromSeq);
  }
}

/** Return null to suppress a duplicate or a callback to run after the write commits. */
export type TimelineDelivery = ((
  history: TimelineDeliveryHistory,
) => ((seq?: number) => void) | null) & {
  /** Set by policies backed by `TimelineNoticeLedger` so unrelated deliveries skip tail seeding. */
  readonly requiresNoticeLedger?: true;
};

/** Conversation items that end an idle notice stretch and allow fresh recurrences. */
export function isTimelineNoticeResetActivity(item: AgentTimelineItem): boolean {
  return (
    item.type === "user_message" || item.type === "assistant_message" || item.type === "tool_call"
  );
}

/** Content key for deduplicating repeated notification and error timeline items. */
export function timelineNoticeDedupeKey(item: AgentTimelineItem): string | null {
  if (item.type === "notification") {
    return `notification:${item.level}\0${item.message}`;
  }
  if (item.type === "error") {
    return `error\0${item.message}`;
  }
  return null;
}

export interface TimelineNoticeLedgerEntry {
  seq: number;
  key: string | null;
}

/**
 * Rewind-safe ledger of notices emitted since the last conversation activity
 * (`user_message`, `assistant_message`, or `tool_call`).
 *
 * Entries are stored in committed sequence order with `null` markers for activity boundaries so
 * `rewind(retireFromSeq)` restores the exact notice window at the cut.
 */
export class TimelineNoticeLedger implements Rewindable {
  private readonly entries: TimelineNoticeLedgerEntry[] = [];
  private seeded = false;
  private seedFloorSeq = 0;

  get isSeeded(): boolean {
    return this.seeded;
  }

  seed(entries: readonly TimelineNoticeLedgerEntry[], floorSeq: number): void {
    this.entries.length = 0;
    for (const entry of entries) {
      if (entry.key === null) {
        this.observeActivity(entry.seq);
      } else {
        this.recordNotice(entry.key, entry.seq);
      }
    }
    this.seedFloorSeq = floorSeq;
    this.seeded = true;
  }

  hasNotice(key: string): boolean {
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      const entry = this.entries[i]!;
      if (entry.key === null) return false;
      if (entry.key === key) return true;
    }
    return false;
  }

  recordNotice(key: string, seq?: number): void {
    this.entries.push({ seq: seq ?? 0, key });
  }

  observeActivity(seq?: number): void {
    this.entries.length = 0;
    if (seq !== undefined) {
      this.entries.push({ seq, key: null });
      this.seedFloorSeq = seq;
    }
  }

  /**
   * Single policy owner for deduplicating idle timeline notices and errors, with an optional
   * provider replacement key (such as Claude Code's `system/notification` key).
   */
  admit(item: AgentTimelineItem, replacementKey?: string): ((seq?: number) => void) | null {
    const contentKey = timelineNoticeDedupeKey(item);
    const extraKey = replacementKey ? `key:${replacementKey}` : null;
    if (
      (contentKey !== null && this.hasNotice(contentKey)) ||
      (extraKey !== null && this.hasNotice(extraKey))
    ) {
      return null;
    }
    if (contentKey === null && extraKey === null) {
      return () => {};
    }
    return (seq) => {
      if (contentKey !== null) this.recordNotice(contentKey, seq);
      if (extraKey !== null) this.recordNotice(extraKey, seq);
    };
  }

  /** Records a committed history or live item without filtering it. */
  observeCommitted(item: AgentTimelineItem, seq?: number): void {
    const contentKey = timelineNoticeDedupeKey(item);
    if (contentKey !== null) {
      this.recordNotice(contentKey, seq);
    } else if (isTimelineNoticeResetActivity(item)) {
      this.observeActivity(seq);
    }
  }

  rewind(retireFromSeq: number): void {
    if (this.seedFloorSeq > 0 && retireFromSeq <= this.seedFloorSeq) {
      this.entries.length = 0;
      this.seedFloorSeq = 0;
      this.seeded = false;
      return;
    }
    while (this.entries.length > 0 && this.entries[this.entries.length - 1]!.seq >= retireFromSeq) {
      this.entries.pop();
    }
  }
}

/** Delivery policy backed by `TimelineNoticeLedger` for generic and keyed provider notices. */
export function timelineNoticeDelivery(
  item: AgentTimelineItem,
  replacementKey?: string,
): TimelineDelivery {
  const delivery: TimelineDelivery = (history) =>
    history.state(TimelineNoticeLedger).admit(item, replacementKey);
  return Object.assign(delivery, { requiresNoticeLedger: true as const });
}

/**
 * Shared subscription and delivery boundary for sessions that attach a `TimelineDelivery` policy.
 *
 * When a `timelineOwner` is attached, the owner decides what reaches timeline history while direct
 * observers still see raw events. Without an owner, direct observers share the fallback delivery
 * history so standalone consumers receive deduplicated notices.
 */
export class TimelineSessionSubscribers {
  private readonly observers = new Set<(event: AgentStreamEvent) => void>();
  private owner?: (event: AgentStreamEvent, delivery?: TimelineDelivery) => void;

  constructor(
    private readonly providerLabel: string,
    private readonly directHistory: () => TimelineDeliveryHistory,
    private readonly onError?: (error: unknown) => void,
  ) {}

  subscribe(
    callback: (event: AgentStreamEvent, delivery?: TimelineDelivery) => void,
    options?: { timelineOwner: true },
  ): () => void {
    if (options?.timelineOwner) {
      if (this.owner) throw new Error(`${this.providerLabel} session already has a timeline owner`);
      this.owner = callback;
      return () => {
        if (this.owner === callback) this.owner = undefined;
      };
    }
    this.observers.add(callback);
    return () => {
      this.observers.delete(callback);
    };
  }

  publish(event: AgentStreamEvent, delivery?: TimelineDelivery): void {
    const owner = this.owner;
    if (owner) {
      this.invoke(() => owner(event, delivery));
    }
    if (delivery && this.observers.size > 0) {
      const record = delivery(this.directHistory());
      if (!owner && !record) return;
      record?.();
    }
    for (const observer of this.observers) {
      this.invoke(() => observer(event));
    }
  }

  clear(): void {
    this.owner = undefined;
    this.observers.clear();
  }

  private invoke(fn: () => void): void {
    if (!this.onError) {
      fn();
      return;
    }
    try {
      fn();
    } catch (error) {
      this.onError(error);
    }
  }
}
