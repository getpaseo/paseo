import type {
  AgentMetric,
  AgentPersistenceHandle,
  AgentProvider,
  AgentTimelineItem,
  ConversationRewindCut,
  ProviderSwitchContextSummary,
} from "../../agent-sdk-types.js";
import type { DaemonDatabase } from "../../../database/index.js";
import type { SerializableAgentConfig } from "../../agent-storage.js";
import type {
  AgentTimelineFetchOptions,
  AgentTimelineFetchResult,
  AgentTimelineRow,
} from "../../agent-timeline-store-types.js";
import type {
  CommittedTimelineEntry,
  ProjectedTimelineRow,
  TimelineRetirement,
} from "../../timeline-projection.js";
export type { CommittedTimelineEntry };
import type { ProviderSubagentDescriptor } from "../../provider-subagents/store.js";

/** Root history uses `agentId` alone; provider-child history adds the child's id. */
export interface TimelineScope {
  agentId: string;
  subagentId?: string;
}

/** Batch descriptor updates returned from an `updateChildren` callback. */
export interface ChildUpdatePlan<T> {
  updates: ReadonlyArray<{ subagentId: string; descriptor: ProviderSubagentDescriptor }>;
  result: T;
}

export interface TimelineEntry {
  item: AgentTimelineItem;
  /** The provider that wrote the entry. */
  provider?: AgentProvider;
  timestamp?: string;
  turnId?: string;
  providerMessageId?: string;
  providerPromptText?: string;
  rejected?: boolean;
  turnMetrics?: AgentMetric[];
}

export interface TimelineSeed {
  entries?: readonly TimelineEntry[];
  /** Already-sequenced rows, e.g. an imported session. Takes precedence over `entries`. */
  rows?: readonly AgentTimelineRow[];
  nextSeq?: number;
  epoch?: string;
  timestamp?: string;
}

export interface TimelineHead {
  epoch: string;
  /** The last sequence number committed, a retirement's included; 0 before any commit. */
  seq: number;
  /** Projected (displayed) row count. */
  size: number;
  /** Rewinds applied since the history was created. */
  retirementCount: number;
  /** Seq of the latest active provider_switch marker, or 0 if never switched. */
  activeSegmentStartSeq: number;
  /** The rewind in progress, or one whose provider outcome is not settled yet. */
  rewind: TimelineRewindIntent | null;
  /** The provider switch in progress, or one whose record update is not settled yet. */
  providerSwitch: TimelineProviderSwitchIntent | null;
}

/**
 * A provider switch between its preparation start and final settlement.
 * - `preparing`: target session is being swapped in; no marker is committed yet.
 * - `marker_committed`: the `provider_switch` marker is committed in SQLite and `StoredAgentRecord`
 *   must reflect the target provider/config/persistence before the intent closes.
 */
export interface TimelineProviderSwitchIntent {
  id: string;
  /** Written by daemons before v0.23.0, which switched and sent a prompt together. Never read. */
  messageId?: string;
  fromProvider: AgentProvider;
  fromPersistence: AgentPersistenceHandle | null;
  fromModel?: string | null;
  toProvider: AgentProvider;
  toConfig: SerializableAgentConfig;
  targetPersistence?: AgentPersistenceHandle | null;
  context: ProviderSwitchContextSummary;
  phase: "preparing" | "marker_committed";
  markerSeq?: number;
}

/**
 * A conversation rewind between its start and its retirement commit. It refuses new prompts and
 * other rewinds. Without `cut` the provider outcome is unknown; with it the provider applied the
 * rewind and only the local commit is outstanding.
 */
export interface TimelineRewindIntent {
  id: string;
  /** The rewound prompt's `messageId`. */
  messageId: string;
  /** The rewound prompt's anchor. */
  targetSeq: number;
  cut?: ConversationRewindCut;
}

/** What the timeline knows about an active user prompt row; see `toTimelinePrompt`. */
export interface TimelinePrompt {
  seqStart: number;
  messageId: string | undefined;
  /** The provider's id for the prompt, when it differs from `messageId`. */
  providerMessageId: string | undefined;
  /** Submitted by Paseo; the provider knows it only once `providerMessageId` is attached. */
  submitted: boolean;
}

