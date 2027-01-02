import {
  isTimelineNoticeResetActivity,
  TimelineDeliveryHistory,
  timelineNoticeDedupeKey,
  timelineNoticeDelivery,
  TimelineNoticeLedger,
  type TimelineDelivery,
  type TimelineNoticeLedgerEntry,
} from "../../timeline-delivery.js";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type {
  AgentMetric,
  HistoryReply,
  AgentPersistenceHandle,
  AgentTimelineItem,
  ConversationRewindCut,
} from "../../agent-sdk-types.js";
import {
  limitAgentTimelineItemContent,
  limitAgentTimelineText,
} from "../../agent-timeline-content.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
} from "../../agent-timeline-store-types.js";
import type { ProjectedTimelineRow, TimelineRetirement } from "../../timeline-projection.js";
import type { ProviderSubagentDescriptor } from "../../provider-subagents/store.js";
import type {
  AgentTimelineBackend,
  ChildUpdatePlan,
  DeliveryEvidence,
  DeliveryKeys,
  TimelineChild,
  TimelineEntry,
  TimelineHead,
  TimelinePrompt,
  TimelineProviderSwitchIntent,
  TimelineRewindIntent,
  TimelineScope,
  TimelineSeed,
} from "./backend.js";
import { toTimelinePrompt, UnknownTimelineError, type PromptTimelineRow } from "./backend.js";
import { MemoryTimelineBackend } from "./memory-backend.js";
import { planProviderHistory, type ProviderHistoryPlan } from "./provider-history.js";
import {
  TIMELINE_SEARCH_PAGE_SIZE,
  createTimelineSearchPattern,
  matchTimelineSearchRow,
  type TimelineSearchLocation,
} from "./search.js";

export type { TimelineSearchLocation } from "./search.js";

export type {
  DeliveryEvidence,
  DeliveryKeys,
  TimelineChild,
  TimelineEntry,
  TimelineHead,
  TimelineProviderSwitchIntent,
  TimelineRewindIntent,
  TimelineScope,
  TimelineSeed,
} from "./backend.js";
export type { TimelineRetirement } from "../../timeline-projection.js";

export interface TimelinePrompts {
  head: TimelineHead;
  rows: PromptTimelineRow[];
}

export interface TimelineCommit {
  row: AgentTimelineRow;
  /** Canonical stored row anchor (`timeline_rows.seq_start`). */
  seqStart: number;
  epoch: string;
  /** Rewinds applied to this history so far. */
  retirementCount: number;
}

export interface TimelineRetirementCommit {
  retirement: TimelineRetirement;
  /** The rows that left the active conversation. They stay stored. */
  retiredRows: ProjectedTimelineRow[];
  /** The provider children the retired rows spawned, and their descendants. They stay stored. */
  retiredChildIds: string[];
  epoch: string;
  retirementCount: number;
}

export type TimelineRewindCompletion =
  | ({ kind: "retired" } & TimelineRetirementCommit)
  /** Committed, but `publish` threw; see `TimelineIngestResult`. */
  | ({ kind: "unpublished"; error: unknown } & TimelineRetirementCommit)
  /** No rewind with this id is open: it completed or was abandoned. Nothing changed. */
  | { kind: "absent" };

export type TimelineProviderSwitchCommit =
  | ({ kind: "committed"; activeSegmentStartSeq: number } & TimelineCommit)
  /** Committed, but `publish` threw; see `TimelineIngestResult`. */
  | ({ kind: "unpublished"; activeSegmentStartSeq: number; error: unknown } & TimelineCommit)
  /** No switch with this id is open: it completed or was abandoned. Nothing changed. */
  | { kind: "absent" };

/**
 * What the provider's own history says about an open rewind, judged against the active prompts.
 * `unknown` carries the reason the evidence does not decide it.
 */
export type TimelineRewindVerdict =
  | { kind: "unchanged" }
  | { kind: "applied"; cut: ConversationRewindCut }
  | { kind: "unknown"; reason: string }
  /** No rewind with this id is open. */
  | { kind: "absent" };

/** The timeline was closed for shutdown; it takes no more operations. */
export class TimelineClosedError extends Error {
  constructor() {
    super("The agent timeline is closed");
    this.name = "TimelineClosedError";
  }
}

/** The timeline's epoch or retirement count changed during a multi-batch walk. */
export class TimelineHistoryChangedError extends Error {
  constructor(message = "History changed while reading timeline") {
    super(message);
    this.name = "TimelineHistoryChangedError";
  }
}

export interface TimelineWalkBackOptions {
  /** Start strictly before this row anchor (`seqStart < beforeSeq`). Omit to start from the newest row. */
  beforeSeq?: number;
  /** Number of rows per backend batch. Defaults to 200. */
  batchSize?: number;
  /**
   * When supplied, every step (including the first) checks that the history still matches this
   * epoch and retirement count. When omitted, the first step captures the current head.
   */
  expected?: Pick<TimelineHead, "epoch" | "retirementCount">;
}

export interface TimelineSearchOptions {
  query: string;
  cursor?: number;
  batchSize?: number;
}

export interface TimelineSearchResult {
  epoch: string;
  retirementCount: number;
  locations: TimelineSearchLocation[];
  nextCursor: number | null;
}

const DEFAULT_WALK_BATCH_SIZE = 200;

export class TimelineRewindPendingError extends Error {
  constructor(readonly intent: TimelineRewindIntent) {
    super("Another rewind of this conversation has not settled");
    this.name = "TimelineRewindPendingError";
  }
}

export class TimelineProviderSwitchPendingError extends Error {
  constructor(readonly intent: TimelineProviderSwitchIntent) {
    super("Another provider switch of this conversation has not settled");
    this.name = "TimelineProviderSwitchPendingError";
  }
}

/** The rewind target is not an active prompt: it never existed or a rewind already retired it. */
export class TimelineRewindTargetError extends Error {
  constructor(readonly messageId: string) {
    super("The message to rewind to is no longer in the conversation");
    this.name = "TimelineRewindTargetError";
  }
}

/** The rewind target belongs to a provider segment before the latest provider switch. */
export class TimelineRewindSegmentBoundaryError extends Error {
  constructor(readonly messageId: string) {
    super("Cannot rewind to a message from a previous provider segment");
    this.name = "TimelineRewindSegmentBoundaryError";
  }
}

