import { resolve } from "node:path";
import {
  getWorkspaceStateBucketPriority,
  type WorkspaceStateBucket,
} from "@getpaseo/protocol/agent-state-bucket";
import { parseGitRemoteLocation } from "@getpaseo/protocol/git-remote";
import type { WorkspaceDescriptorPayload } from "../../messages.js";
import {
  compareWorkspaceObservationPriority,
  latestWorkspaceActivityMs,
  type WorkspaceObservationPriorityInput,
} from "../../workspace-directory.js";
import type { WorkspaceGitRuntimeSnapshot } from "../../workspace-git-service.js";

export const ACTIVE_WORKSPACE_POLICY_DEFAULTS = {
  /** Explicit checkout/mutation demand keeps a workspace live-watched this long without focus. */
  demandLeaseMs: 5 * 60_000,
  /** Maximum concurrent low-priority one-shot Git + Forge refreshes per session. */
  oneShotRefreshConcurrency: 2,
} as const;

export interface ActiveWorkspaceCandidate extends WorkspaceObservationPriorityInput {
  id: string;
  workspaceDirectory: string;
  workspaceKind: WorkspaceDescriptorPayload["workspaceKind"];
  /**
   * True when any active agent or working terminal in this workspace is currently running,
   * even if a higher-priority display bucket (`needs_input`, `failed`) masks `status`.
   */
  hasRunningActivity?: boolean;
  /** True when the workspace's latest known runtime snapshot reports pending CI checks. */
  hasPendingChecks?: boolean;
  /** True when the workspace already has an authoritative hydrated snapshot (or attempted one). */
  hasHydratedSnapshot?: boolean;
}

export interface WorkspaceObservationPlanInput {
  candidates: Iterable<ActiveWorkspaceCandidate>;
  /** Directly viewed, subscribed, or recently demanded workspace IDs. */
  demandedWorkspaceIds: ReadonlySet<string>;
  /** Directly subscribed or recently demanded workspace directories (resolved paths). */
  demandedCwds?: ReadonlySet<string>;
}

export interface WorkspaceObservationPlan {
  /**
   * Mode 1 (uncapped): workspaces that hold live Git + paseo.json watches.
   * Covers directly demanded workspaces, foreground running workspaces, and foreground
   * workspaces with pending CI checks.
   */
  liveWatch: ActiveWorkspaceCandidate[];
  /**
   * Mode 2 (prioritized, zero persistent file watchers): unwatched foreground Git workspaces
   * that still need one-shot Git + Forge hydration, deduplicated by resolved directory.
   */
  oneShotRefresh: ActiveWorkspaceCandidate[];
}

const ATTENTION_REFRESH_BUCKETS: ReadonlySet<WorkspaceStateBucket> = new Set([
  "needs_input",
  "failed",
  "waiting",
  "attention",
]);

export function hasPendingChecksInPullRequest(
  pullRequest:
    | {
        checksStatus?: string;
        checks?: ReadonlyArray<{ status?: string }>;
      }
    | null
    | undefined,
): boolean {
  if (!pullRequest) {
    return false;
  }
  if (pullRequest.checksStatus === "pending") {
    return true;
  }
  return pullRequest.checks?.some((check) => check.status === "pending") === true;
}

export function hasPendingPullRequestChecks(
  snapshot: WorkspaceGitRuntimeSnapshot | null | undefined,
): boolean {
  return hasPendingChecksInPullRequest(snapshot?.forge.pullRequest);
}

/**
 * Returns true when `snapshot` already satisfies one-shot Git + Forge sidebar hydration.
 * Non-Git directories, repositories without a remote, and local filesystem remotes have no
 * forge to query. Repositories with a hosted remote require Forge hydration (not just a
 * Git-only placeholder with `authState: "no_remote"` and no resolved `forge`).
 */
export function isSnapshotHydrated(
  snapshot: WorkspaceGitRuntimeSnapshot | null | undefined,
): boolean {
  if (!snapshot) {
    return false;
  }
  if (!snapshot.git.isGit || !snapshot.git.remoteUrl) {
    return true;
  }
  if (!parseGitRemoteLocation(snapshot.git.remoteUrl)?.host) {
    return true;
  }
  return snapshot.forge.forge !== undefined || snapshot.forge.authState !== "no_remote";
}

function isCandidateDemanded(
  candidate: ActiveWorkspaceCandidate,
  demandedWorkspaceIds: ReadonlySet<string>,
  demandedCwds: ReadonlySet<string> | undefined,
): boolean {
  if (demandedWorkspaceIds.has(candidate.id)) {
    return true;
  }
  if (!demandedCwds || demandedCwds.size === 0) {
    return false;
  }
  return demandedCwds.has(resolve(candidate.workspaceDirectory));
}

function isCandidateActivelyRunning(candidate: ActiveWorkspaceCandidate): boolean {
  return candidate.status === "running" || candidate.hasRunningActivity === true;
}

function isAttentionRefreshCandidate(candidate: ActiveWorkspaceCandidate): boolean {
  return candidate.status !== undefined && ATTENTION_REFRESH_BUCKETS.has(candidate.status);
}

