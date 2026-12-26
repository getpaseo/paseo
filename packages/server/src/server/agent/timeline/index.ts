import type { DaemonDatabase } from "../../database/index.js";
import { AgentTimeline } from "./internal/agent-timeline.js";
import { cancelRunningChildren, SqliteTimelineBackend } from "./internal/sqlite-backend.js";

export type { SubmissionKeys } from "./internal/backend.js";
export {
  AgentTimeline,
  TimelineClosedError,
  TimelineHistoryChangedError,
  TimelineProviderSwitchPendingError,
  TimelineRewindBoundaryError,
  TimelineRewindPendingError,
  TimelineRewindSegmentBoundaryError,
  TimelineRewindTargetError,
  type TimelineAppendResult,
  type TimelineChild,
  type TimelineCommit,
  type TimelineEntry,
  type TimelineHead,
  type TimelineImportResult,
  type TimelinePrompts,
  type TimelineIngestResult,
  type TimelineProviderSwitchCommit,
  type TimelineProviderSwitchIntent,
  type TimelineReconcileResult,
  type TimelineRetirement,
  type TimelineRetirementCommit,
  type TimelineRewindCompletion,
  type TimelineRewindIntent,
  type TimelineRewindVerdict,
  type TimelineScope,
  type TimelineSearchResult,
  type TimelineSeed,
} from "./internal/agent-timeline.js";
export { timelineSchema } from "./internal/sqlite-backend.js";

/**
 * The daemon's timeline, stored in the daemon database. Open the database with `timelineSchema`.
 * It opens with no child running: a child runs inside its agent's runtime, and none has started.
 */
export function createStoredAgentTimeline(database: DaemonDatabase): AgentTimeline {
  cancelRunningChildren(database);
  return new AgentTimeline(new SqliteTimelineBackend(database));
}