/** The provider's cut does not resolve to a prompt at or before the target. */
export class TimelineRewindBoundaryError extends Error {
  constructor(readonly intent: TimelineRewindIntent) {
    super("The provider's rewind boundary does not match this conversation");
    this.name = "TimelineRewindBoundaryError";
  }
}

export type TimelineIngestResult =
  | ({ kind: "recorded" } & TimelineCommit)
  /**
   * The row is committed but `publish` threw. The commit stands and nothing retries the
   * publication; ingesting the same submitted prompt again returns `duplicate`.
   */
  | ({ kind: "unpublished"; error: unknown } & TimelineCommit)
  /** A submitted prompt with this `clientMessageId` is already recorded; nothing was published. */
  | ({ kind: "duplicate" } & TimelineCommit)
  /** Late output for a retired item or turn. Nothing was recorded or published. */
  | { kind: "dropped" };

export type TimelineAppendResult =
  | { kind: "recorded"; commits: TimelineCommit[] }
  /** The rows are committed but `publish` threw; see `TimelineIngestResult`. */
  | { kind: "unpublished"; commits: TimelineCommit[]; error: unknown };

export type TimelineImportResult =
  | { kind: "imported"; head: TimelineHead }
  /** The scope already has history; nothing changed. */
  | { kind: "present"; head: TimelineHead };

export type TimelineReconcileResult =
  /** The provider's history holds what the owned history holds. Nothing changed. */
  | { kind: "unchanged" }
  /** The provider continued the conversation; its turns were appended. */
  | { kind: "appended"; commits: TimelineCommit[] }
  /** Committed, but `publish` threw; see `TimelineIngestResult`. */
  | { kind: "unpublished"; commits: TimelineCommit[]; error: unknown }
  /** The provider's history disagrees with the owned history, which is kept unchanged. */
  | { kind: "diverged"; reason: string; unverifiedReply?: true }
  /** A rewind is open; it settles first. Nothing changed. */
  | { kind: "rewind_open" }
  /** A provider switch is open; it settles first. Nothing changed. */
  | { kind: "provider_switch_open" };

export interface TimelineIngestOptions {
  delivery?: TimelineDelivery;
  /**
   * Runs right after the commit, before any later operation on the agent's timeline starts, so
   * publications leave in commit order. Not called when the commit fails or is a duplicate.
   * A throw does not undo the commit: the write resolves `unpublished` with the error.
   */
  publish?: (commit: TimelineCommit) => void;
}

export interface TimelineAppendOptions {
  /** See `TimelineIngestOptions.publish`. */
  publish?: (commits: TimelineCommit[]) => void;
}

/**
 * Where a new history lives. `inMemory` keeps an agent's history, its children included, in
 * process memory only, for agents that must leave nothing on disk; it ends with the process.
 */
export interface TimelineRetention {
  inMemory?: boolean;
}

/**
 * Owner of agent timeline history: item identity, sequence numbers, projection, and reads.
 *
 * Operations on one agent (its root history and its provider children) run in call order. A read
 * observes every write called before it, whether or not the caller awaited that write. A write
 * that fails rejects, consumes no sequence number, and publishes nothing.
 */
export class AgentTimeline {
  private readonly deliveries = new Map<string, TimelineDeliveryHistory>();
  private readonly tails = new Map<string, Promise<void>>();
  private readonly sizes = new Map<string, number>();
  private closed = false;

  /** Agents whose history lives only in `memory`; see `TimelineRetention`. */
  private readonly memoryAgents = new Set<string>();

  constructor(
    private readonly backend: AgentTimelineBackend = new MemoryTimelineBackend(),
    private readonly memory: AgentTimelineBackend = new MemoryTimelineBackend(),
  ) {}

  describe(scope: TimelineScope): Promise<TimelineHead | null> {
    return this.run(scope, () => this.backendFor(scope).head(scope));
  }

  /** Creates the scope's history with a new identity, replacing any existing history. */
  create(
    scope: TimelineScope,
    seed: TimelineSeed = {},
    options: TimelineRetention = {},
  ): Promise<TimelineHead> {
    return this.run(scope, async () => {
      this.retain(scope, options);
      const head = await this.backendFor(scope).create(scope, seed);
      this.deliveries.delete(sizeKey(scope));
      return this.track(scope, head);
    });
  }

  /** Returns the existing history, or creates an empty one. */
  open(scope: TimelineScope): Promise<TimelineHead> {
    return this.run(scope, async () => {
      const existing = await this.backendFor(scope).head(scope);
      return existing ?? this.track(scope, await this.backendFor(scope).create(scope, {}));
    });
  }

  /**
   * Creates the scope's history from the provider's, in one commit, when the scope has none.
   * Existing history is left as it is, so repeating an import adds nothing.
   */
  importHistory(
    scope: TimelineScope,
    entries: readonly TimelineEntry[],
    options: { timestamp?: string } & TimelineRetention = {},
  ): Promise<TimelineImportResult> {
    return this.run(scope, async () => {
      this.retain(scope, options);
      const existing = await this.backendFor(scope).head(scope);
      if (existing) return { kind: "present", head: existing };
      const head = await this.backendFor(scope).create(scope, {
        entries: entries.map(providerHistoryEntry),
        timestamp: options.timestamp,
      });
      return { kind: "imported", head: this.track(scope, head) };
    });
  }

