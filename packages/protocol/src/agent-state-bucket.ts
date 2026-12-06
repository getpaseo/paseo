import type { AgentLifecycleStatus } from "./agent-lifecycle.js";
import type { AgentBackgroundWorkSummary, WorkspaceStateBucket } from "./messages.js";

export type { WorkspaceStateBucket };
export type AgentAttentionReason = "finished" | "error" | "permission" | null | undefined;

export interface AgentStateBucketInput {
  status: AgentLifecycleStatus;
  pendingPermissionCount?: number;
  requiresAttention?: boolean;
  attentionReason?: AgentAttentionReason;
  backgroundWork?: AgentBackgroundWorkSummary | null;
}

interface AgentActivityInput {
  status: AgentLifecycleStatus | null | undefined;
  backgroundWork?: AgentBackgroundWorkSummary | null;
}

/** A turn is running. Background work alone does not make this true. */
export function isAgentTurnRunning(input: Pick<AgentActivityInput, "status">): boolean {
  return input.status === "running";
}

function hasCountedBackgroundWork(input: Pick<AgentActivityInput, "backgroundWork">): boolean {
  const { backgroundWork } = input;
  return (backgroundWork?.runningCount ?? backgroundWork?.count ?? 0) > 0;
}

/** Running a turn, or waiting on counted background work after the turn ended. */
export function isAgentBusy(input: AgentActivityInput): boolean {
  return isAgentTurnRunning(input) || hasCountedBackgroundWork(input);
}

const WORKSPACE_STATE_BUCKET_PRIORITY = {
  needs_input: 0,
  failed: 1,
  running: 2,
  waiting: 3,
  attention: 4,
  done: 5,
} as const satisfies Record<WorkspaceStateBucket, number>;

// An error is a notification like a finish: once the user has seen it, the agent stops showing as
// failed even though its lifecycle stays "error" until the next turn starts.
function hasUnreadError(input: AgentStateBucketInput): boolean {
  return input.requiresAttention === true && input.attentionReason === "error";
}

export function deriveAgentStateBucket(input: AgentStateBucketInput): WorkspaceStateBucket {
  if ((input.pendingPermissionCount ?? 0) > 0 || input.attentionReason === "permission") {
    return "needs_input";
  }
  if (hasUnreadError(input)) {
    return "failed";
  }
  if (isAgentTurnRunning(input)) {
    return "running";
  }
  if (hasCountedBackgroundWork(input)) {
    return "waiting";
  }
  if (input.requiresAttention) {
    return "attention";
  }
  return "done";
}

export function getWorkspaceStateBucketPriority(bucket: WorkspaceStateBucket): number {
  return WORKSPACE_STATE_BUCKET_PRIORITY[bucket];
}

export function getAgentStatusPriority(input: AgentStateBucketInput): number {
  if ((input.pendingPermissionCount ?? 0) > 0 || input.attentionReason === "permission") {
    return 0;
  }
  if (hasUnreadError(input)) {
    return 1;
  }
  // Lists keep every busy agent together; running versus waiting is a display distinction.
  if (isAgentBusy(input)) {
    return 2;
  }
  if (input.status === "initializing") {
    return 3;
  }
  return 4;
}