export type PromptTimelineRow = ProjectedTimelineRow & {
  item: Extract<AgentTimelineItem, { type: "user_message" }>;
};

/** The first `limit` prompts, or the first ones after `afterSeq`. */
export interface PromptRowsPage {
  afterSeq?: number;
  limit: number;
}

export function isPromptRow(row: ProjectedTimelineRow): row is PromptTimelineRow {
  return row.item.type === "user_message";
}

export function toTimelinePrompt(row: PromptTimelineRow): TimelinePrompt {
  return {
    seqStart: row.seqStart,
    messageId: row.item.messageId,
    providerMessageId: row.providerMessageId,
    submitted: row.item.clientMessageId !== undefined,
  };
}

/** A provider child of an agent: its listing, stored with the child's scope. */
export interface TimelineChild {
  subagentId: string;
  /** Null until the provider describes the child; such a child is not listed. */
  descriptor: ProviderSubagentDescriptor | null;
  /** Spawned by a rewound turn. Its rows stay stored; it is no longer listed. */
  retired: boolean;
}

/** Picks the children a retirement takes with it, from the rows it retires. */
export type RetiredChildSelector = (
  retiredRows: readonly ProjectedTimelineRow[],
  children: readonly TimelineChild[],
) => readonly string[];

/** The ids delivered messages are recorded under. */
export interface DeliveryKeys {
  /** Matched against a user message's `clientMessageId` and `messageId`. */
  messageIds: readonly string[];
  /** Matched against a tool call's `callId`. */
  callIds: readonly string[];
}

/** What a history shows of messages sent to its agent. */
export interface DeliveryEvidence {
  /** The active rows recorded under any of the keys, in display order. */
  matches: AgentTimelineItem[];
  /** The newest active user message, matched or not. */
  lastPrompt: Extract<AgentTimelineItem, { type: "user_message" }> | null;
}

export interface TimelineAppendedRow {
  row: AgentTimelineRow;
  /** Canonical stored row anchor (`timeline_rows.seq_start`) that absorbed `row`. */
  seqStart: number;
}

export interface TimelineBackendAppendResult {
  committed: TimelineAppendedRow[];
  head: TimelineHead;
}

export interface TimelineBackendRetireResult {
  retirement: TimelineRetirement;
  /** The rows that left the active conversation. They stay stored. */
  retiredRows: ProjectedTimelineRow[];
  /** The children the retirement marked retired. */
  retiredChildIds: string[];
  head: TimelineHead;
}

export interface TimelineBackendCommitProviderSwitchResult {
  row: AgentTimelineRow;
  head: TimelineHead;
}

export type MaybePromise<T> = T | Promise<T>;

/** Runs synchronously in the history transaction, or before discarding in-memory history. */
export type DeleteAgentRecord = (database: DaemonDatabase | null) => undefined;

/**
 * Storage for the timeline owner. Each mutating call is one atomic commit: it either applies
 * fully and returns, or throws having changed nothing. The owner serializes calls per agent, so
 * a backend never sees concurrent calls for one agent. Callers outside the timeline module never
 * see a backend.
 */