  /**
   * Appends what the provider's history has after the owned history, which is never changed. When
   * the histories differ in any compared content the result is `diverged` and nothing is written;
   * see `planProviderHistory` for what is compared and what continuation is supported.
   */
  reconcileProviderHistory(
    scope: TimelineScope,
    entries: readonly TimelineEntry[],
    options?: ReconcileOptions,
  ): Promise<TimelineReconcileResult> {
    return this.run(scope, async () => {
      const head = await this.requireHead(scope);
      if (head.rewind) return { kind: "rewind_open" };
      if (head.providerSwitch) return { kind: "provider_switch_open" };
      const promptRows = await this.backendFor(scope).promptRows(scope);
      const plan = planProviderHistory({
        promptRows,
        provider: entries.map(withProviderMessageId),
        activeSegmentStartSeq: head.activeSegmentStartSeq,
      });
      let continuation: TimelineEntry[] | undefined;
      if (plan.kind === "append") continuation = plan.entries;
      if (plan.kind === "check_reply") continuation = plan.continuation;
      // A stale replay must not restore prompts retired inside the current provider segment.
      if (options?.rejectRewoundPrompts && head.retirementCount > 0 && continuation) {
        const retired = await this.backendFor(scope).promptRows(scope, "retired");
        const ids = new Set(
          retired
            .filter((row) => row.seqStart > head.activeSegmentStartSeq)
            .map(toTimelinePrompt)
            .map((prompt) => prompt.providerMessageId ?? prompt.messageId),
        );
        if (
          continuation.some(
            ({ item, providerMessageId }) =>
              item.type === "user_message" && ids.has(providerMessageId ?? item.messageId),
          )
        ) {
          throw new Error(
            "The provider replayed a rewound prompt. Check the thread in Codex and retry.",
          );
        }
      }
      const gap = plan.kind === "check_reply" ? head.seq - plan.promptSeq : 0;
      const last = gap === 1 ? await this.backendFor(scope).lastItem(scope) : undefined;
      options?.validate?.(head);
      const resolved =
        plan.kind === "check_reply" ? resolveReply(plan, entries, gap, last, options) : plan;
      // A later answer seals the gap. Report it only after ruling out append-only recovery.
      if (
        resolved.kind === "unchanged" &&
        plan.kind === "check_reply" &&
        plan.previous &&
        replyStatus(plan.previous.reply.item, entries, options?.replies) === "completed" &&
        replyStatus(plan.reply.item, entries, options?.replies) === "completed"
      ) {
        const rows = await this.backendFor(scope).rowsAfter(scope, {
          afterSeq: plan.previous.promptSeq,
          limit: 4,
        });
        if (
          hasMissingPreviousReply(rows, plan.previous.promptSeq, plan, head.seq) &&
          options?.canRecoverReply?.() !== false
        ) {
          return {
            kind: "diverged",
            reason: "A completed Codex reply is missing before the last prompt",
          };
        }
      }
      if (resolved.kind !== "append") return resolved;
      const commits = await this.commit(scope, resolved.entries);
      this.observeCommittedNotices(scope, commits);
      const failure = publishCommitted(options?.publish, commits);
      return failure
        ? { kind: "unpublished", commits, error: failure.error }
        : { kind: "appended", commits };
    });
  }

  /** The agent's provider children, retired ones included. */
  listChildren(agentId: string, ids?: ReadonlySet<string>): Promise<TimelineChild[]> {
    if (ids) {
      const requested = [...ids];
      return this.run({ agentId }, async () => {
        const backend = this.backendFor({ agentId });
        const children: TimelineChild[] = [];
        for (const subagentId of requested) {
          const child = await backend.child({ agentId, subagentId });
          if (child) children.push(child);
        }
        return children;
      });
    }
    return this.run({ agentId }, () => this.backendFor({ agentId }).children(agentId));
  }

  /**
   * Stores the descriptor `update` derives from the child's current one, creating the child when
   * absent. A retired child is left as it is and resolves null.
   */
  recordChild(
    scope: TimelineScope,
    update: (previous: ProviderSubagentDescriptor | null) => ProviderSubagentDescriptor,
  ): Promise<ProviderSubagentDescriptor | null> {
    return this.run(scope, async () => {
      const child = await this.backendFor(scope).child(scope);
      if (child?.retired) return null;
      const descriptor = update(child?.descriptor ?? null);
      await this.backendFor(scope).setChild(scope, descriptor);
      return descriptor;
    });
  }

  /** Atomically updates matching non-retired children under `agentId` in a single commit. */
  updateChildren<T>(
    agentId: string,
    update: (children: readonly TimelineChild[]) => ChildUpdatePlan<T>,
  ): Promise<T> {
    return this.run({ agentId }, () =>
      this.backendFor({ agentId }).updateChildren(agentId, update),
    );
  }

  /** Appends to a child's history, creating the child when absent. A retired child resolves null. */
  recordChildEntries(
    scope: TimelineScope,
    entries: readonly TimelineEntry[],
  ): Promise<TimelineCommit[] | null> {
    return this.run(scope, async () => {
      const child = await this.backendFor(scope).child(scope);
      if (child?.retired) return null;
      if (!child) this.track(scope, await this.backendFor(scope).create(scope, {}));
      return entries.length === 0 ? [] : await this.commit(scope, entries);
    });
  }

  /** Deletes a child's history. A retired child stays stored and resolves false. */
  removeChild(scope: TimelineScope): Promise<boolean> {
    return this.run(scope, async () => {
      const child = await this.backendFor(scope).child(scope);
      if (child?.retired) return false;
      await this.backendFor(scope).delete(scope);
      this.deliveries.delete(sizeKey(scope));
      this.sizes.delete(sizeKey(scope));
      return true;
    });
  }

  /** Deleting an agent's root history deletes all of its children's too. */
  delete(scope: TimelineScope): Promise<void> {
    return this.run(scope, async () => {
      await this.backendFor(scope).delete(scope);
      this.deliveries.delete(sizeKey(scope));
      if (scope.subagentId !== undefined) {
        this.sizes.delete(sizeKey(scope));
        return;
      }
      this.memoryAgents.delete(scope.agentId);
      this.forgetResidentSizes(scope.agentId);
    });
  }

  ingest(
    scope: TimelineScope,
    entry: TimelineEntry,
    options?: TimelineIngestOptions,
  ): Promise<TimelineIngestResult> {
    return this.run(scope, async () => {
      const clientMessageId = submittedPromptId(entry.item);
      if (clientMessageId) {
        const existing = await this.backendFor(scope).findSubmittedPrompt(scope, clientMessageId);
        if (existing) {
          const head = await this.requireHead(scope);
          return {
            kind: "duplicate",
            row: existing,
            seqStart: existing.seq,
            epoch: head.epoch,
            retirementCount: head.retirementCount,
          };
        }
      }
      if (await this.backendFor(scope).isRetired(scope, entry)) return { kind: "dropped" };
      let delivery = options?.delivery;
      if (!delivery && timelineNoticeDedupeKey(entry.item) !== null) {
        delivery = timelineNoticeDelivery(entry.item);
      }
      let record: ReturnType<TimelineDelivery> | undefined;
      if (delivery) {
        const history = this.deliveryHistory(scope);
        if (delivery.requiresNoticeLedger) {
          const ledger = history.state(TimelineNoticeLedger);
          if (!ledger.isSeeded) {
            await this.ensureNoticeLedgerSeeded(scope, ledger);
          }
        }
        record = delivery(history);
        if (!record) return { kind: "dropped" };
      }
      const [commit] = await this.commit(scope, [entry]);
      record?.(commit.row.seq);
      if (!delivery && isTimelineNoticeResetActivity(entry.item)) {
        this.deliveries
          .get(sizeKey(scope))
          ?.state(TimelineNoticeLedger)
          .observeActivity(commit.row.seq);
      }
      const failure = publishCommitted(options?.publish, commit);
      return failure
        ? { kind: "unpublished", ...commit, error: failure.error }
        : { kind: "recorded", ...commit };
    });
  }

