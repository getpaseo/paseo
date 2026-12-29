import type { ProjectedTimelineRow, TimelineRetirement } from "./timeline-projection.js";
import type { AgentMetric, AgentProvider, AgentTimelineItem } from "./agent-sdk-types.js";

export interface AgentTimelineRow {
  seq: number;
  timestamp: string;
  item: AgentTimelineItem;
  /** The provider that wrote the row; an agent's history can span providers. */
  readonly provider?: AgentProvider;
  readonly turnId?: string;
  readonly providerMessageId?: string;
  /**
   * Daemon-internal provider-facing prompt text (e.g. including rendered attachments/handoff).
   * Used for reload reconciliation; never emitted over the wire.
   */
  readonly providerPromptText?: string;
  /** True when a submitted prompt was rejected before the provider accepted any turn; never emitted over the wire. */
  readonly rejected?: boolean;
  /** Metrics of the turn this row carries the footer for. */
  readonly turnMetrics?: AgentMetric[];
}

export interface AgentTimelineCursor {
  epoch: string;
  seq: number;
  /**
   * For a reader that cannot apply retirements: the retirement count its view reflects. The
   * cursor is stale once another retirement has happened.
   */
  retirementCount?: number;
}

export type AgentTimelineFetchDirection = "tail" | "before" | "after";

export interface AgentTimelineFetchOptions {
  wholeTurns?: boolean;
  /** Serve the latest tail if a single forward page cannot catch up. */
  tailOnOverflow?: boolean;
  /**
   * When true on a whole-turn `before` request, allow right-extension past `cursor.seq - 1` to
   * complete the turn anchored at the cursor (used by prompt jumps). Without this flag, `before`
   * stops cleanly at `cursor.seq - 1`.
   */
  mergeWindow?: boolean;
  direction?: AgentTimelineFetchDirection;
  cursor?: AgentTimelineCursor;
  /**
   * Maximum number of projected items to return, capped at the timeline module's page budget.
   * - undefined or 0: one default bounded page up to `TIMELINE_PAGE_BUDGET`
   */
  limit?: number;
  /**
   * COMPAT(boundedTimelinePages): added in v0.23.0, remove after 2027-06-27 once client floor >= v0.23.0.
   * Serves pages without the budget for clients that predate it: `limit: 0` returns every row in the
   * window, and a page keeps whole turns and every earlier row updated inside it.
   */
  legacyPages?: boolean;
}

export interface AgentTimelineWindow {
  minSeq: number;
  maxSeq: number;
  nextSeq: number;
}

export interface AgentTimelineFetchResult {
  epoch: string;
  direction: AgentTimelineFetchDirection;
  reset: boolean;
  staleCursor: boolean;
  gap: boolean;
  window: AgentTimelineWindow;
  hasOlder: boolean;
  hasNewer: boolean;
  startSeq: number | null;
  endSeq: number | null;
  rows: ProjectedTimelineRow[];
  /** Retirements whose seq lies in the page's span. A client applies them before the rows. */
  retirements: TimelineRetirement[];
  /** Retirements of this history so far. */
  retirementCount: number;
  /** Seq of the latest active provider_switch marker, or 0 if never switched. */
  activeSegmentStartSeq: number;
  /** Total active projected entries in this history, read in O(1) from stored metadata. */
  totalCount: number;
}