function compareRecencyDescending(
  left: ActiveWorkspaceCandidate,
  right: ActiveWorkspaceCandidate,
): number {
  const leftActivity = latestWorkspaceActivityMs(left);
  const rightActivity = latestWorkspaceActivityMs(right);
  if (leftActivity !== rightActivity) {
    return rightActivity - leftActivity;
  }
  return left.id.localeCompare(right.id);
}

function compareLiveWatchOrder(
  left: ActiveWorkspaceCandidate,
  right: ActiveWorkspaceCandidate,
): number {
  const priorityOrder = compareWorkspaceObservationPriority(left, right);
  if (priorityOrder !== 0) {
    return priorityOrder;
  }
  return left.id.localeCompare(right.id);
}

/**
 * Orders Mode 2 one-shot refresh candidates so the highest-value sidebar rows hydrate first:
 * 1. Attention / paused workspaces (`needs_input`, `failed`, `waiting`, `attention`)
 * 2. Pinned workspaces (`pinnedAt != null`)
 * 3. Recently active and remaining foreground workspaces (descending by `latestWorkspaceActivityMs`)
 */
export function compareOneShotRefreshPriority(
  left: ActiveWorkspaceCandidate,
  right: ActiveWorkspaceCandidate,
): number {
  const leftAttention = isAttentionRefreshCandidate(left);
  const rightAttention = isAttentionRefreshCandidate(right);
  if (leftAttention !== rightAttention) {
    return leftAttention ? -1 : 1;
  }

  if (leftAttention && rightAttention) {
    const leftBucket = getWorkspaceStateBucketPriority(left.status!);
    const rightBucket = getWorkspaceStateBucketPriority(right.status!);
    if (leftBucket !== rightBucket) {
      return leftBucket - rightBucket;
    }
    const pinnedOrder = Number(!left.pinnedAt) - Number(!right.pinnedAt);
    if (pinnedOrder !== 0) {
      return pinnedOrder;
    }
    return compareRecencyDescending(left, right);
  }

  const pinnedOrder = Number(!left.pinnedAt) - Number(!right.pinnedAt);
  if (pinnedOrder !== 0) {
    return pinnedOrder;
  }

  return compareRecencyDescending(left, right);
}

/**
 * Splits workspace candidates into:
 * - Mode 1 (`liveWatch`, uncapped): directly demanded workspaces, foreground running workspaces,
 *   and foreground workspaces with pending CI checks.
 * - Mode 2 (`oneShotRefresh`, prioritized): all other unhydrated foreground Git workspaces that
 *   need a one-shot Git + Forge read without installing persistent file watchers.
 */
export function planWorkspaceObservation(
  input: WorkspaceObservationPlanInput,
): WorkspaceObservationPlan {
  const { demandedWorkspaceIds, demandedCwds } = input;

  const demanded: ActiveWorkspaceCandidate[] = [];
  const running: ActiveWorkspaceCandidate[] = [];
  const pendingChecks: ActiveWorkspaceCandidate[] = [];
  const refreshCandidates: ActiveWorkspaceCandidate[] = [];
  const liveGitCwds = new Set<string>();
  const seenIds = new Set<string>();

  for (const candidate of input.candidates) {
    if (seenIds.has(candidate.id)) {
      continue;
    }
    seenIds.add(candidate.id);

    const resolvedCwd = resolve(candidate.workspaceDirectory);
    if (isCandidateDemanded(candidate, demandedWorkspaceIds, demandedCwds)) {
      demanded.push(candidate);
      if (candidate.workspaceKind !== "directory") {
        liveGitCwds.add(resolvedCwd);
      }
      continue;
    }

    if (candidate.background) {
      continue;
    }

    if (isCandidateActivelyRunning(candidate)) {
      running.push(candidate);
      if (candidate.workspaceKind !== "directory") {
        liveGitCwds.add(resolvedCwd);
      }
      continue;
    }

    if (candidate.hasPendingChecks) {
      pendingChecks.push(candidate);
      if (candidate.workspaceKind !== "directory") {
        liveGitCwds.add(resolvedCwd);
      }
      continue;
    }

    if (candidate.workspaceKind !== "directory" && !candidate.hasHydratedSnapshot) {
      refreshCandidates.push(candidate);
    }
  }

  demanded.sort(compareLiveWatchOrder);
  running.sort(compareLiveWatchOrder);
  pendingChecks.sort(compareLiveWatchOrder);
  refreshCandidates.sort(compareOneShotRefreshPriority);

  const oneShotRefresh: ActiveWorkspaceCandidate[] = [];
  const queuedCwds = new Set<string>();
  for (const candidate of refreshCandidates) {
    const resolvedCwd = resolve(candidate.workspaceDirectory);
    if (liveGitCwds.has(resolvedCwd) || queuedCwds.has(resolvedCwd)) {
      continue;
    }
    queuedCwds.add(resolvedCwd);
    oneShotRefresh.push(candidate);
  }

  return {
    liveWatch: [...demanded, ...running, ...pendingChecks],
    oneShotRefresh,
  };
}