  /** Appends provider history entries in one commit, without submitted-prompt deduplication. */
  append(
    scope: TimelineScope,
    entries: readonly TimelineEntry[],
    options?: TimelineAppendOptions,
  ): Promise<TimelineAppendResult> {
    return this.run(scope, async () => {
      const commits =
        entries.length === 0 ? [] : await this.commit(scope, entries.map(providerHistoryEntry));
      this.observeCommittedNotices(scope, commits);
      const failure = publishCommitted(options?.publish, commits);
      return failure
        ? { kind: "unpublished", commits, error: failure.error }
        : { kind: "recorded", commits };
    });
  }

  attachProviderMessageId(
    scope: TimelineScope,
    clientMessageId: string,
    providerMessageId: string,
    options?: { providerPromptText?: string },
  ): Promise<AgentTimelineRow | null> {
    const boundedOptions =
      options?.providerPromptText !== undefined
        ? {
            ...options,
            providerPromptText: limitAgentTimelineText(options.providerPromptText),
          }
        : options;
    return this.run(scope, () =>
      this.backendFor(scope).attachProviderMessageId(
        scope,
        clientMessageId,
        providerMessageId,
        boundedOptions,
      ),
    );
  }

  /** Records a completed turn's metrics on its footer row. Null when the turn has none. */
  stampTurnMetrics(
    scope: TimelineScope,
    metrics: AgentMetric[],
    options?: { turnId?: string },
  ): Promise<ProjectedTimelineRow | null> {
    return this.run(scope, () => this.backendFor(scope).stampTurnMetrics(scope, metrics, options));
  }

  findSubmittedPrompt(
    scope: TimelineScope,
    clientMessageId: string,
  ): Promise<AgentTimelineRow | null> {
    return this.run(scope, () =>
      this.backendFor(scope).findSubmittedPrompt(scope, clientMessageId),
    );
  }

  fetch(
    scope: TimelineScope,
    options: AgentTimelineFetchOptions = {},
  ): Promise<AgentTimelineFetchResult> {
    return this.run(scope, () => this.backendFor(scope).fetch(scope, options));
  }

  /**
   * Streams active projected rows newest-first in bounded batches, bounding each item's content
   * on read and rejecting with `TimelineHistoryChangedError` if the epoch or retirement count
   * changes between batches.
   */
  walkBack(
    scope: TimelineScope,
    options: TimelineWalkBackOptions = {},
  ): AsyncGenerator<ProjectedTimelineRow, void, undefined> {
    return this.walk(scope, "backward", {
      cursorSeq: options.beforeSeq,
      batchSize: options.batchSize,
      expected: options.expected,
    });
  }

  /**
   * Searches active projected user and assistant messages forward from `cursor`
   * (`seqStart > cursor`) in bounded batches. Rejects with `TimelineHistoryChangedError`
   * if history changes mid-search.
   */
  async search(
    scope: TimelineScope,
    options: TimelineSearchOptions,
  ): Promise<TimelineSearchResult> {
    const head = await this.run(scope, () => this.requireHead(scope));
    const locations: TimelineSearchLocation[] = [];
    if (!options.query.trim()) {
      return {
        epoch: head.epoch,
        retirementCount: head.retirementCount,
        locations,
        nextCursor: null,
      };
    }
    const pattern = createTimelineSearchPattern(options.query);
    let nextCursor: number | null = null;
    let lastYield = performance.now();
    try {
      for await (const entry of this.walkForward(scope, {
        afterSeq: options.cursor,
        batchSize: options.batchSize,
        expected: head,
      })) {
        const match = matchTimelineSearchRow(entry, pattern);
        if (match) {
          if (locations.length === TIMELINE_SEARCH_PAGE_SIZE) {
            nextCursor = locations[TIMELINE_SEARCH_PAGE_SIZE - 1]!.seq;
            break;
          }
          locations.push(match);
        }
        if (performance.now() - lastYield >= 8) {
          await setImmediate();
          lastYield = performance.now();
        }
      }
      await this.run(scope, async () => {
        assertSameHistoryHead(await this.requireHead(scope), head);
      });
    } catch (error) {
      if (error instanceof TimelineHistoryChangedError) {
        throw new TimelineHistoryChangedError("History changed; search again");
      }
      throw error;
    }
    return {
      epoch: head.epoch,
      retirementCount: head.retirementCount,
      locations,
      nextCursor,
    };
  }

  /** The active user prompt rows and the head they belong to, without replies or tool output. */
  readPrompts(scope: TimelineScope): Promise<TimelinePrompts> {
    return this.run(scope, async () => ({
      head: await this.requireHead(scope),
      rows: await this.backendFor(scope).promptRows(scope),
    }));
  }

  /** What the history shows of messages sent to the agent, to tell which ones reached it. */
  findDeliveryEvidence(scope: TimelineScope, keys: DeliveryKeys): Promise<DeliveryEvidence> {
    return this.run(scope, () => this.backendFor(scope).findDeliveryEvidence(scope, keys));
  }

  lastItem(scope: TimelineScope): Promise<AgentTimelineItem | null> {
    return this.run(scope, () => this.backendFor(scope).lastItem(scope));
  }

  /**
   * The newest assistant reply, with its streamed chunks joined in order. Notifications within
   * an identified reply can sit between its chunks. Null when there is no assistant message.
   */
  lastAssistantMessage(scope: TimelineScope, turnId?: string): Promise<string | null> {
    return this.run(scope, () => this.backendFor(scope).lastAssistantMessage(scope, turnId));
  }

  /**
   * Opens a durable provider-switch intent. Refused while a rewind or another switch is open.
   */
  beginProviderSwitch(
    scope: TimelineScope,
    input: Omit<TimelineProviderSwitchIntent, "id" | "phase" | "markerSeq">,
  ): Promise<TimelineProviderSwitchIntent> {
    return this.run(scope, async () => {
      const head = await this.requireHead(scope);
      if (head.rewind) throw new TimelineRewindPendingError(head.rewind);
      if (head.providerSwitch) throw new TimelineProviderSwitchPendingError(head.providerSwitch);
      const intent: TimelineProviderSwitchIntent = {
        ...input,
        id: randomUUID(),
        phase: "preparing",
      };
      await this.backendFor(scope).setProviderSwitch(scope, intent);
      return intent;
    });
  }