export interface AgentTimelineBackend {
  create(scope: TimelineScope, seed: TimelineSeed): MaybePromise<TimelineHead>;
  /** Deleting a root scope deletes every child scope of the agent too, retired ones included. */
  delete(scope: TimelineScope, deleteRecord?: DeleteAgentRecord): MaybePromise<void>;
  head(scope: TimelineScope): MaybePromise<TimelineHead | null>;
  /** Allocates the next sequence numbers and folds the entries into the projection. */
  append(
    scope: TimelineScope,
    entries: readonly TimelineEntry[],
  ): MaybePromise<TimelineBackendAppendResult>;
  /** Whether a new entry would land on retired history (see `TimelineProjection.isRetired`). */
  isRetired(scope: TimelineScope, entry: TimelineEntry): MaybePromise<boolean>;
  /** Active user prompt rows in display order, read without the rest of the history. */
  promptRows(scope: TimelineScope, page?: PromptRowsPage): MaybePromise<PromptTimelineRow[]>;
  setRewind(scope: TimelineScope, rewind: TimelineRewindIntent | null): MaybePromise<TimelineHead>;
  setProviderSwitch(
    scope: TimelineScope,
    providerSwitch: TimelineProviderSwitchIntent | null,
  ): MaybePromise<TimelineHead>;
  /**
   * Atomically appends the `provider_switch` marker, advances `activeSegmentStartSeq`, clears
   * live tool-call identities and retired keys for the scope, and updates the switch intent.
   */
  commitProviderSwitch(
    scope: TimelineScope,
    input: {
      markerEntry: TimelineEntry;
      nextIntent: TimelineProviderSwitchIntent | null;
    },
  ): MaybePromise<TimelineBackendCommitProviderSwitchResult>;
  /**
   * Allocates the next sequence number for a retirement of the active rows anchored at or after
   * `retireFromSeq`, marks the children `selectChildren` picks retired, and clears the rewind
   * intent, in one commit. `selectChildren` is pure.
   */
  retire(
    scope: TimelineScope,
    input: { retireFromSeq: number; selectChildren: RetiredChildSelector },
  ): MaybePromise<TimelineBackendRetireResult>;
  /** The agent's children, retired ones included, in no particular order. */
  children(agentId: string): MaybePromise<TimelineChild[]>;
  /** The child of a child scope; null when the scope does not exist. */
  child(scope: TimelineScope): MaybePromise<TimelineChild | null>;
  /** Stores a child's descriptor, creating its scope when absent. */
  setChild(scope: TimelineScope, descriptor: ProviderSubagentDescriptor): MaybePromise<void>;
  /** Atomically reads and updates matching non-retired children in one commit. */
  updateChildren<T>(
    agentId: string,
    update: (children: readonly TimelineChild[]) => ChildUpdatePlan<T>,
  ): MaybePromise<T>;
  attachProviderMessageId(
    scope: TimelineScope,
    clientMessageId: string,
    providerMessageId: string,
    options?: { providerPromptText?: string },
  ): MaybePromise<AgentTimelineRow | null>;
  /** Records a completed turn's metrics on its footer row. Null when the turn has none. */
  stampTurnMetrics(
    scope: TimelineScope,
    metrics: AgentMetric[],
    options?: { turnId?: string },
  ): MaybePromise<ProjectedTimelineRow | null>;
  findSubmittedPrompt(
    scope: TimelineScope,
    clientMessageId: string,
  ): MaybePromise<AgentTimelineRow | null>;
  /** Reads across provider switches, without the rest of the history. */
  findDeliveryEvidence(scope: TimelineScope, keys: DeliveryKeys): MaybePromise<DeliveryEvidence>;
  fetch(
    scope: TimelineScope,
    options: AgentTimelineFetchOptions,
  ): MaybePromise<AgentTimelineFetchResult>;
  /**
   * Active projected rows anchored strictly before `beforeSeq` (or from the newest row when
   * omitted), newest first, up to `limit` rows.
   */
  rowsBefore(
    scope: TimelineScope,
    options: { beforeSeq?: number; limit: number },
  ): MaybePromise<ProjectedTimelineRow[]>;
  /**
   * Active projected rows anchored strictly after `afterSeq` (or from the oldest row when omitted),
   * oldest first, up to `limit` rows.
   */
  rowsAfter(
    scope: TimelineScope,
    options: { afterSeq?: number; limit: number },
  ): MaybePromise<ProjectedTimelineRow[]>;
  lastItem(scope: TimelineScope): MaybePromise<AgentTimelineItem | null>;
  /**
   * Walks active committed events in descending commit-sequence order, invoking `visit` until it
   * returns `false` or active history is exhausted.
   */
  walkActiveCommitsBack(
    scope: TimelineScope,
    visit: (entry: CommittedTimelineEntry) => boolean,
  ): MaybePromise<void>;
  /** The trailing run of assistant messages joined, skipping later non-assistant rows. */
  lastAssistantMessage(scope: TimelineScope, turnId?: string): MaybePromise<string | null>;
}

/** The scope has no history: it was never created, or it was deleted. */
export class UnknownTimelineError extends Error {
  constructor(readonly scope: TimelineScope) {
    super(
      scope.subagentId === undefined
        ? `Unknown agent '${scope.agentId}'`
        : `Unknown timeline '${scope.agentId}/${scope.subagentId}'`,
    );
    this.name = "UnknownTimelineError";
  }
}
