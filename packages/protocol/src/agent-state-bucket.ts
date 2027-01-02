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
  waitingOn?: number | null;
}

interface AgentActivityInput {
  status: AgentLifecycleStatus | null | undefined;
  backgroundWork?: AgentBackgroundWorkSummary | null;
  waitingOn?: number | null;
}

/** A turn is running. Background work alone does not make this true. */
export function isAgentTurnRunning(input: Pick<AgentActivityInput, "status">): boolean {
  return input.status === "running";
}

/** The background work that counts toward waiting: running items, or all of them when not split. */
export function countedBackgroundWork(backgroundWork?: AgentBackgroundWorkSummary | null): number {
  return backgroundWork?.runningCount ?? backgroundWork?.count ?? 0;
}

/**
 * What the agent is waiting on. The daemon sends the number; a daemon that predates it sends only
 * background work, so that is the fallback.
 */
export function getAgentWaitingOn(
  input: Pick<AgentActivityInput, "backgroundWork" | "waitingOn">,
): number {
  return input.waitingOn ?? countedBackgroundWork(input.backgroundWork);
}

function isWaitingOnAnything(input: Pick<AgentActivityInput, "backgroundWork" | "waitingOn">) {
  return getAgentWaitingOn(input) > 0;
}

/** Running a turn, or waiting on something it started after the turn ended. */
export function isAgentBusy(input: AgentActivityInput): boolean {
  return isAgentTurnRunning(input) || isWaitingOnAnything(input);
}

/**
 * @deprecated COMPAT(isAgentRunning): added in v0.21.0, remove after 2027-06-06.
 * Published in 0.20.x, so outside importers still resolve it. It means a running turn or counted
 * background work; use `isAgentTurnRunning` or `isAgentBusy` instead.
 */
export function isAgentRunning(
  input: Pick<AgentActivityInput, "status" | "backgroundWork">,
): boolean {
  return isAgentTurnRunning(input) || countedBackgroundWork(input.backgroundWork) > 0;
}

const WORKSPACE_STATE_BUCKET_PRIORITY = {
  needs_input: 0,
  failed: 1,
  running: 2,
  attention: 3,
  waiting: 4,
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
  // An unread finish outranks waiting: clients draw the waiting ring around the attention dot
  // when the agent still waits, so neither fact hides the other.
  if (input.requiresAttention) {
    return "attention";
  }
  if (isWaitingOnAnything(input)) {
    return "waiting";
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