  /**
   * Atomically appends the `provider_switch` marker, advances `activeSegmentStartSeq`, clears
   * live tool-call identities and retired keys, and moves the intent to `marker_committed`.
   */
  commitProviderSwitch(
    scope: TimelineScope,
    intentId: string,
    options: {
      markerEntry: TimelineEntry;
      targetPersistence?: AgentPersistenceHandle | null;
      publish?: (commit: TimelineCommit) => void;
    },
  ): Promise<TimelineProviderSwitchCommit> {
    return this.run(scope, async () => {
      const head = await this.requireHead(scope);
      const intent = head.providerSwitch;
      if (intent?.id !== intentId) return { kind: "absent" };
      const nextIntent: TimelineProviderSwitchIntent = {
        ...intent,
        phase: "marker_committed",
        ...(options.targetPersistence !== undefined
          ? { targetPersistence: options.targetPersistence }
          : {}),
      };
      const result = await this.backendFor(scope).commitProviderSwitch(scope, {
        markerEntry: boundEntry(options.markerEntry),
        nextIntent,
      });
      this.track(scope, result.head);
      const commit: TimelineCommit = {
        row: result.row,
        seqStart: result.row.seq,
        epoch: result.head.epoch,
        retirementCount: result.head.retirementCount,
      };
      const failure = publishCommitted(options.publish, commit);
      return failure
        ? {
            kind: "unpublished",
            error: failure.error,
            activeSegmentStartSeq: result.head.activeSegmentStartSeq,
            ...commit,
          }
        : {
            kind: "committed",
            activeSegmentStartSeq: result.head.activeSegmentStartSeq,
            ...commit,
          };
    });
  }

  /** Closes a committed provider switch once `StoredAgentRecord` has been updated. */
  completeProviderSwitch(scope: TimelineScope, intentId: string): Promise<void> {
    return this.run(scope, async () => {
      const head = await this.requireHead(scope);
      if (head.providerSwitch?.id === intentId) {
        await this.backendFor(scope).setProviderSwitch(scope, null);
      }
    });
  }

  /** Closes an uncommitted (`preparing`) provider switch. History is unchanged. */
  abandonProviderSwitch(scope: TimelineScope, intentId: string): Promise<void> {
    return this.run(scope, async () => {
      const head = await this.requireHead(scope);
      if (head.providerSwitch?.id === intentId && head.providerSwitch.phase === "preparing") {
        await this.backendFor(scope).setProviderSwitch(scope, null);
      }
    });
  }

  /**
   * Refuses a files-only rewind whose target belongs to a previous provider segment or while a
   * provider switch is pending, before the caller cancels a running turn.
   */
  assertRewindTargetInActiveSegment(scope: TimelineScope, messageId: string): Promise<void> {
    return this.run(scope, async () => {
      const head = await this.backendFor(scope).head(scope);
      if (!head) return;
      if (head.providerSwitch) throw new TimelineProviderSwitchPendingError(head.providerSwitch);
      if (head.activeSegmentStartSeq <= 0) return;
      const target = (await this.prompts(scope)).find(
        (prompt) => prompt.messageId === messageId || prompt.providerMessageId === messageId,
      );
      if (!target) throw new TimelineRewindTargetError(messageId);
      if (target.seqStart <= head.activeSegmentStartSeq) {
        throw new TimelineRewindSegmentBoundaryError(messageId);
      }
    });
  }

  /**
   * Opens a rewind to before the active prompt `messageId`. While it is open, `describe` reports it,
   * and a second rewind is refused until this one completes or is abandoned.
   */
  beginRewind(scope: TimelineScope, messageId: string): Promise<TimelineRewindIntent> {
    return this.run(scope, async () => {
      const head = await this.requireHead(scope);
      if (head.rewind) throw new TimelineRewindPendingError(head.rewind);
      if (head.providerSwitch) throw new TimelineProviderSwitchPendingError(head.providerSwitch);
      const target = (await this.prompts(scope)).find((prompt) => prompt.messageId === messageId);
      if (!target) throw new TimelineRewindTargetError(messageId);
      if (target.seqStart <= head.activeSegmentStartSeq) {
        throw new TimelineRewindSegmentBoundaryError(messageId);
      }
      const intent: TimelineRewindIntent = {
        id: randomUUID(),
        messageId,
        targetSeq: target.seqStart,
      };
      await this.backendFor(scope).setRewind(scope, intent);
      return intent;
    });
  }

  /** Records that the provider applied the rewind, before the retirement is committed. */
  recordRewindCut(
    scope: TimelineScope,
    intentId: string,
    cut: ConversationRewindCut,
  ): Promise<TimelineRewindIntent | null> {
    return this.run(scope, async () => {
      const head = await this.requireHead(scope);
      if (head.rewind?.id !== intentId) return null;
      const intent = { ...head.rewind, cut };
      await this.backendFor(scope).setRewind(scope, intent);
      return intent;
    });
  }

  /** Closes a rewind the provider is known not to have applied. History is unchanged. */
  abandonRewind(scope: TimelineScope, intentId: string): Promise<void> {
    return this.run(scope, async () => {
      const head = await this.requireHead(scope);
      if (head.rewind?.id === intentId) await this.backendFor(scope).setRewind(scope, null);
    });
  }

  /**
   * Judges an open rewind from the prompt ids the provider's current history holds, in order.
   * Changes nothing; the caller settles the rewind from the verdict.
   */
  judgeRewind(
    scope: TimelineScope,
    intentId: string,
    providerPromptIds: readonly string[],
  ): Promise<TimelineRewindVerdict> {
    return this.run(scope, async () => {
      const head = await this.requireHead(scope);
      const intent = head.rewind;
      if (intent?.id !== intentId) return { kind: "absent" };
      const segmentPrompts = activeSegmentPrompts(
        await this.prompts(scope),
        head.activeSegmentStartSeq,
      );
      return judgeRewindEvidence(intent, segmentPrompts, providerPromptIds);
    });
  }

  /**
   * Retires the turns the recorded cut removed, and closes the rewind, in one commit. Completing a
   * rewind that is no longer open changes nothing, so a repeat cannot retire later turns.
   */
  completeRewind(
    scope: TimelineScope,
    intentId: string,
    options?: { publish?: (commit: TimelineRetirementCommit) => void },
  ): Promise<TimelineRewindCompletion> {
    return this.run(scope, async () => {
      const head = await this.requireHead(scope);
      const intent = head.rewind;
      if (intent?.id !== intentId) return { kind: "absent" };
      if (!intent.cut) throw new Error("Cannot complete a rewind before its provider outcome");
      const segmentPrompts = activeSegmentPrompts(
        await this.prompts(scope),
        head.activeSegmentStartSeq,
      );
      const retireFromSeq = resolveRetireFromSeq(intent, segmentPrompts);
      if (retireFromSeq === null || retireFromSeq <= head.activeSegmentStartSeq) {
        throw new TimelineRewindBoundaryError(intent);
      }
      const result = await this.backendFor(scope).retire(scope, {
        retireFromSeq,
        selectChildren: childrenSpawnedBy,
      });
      this.track(scope, result.head);
      this.deliveries.get(sizeKey(scope))?.rewind(retireFromSeq);
      const commit: TimelineRetirementCommit = {
        retirement: result.retirement,
        retiredRows: result.retiredRows,
        retiredChildIds: result.retiredChildIds,
        epoch: result.head.epoch,
        retirementCount: result.head.retirementCount,
      };
      const failure = publishCommitted(options?.publish, commit);
      return failure
        ? { kind: "unpublished", error: failure.error, ...commit }
        : { kind: "retired", ...commit };
    });
  }

  /**
   * Resolves once every operation called before it has finished, including its publication.
   * Callers use it so an event published outside the timeline cannot overtake queued writes.
   */
  settled(scope: TimelineScope): Promise<void> {
    // A closed timeline takes no operations, so the ones already queued are all there is.
    if (this.closed) return this.tails.get(scope.agentId) ?? Promise.resolve();
    return this.run(scope, settledOperation);
  }

  /**
   * Refuses new operations with `TimelineClosedError` and resolves once every operation called
   * before it has finished. The daemon calls it before closing the store.
   */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(this.tails.values());
    this.deliveries.clear();
  }

  /** Projected row count as of the last committed write, for diagnostics. */
  residentSize(scope: TimelineScope): number | null {
    return this.sizes.get(sizeKey(scope)) ?? null;
  }

  /** Stops reporting sizes for an agent and its children, such as when the agent closes. */
  forgetResidentSizes(agentId: string): void {
    this.sizes.delete(sizeKey({ agentId }));
    const childPrefix = sizeKey({ agentId, subagentId: "" });
    for (const key of this.sizes.keys()) {
      if (key.startsWith(childPrefix)) this.sizes.delete(key);
    }
  }

  private walkForward(
    scope: TimelineScope,
    options: {
      afterSeq?: number;
      batchSize?: number;
      expected?: Pick<TimelineHead, "epoch" | "retirementCount">;
    } = {},
  ): AsyncGenerator<ProjectedTimelineRow, void, undefined> {
    return this.walk(scope, "forward", {
      cursorSeq: options.afterSeq,
      batchSize: options.batchSize,
      expected: options.expected,
    });
  }

  private async *walk(
    scope: TimelineScope,
    direction: "backward" | "forward",
    options: {
      cursorSeq?: number;
      batchSize?: number;
      expected?: Pick<TimelineHead, "epoch" | "retirementCount">;
    } = {},
  ): AsyncGenerator<ProjectedTimelineRow, void, undefined> {
    const batchSize = normalizeWalkBatchSize(options.batchSize);
    let pinned: Pick<TimelineHead, "epoch" | "retirementCount"> | null = options.expected
      ? { epoch: options.expected.epoch, retirementCount: options.expected.retirementCount }
      : null;
    let cursorSeq = options.cursorSeq;
    for (;;) {
      const batch = await this.run(scope, async () => {
        const head = await this.requireHead(scope);
        if (pinned === null) {
          pinned = { epoch: head.epoch, retirementCount: head.retirementCount };
        } else {
          assertSameHistoryHead(head, pinned);
        }
        const backend = this.backendFor(scope);
        return direction === "backward"
          ? await backend.rowsBefore(scope, { beforeSeq: cursorSeq, limit: batchSize })
          : await backend.rowsAfter(scope, { afterSeq: cursorSeq, limit: batchSize });
      });
      if (batch.length === 0) return;
      for (const row of batch) {
        yield boundProjectedRow(row);
      }
      if (batch.length < batchSize) return;
      cursorSeq = batch[batch.length - 1]!.seqStart;
    }
  }

  private deliveryHistory(scope: TimelineScope): TimelineDeliveryHistory {
    const key = sizeKey(scope);
    let history = this.deliveries.get(key);
    if (!history) {
      history = new TimelineDeliveryHistory();
      this.deliveries.set(key, history);
    }
    return history;
  }

  private observeCommittedNotices(scope: TimelineScope, commits: readonly TimelineCommit[]): void {
    const history = this.deliveries.get(sizeKey(scope));
    if (!history || commits.length === 0) return;
    const ledger = history.state(TimelineNoticeLedger);
    if (!ledger.isSeeded) return;
    for (const commit of commits) {
      ledger.observeCommitted(commit.row.item, commit.row.seq);
    }
  }

  private async ensureNoticeLedgerSeeded(
    scope: TimelineScope,
    ledger: TimelineNoticeLedger,
  ): Promise<void> {
    const entries: TimelineNoticeLedgerEntry[] = [];
    let floorSeq = 0;
    await this.backendFor(scope).walkActiveCommitsBack(scope, ({ seq, item }) => {
      if (isTimelineNoticeResetActivity(item)) {
        floorSeq = seq;
        entries.push({ seq, key: null });
        return false;
      }
      const key = timelineNoticeDedupeKey(item);
      if (key !== null) {
        entries.push({ seq, key });
      }
      return true;
    });
    entries.reverse();
    ledger.seed(entries, floorSeq);
  }

  private async commit(
    scope: TimelineScope,
    entries: readonly TimelineEntry[],
  ): Promise<TimelineCommit[]> {
    const { committed, head } = await this.backendFor(scope).append(scope, entries.map(boundEntry));
    this.track(scope, head);
    return committed.map(({ row, seqStart }) => ({
      row,
      seqStart,
      epoch: head.epoch,
      retirementCount: head.retirementCount,
    }));
  }

  private async requireHead(scope: TimelineScope): Promise<TimelineHead> {
    const head = await this.backendFor(scope).head(scope);
    if (!head) throw new UnknownTimelineError(scope);
    return head;
  }

  private backendFor(scope: TimelineScope): AgentTimelineBackend {
    return this.memoryAgents.has(scope.agentId) ? this.memory : this.backend;
  }

  private async prompts(scope: TimelineScope): Promise<TimelinePrompt[]> {
    return (await this.backendFor(scope).promptRows(scope)).map(toTimelinePrompt);
  }

  /** An agent stays in memory until its history is deleted. */
  private retain(scope: TimelineScope, options: TimelineRetention): void {
    if (options.inMemory && scope.subagentId === undefined) this.memoryAgents.add(scope.agentId);
  }

  private track(scope: TimelineScope, head: TimelineHead): TimelineHead {
    this.sizes.set(sizeKey(scope), head.size);
    return head;
  }

  private run<T>(scope: TimelineScope, operation: () => T | Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new TimelineClosedError());
    const key = scope.agentId;
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(operation);
    const tail = result.then(settledOperation, settledOperation);
    this.tails.set(key, tail);
    void tail.finally(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }
}

function settledOperation(): void {}

function assertSameHistoryHead(
  head: TimelineHead,
  expected: Pick<TimelineHead, "epoch" | "retirementCount">,
): void {
  if (head.epoch !== expected.epoch || head.retirementCount !== expected.retirementCount) {
    throw new TimelineHistoryChangedError();
  }
}

function normalizeWalkBatchSize(batchSize: number | undefined): number {
  if (batchSize === undefined) return DEFAULT_WALK_BATCH_SIZE;
  const normalized = Math.floor(batchSize);
  if (!Number.isFinite(normalized) || normalized < 1) {
    throw new RangeError(`Timeline walk batchSize must be a positive integer, got ${batchSize}`);
  }
  return normalized;
}

function boundProjectedRow(row: ProjectedTimelineRow): ProjectedTimelineRow {
  const item = limitAgentTimelineItemContent(row.item);
  return item === row.item ? row : { ...row, item };
}

function boundEntry(entry: TimelineEntry): TimelineEntry {
  const item = limitAgentTimelineItemContent(entry.item);
  if (entry.providerPromptText === undefined) {
    return item === entry.item ? entry : { ...entry, item };
  }
  const providerPromptText = limitAgentTimelineText(entry.providerPromptText);
  if (item === entry.item && providerPromptText === entry.providerPromptText) {
    return entry;
  }
  return { ...entry, item, providerPromptText };
}

/** Replay proves delivery even when the provider includes Paseo's original client ID. */
function withProviderMessageId(entry: TimelineEntry): TimelineEntry {
  const { item } = entry;
  const providerMessageId =
    entry.providerMessageId ??
    (item.type === "user_message" && item.clientMessageId ? item.messageId : undefined);
  return { ...entry, ...(providerMessageId ? { providerMessageId } : {}) };
}

interface ReconcileOptions extends TimelineAppendOptions {
  validate?: (head: TimelineHead) => void;
  rejectRewoundPrompts?: boolean;
  replies?: readonly HistoryReply[];
  canRecoverReply?: () => boolean;
}

type ReplyPlan = Extract<ProviderHistoryPlan, { kind: "check_reply" }>;

// Only unique provider message IDs can tie a replay outcome to a candidate.
// Check the in-memory replay, never scan the owned transcript.
function replyStatuses(entries: readonly TimelineEntry[], replies: readonly HistoryReply[] = []) {
  const statuses = new Map<string, HistoryReply["status"] | undefined>();
  for (const { messageId, status } of replies) {
    statuses.set(messageId, statuses.has(messageId) ? undefined : status);
  }
  const seen = new Set<string>();
  for (const { item } of entries) {
    if (item.type !== "assistant_message" || !item.messageId) continue;
    if (seen.has(item.messageId)) statuses.delete(item.messageId);
    seen.add(item.messageId);
  }
  return (item: AgentTimelineItem) =>
    item.type === "assistant_message" && item.messageId?.trim()
      ? statuses.get(item.messageId)
      : undefined;
}

function replyAction(
  plan: ReplyPlan,
  entries: readonly TimelineEntry[],
  replies?: readonly HistoryReply[],
): "recover" | "skip" | "retry" {
  const lookup = replyStatuses(entries, replies);
  const status = lookup(plan.reply.item);
  if (!plan.continuation && status === "completed_commentary") return "skip";
  const continuation = plan.continuation ?? [];
  let skipReply = false;
  for (let index = 1; index < continuation.length; index += 2) {
    const nextStatus = lookup(continuation[index].item);
    if (!nextStatus || nextStatus === "non_final") return "retry";
    if (nextStatus !== "completed") skipReply = true;
  }
  if (continuation.length > 2 && !status) return "retry";
  if (
    skipReply ||
    (continuation.length > 1 && (status === "non_final" || status === "completed_commentary"))
  )
    return "skip";
  // A prompt alone cannot establish that an earlier commentary was the final answer.
  if (status === "unsuccessful") return "skip";
  return status === "completed" ? "recover" : "retry";
}

function resolveReply(
  plan: ReplyPlan,
  entries: readonly TimelineEntry[],
  gap: number,
  last: AgentTimelineItem | null | undefined,
  options?: ReconcileOptions,
):
  | { kind: "append"; entries: TimelineEntry[] }
  | Extract<TimelineReconcileResult, { kind: "diverged" | "unchanged" }> {
  // A disconnect may leave one notification. Never repair across other output.
  if (gap > 1 || (gap === 1 && last?.type !== "notification")) {
    return plan.continuation
      ? { kind: "append", entries: plan.continuation }
      : { kind: "unchanged" };
  }
  const action = replyAction(plan, entries, options?.replies);
  if (action === "retry" || options?.canRecoverReply?.() === false) {
    return {
      kind: "diverged",
      reason: "The provider has a reply whose completion could not be verified",
      unverifiedReply: true,
    };
  }
  if (action === "skip") {
    return plan.continuation
      ? { kind: "append", entries: plan.continuation }
      : { kind: "unchanged" };
  }
  return { kind: "append", entries: [plan.reply, ...(plan.continuation ?? [])] };
}

function hasMissingPreviousReply(
  rows: readonly ProjectedTimelineRow[],
  previousSeq: number,
  plan: ReplyPlan,
  headSeq: number,
): boolean {
  const reply = plan.reply.item;
  const prompt = rows[plan.promptSeq - previousSeq - 1];
  const last = rows.at(-1);
  return (
    prompt?.item.type === "user_message" &&
    rows.every(
      (row, index) =>
        row.seqStart === previousSeq + index + 1 &&
        (row === last || row.seqStart === row.seqEnd) &&
        !row.rejected &&
        (row.provider === undefined || row.provider === "codex") &&
        (row === prompt || row === last || row.item.type === "notification"),
    ) &&
    last?.provider === "codex" &&
    last.seqStart <= plan.promptSeq + 2 &&
    last.seqEnd === headSeq &&
    // A streamed answer can span many events, but an interruption may lie beyond our row limit.
    last.sourceSeqRanges.length === 1 &&
    last.sourceSeqRanges[0].startSeq === last.seqStart &&
    last.sourceSeqRanges[0].endSeq === headSeq &&
    (!prompt.turnId || !last.turnId || prompt.turnId === last.turnId) &&
    last.item.type === "assistant_message" &&
    reply.type === "assistant_message" &&
    last.item.messageId === reply.messageId &&
    last.item.text === reply.text
  );
}

function providerHistoryEntry(entry: TimelineEntry): TimelineEntry {
  return boundEntry(withProviderMessageId(entry));
}

interface PublishFailure {
  error: unknown;
}

/** Returns what `publish` threw, or null. A committed write stays committed either way. */
function publishCommitted<T>(
  publish: ((committed: T) => void) | undefined,
  committed: T,
): PublishFailure | null {
  try {
    publish?.(committed);
    return null;
  } catch (error) {
    return { error };
  }
}

// A queued batch has several display anchors but one provider prompt.
function providerGroups(prompts: readonly TimelinePrompt[]) {
  const groups: { id: string | undefined; first: number; last: number }[] = [];
  for (const [index, prompt] of prompts.entries()) {
    const id = prompt.providerMessageId ?? prompt.messageId;
    const previous = groups.at(-1);
    if (previous && id !== undefined && previous.id === id) previous.last = index;
    else groups.push({ id, first: index, last: index });
  }
  return groups;
}

/**
 * The anchor where retirement starts: the target for `at_target`; for `after`, the first active
 * prompt after the retained one. Null when the cut does not resolve at or before the target.
 * Prompts without a provider id (never acknowledged) are retired with the turns around them.
 */
function resolveRetireFromSeq(
  intent: TimelineRewindIntent,
  prompts: readonly TimelinePrompt[],
): number | null {
  const cut = intent.cut;
  if (!cut) return null;
  let retireFromSeq: number | undefined;
  if (cut.kind === "at_target") {
    retireFromSeq = intent.targetSeq;
  } else if (cut.retainedMessageId === null) {
    retireFromSeq = prompts[0]?.seqStart;
  } else {
    const retainedId = cut.retainedMessageId;
    const retained = providerGroups(prompts).findLast((group) => group.id === retainedId);
    retireFromSeq = retained ? prompts[retained.last + 1]?.seqStart : undefined;
  }
  return retireFromSeq !== undefined && retireFromSeq <= intent.targetSeq ? retireFromSeq : null;
}

/**
 * The provider's prompts must be, in order, a prefix of the active prompts it has acknowledged.
 * All of them: the rewind did not happen. A prefix ending before the target: it happened, keeping
 * that prefix. Anything else, including an empty history that may mean "no replay", is unknown.
 */
function judgeRewindEvidence(
  intent: TimelineRewindIntent,
  prompts: readonly TimelinePrompt[],
  providerPromptIds: readonly string[],
): TimelineRewindVerdict {
  const known = prompts.filter((prompt) => !prompt.submitted || prompt.providerMessageId);
  const groups = providerGroups(known);
  const keys = groups.map((group) => group.id);
  if (providerPromptIds.length === 0) {
    return { kind: "unknown", reason: "The provider history has no prompts" };
  }
  const isPrefix = providerPromptIds.every((id, index) => keys[index] === id);
  if (!isPrefix) {
    return { kind: "unknown", reason: "The provider history differs from Paseo's" };
  }
  if (providerPromptIds.length === keys.length) return { kind: "unchanged" };
  const index = known.findIndex((prompt) => prompt.messageId === intent.messageId);
  const target = groups.findIndex((group) => group.first <= index && index <= group.last);
  if (target < 0 || providerPromptIds.length > target) {
    return { kind: "unknown", reason: "The provider history ends after the rewind target" };
  }
  return {
    kind: "applied",
    cut: { kind: "after", retainedMessageId: providerPromptIds[providerPromptIds.length - 1] },
  };
}

/** The active prompts belonging to the current provider segment. */
function activeSegmentPrompts(
  prompts: readonly TimelinePrompt[],
  activeSegmentStartSeq: number,
): TimelinePrompt[] {
  return activeSegmentStartSeq > 0
    ? prompts.filter((prompt) => prompt.seqStart > activeSegmentStartSeq)
    : [...prompts];
}

/** The listed children that retired tool calls spawned, and their descendants. */
function childrenSpawnedBy(
  retiredRows: readonly ProjectedTimelineRow[],
  children: readonly TimelineChild[],
): string[] {
  const retiredToolCalls: Array<{ callId: string; provider: string | undefined }> = [];
  for (const row of retiredRows) {
    if (row.item.type === "tool_call") {
      retiredToolCalls.push({ callId: row.item.callId, provider: row.provider });
    }
  }
  const listed = children.flatMap((child) =>
    !child.retired && child.descriptor ? [child.descriptor] : [],
  );
  const retired = new Set(
    listed
      .filter(
        (child) =>
          child.toolCallId !== null &&
          retiredToolCalls.some(
            (call) =>
              call.callId === child.toolCallId &&
              (call.provider === undefined || call.provider === child.provider),
          ),
      )
      .map((child) => child.id),
  );
  let grew = retired.size > 0;
  while (grew) {
    grew = false;
    for (const child of listed) {
      if (retired.has(child.id) || child.parentSubagentId === null) continue;
      if (!retired.has(child.parentSubagentId)) continue;
      retired.add(child.id);
      grew = true;
    }
  }
  return [...retired];
}

function sizeKey(scope: TimelineScope): string {
  return scope.subagentId === undefined ? scope.agentId : `${scope.agentId}\0${scope.subagentId}`;
}

function submittedPromptId(item: AgentTimelineItem): string | null {
  return item.type === "user_message" && item.clientMessageId ? item.clientMessageId : null;
}
