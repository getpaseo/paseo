import { resolve } from "node:path";
import {
  getWorkspaceStateBucketPriority,
  type WorkspaceStateBucket,
} from "@getpaseo/protocol/agent-state-bucket";
import type { WorkspaceDescriptorPayload } from "../../messages.js";
import {
  compareWorkspaceObservationPriority,
  latestWorkspaceActivityMs,
  type WorkspaceObservationPriorityInput,
} from "../../workspace-directory.js";
import {
  snapshotHasLoadedForge,
  type WorkspaceGitRuntimeSnapshot,
} from "../../workspace-git-service.js";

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
  /** True when the workspace's latest known runtime snapshot has an open pull request. */
  hasOpenPullRequest?: boolean;
  /**
   * True when the workspace already has an authoritative hydrated snapshot, or is currently
   * suppressed from ambient hydration in this session (e.g. awaiting transient retry backoff or
   * after a fatal non-retryable refresh failure).
   */
  hasHydratedSnapshot?: boolean;
  /**
   * True when the workspace recently exited Mode 1 live watch and needs one forced
   * forge-inclusive background read to pick up PRs opened or commits pushed right before exit.
   */
  needsForcedRefresh?: boolean;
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
   * Mode 1 (Full Live Watch, uncapped): workspaces that hold working-tree + `.git` + `paseo.json`
   * + Forge PR watches. Covers directly demanded workspaces and foreground running workspaces.
   */
  liveWatch: ActiveWorkspaceCandidate[];
  /**
   * Mode 2 (Forge-Only PR Poll, zero file watchers): non-demanded, non-running foreground Git
   * workspaces with an open PR (pending or settled checks), deduplicated by resolved directory.
   */
  forgePoll: ActiveWorkspaceCandidate[];
  /**
   * Mode 3 (Prioritized One-Shot Refresh, zero persistent watchers): unwatched foreground Git
   * workspaces that need one-shot Git + Forge hydration (or a forced post-live-watch flush),
   * deduplicated by resolved directory.
   */
  oneShotRefresh: ActiveWorkspaceCandidate[];
}

const ATTENTION_REFRESH_BUCKETS: ReadonlySet<WorkspaceStateBucket> = new Set([
  "needs_input",
  "failed",
  "waiting",
  "attention",
]);

export type PullRequestOpenObservation = Pick<
  NonNullable<WorkspaceGitRuntimeSnapshot["forge"]["pullRequest"]>,
  "state" | "isMerged"
>;

/**
 * Returns true when a pull request is currently open (neither merged nor closed).
 * Open PRs retain lightweight Forge-only PR polling (zero filesystem watchers) so check
 * completions and merges reach the sidebar and auto-archive-on-merge.
 */
export function isOpenPullRequest(
  pullRequest: PullRequestOpenObservation | null | undefined,
): boolean {
  return Boolean(
    pullRequest && !pullRequest.isMerged && pullRequest.state.toLowerCase() === "open",
  );
}

export function hasOpenPullRequest(
  snapshot: WorkspaceGitRuntimeSnapshot | null | undefined,
): boolean {
  return isOpenPullRequest(snapshot?.forge.pullRequest);
}

/**
 * Returns true when `snapshot` already satisfies one-shot Git + Forge sidebar hydration.
 * Delegates to `snapshotHasLoadedForge` so Git-only snapshots on hosted remotes and transient
 * Forge lookup errors (`forge.error !== null` / `authState === "error"`) never count as hydrated.
 */
export function isSnapshotHydrated(
  snapshot: WorkspaceGitRuntimeSnapshot | null | undefined,
): boolean {
  if (!snapshot) {
    return false;
  }
  return snapshotHasLoadedForge(snapshot);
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

function isAttentionRefreshCandidate(
  candidate: ActiveWorkspaceCandidate,
): candidate is ActiveWorkspaceCandidate & { status: WorkspaceStateBucket } {
  return candidate.status !== undefined && ATTENTION_REFRESH_BUCKETS.has(candidate.status);
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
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
  return compareCodeUnits(left.id, right.id);
}

function compareLiveWatchOrder(
  left: ActiveWorkspaceCandidate,
  right: ActiveWorkspaceCandidate,
): number {
  const priorityOrder = compareWorkspaceObservationPriority(left, right);
  if (priorityOrder !== 0) {
    return priorityOrder;
  }
  return compareCodeUnits(left.id, right.id);
}

/**
 * Orders Mode 3 one-shot refresh candidates so the highest-value sidebar rows hydrate first:
 * 1. Workspaces needing a forced post-live-watch flush (just exited running/demanded)
 * 2. Attention / paused workspaces (`needs_input`, `failed`, `waiting`, `attention`)
 * 3. Pinned workspaces (`pinnedAt != null`)
 * 4. Recently active and remaining foreground workspaces (descending by `latestWorkspaceActivityMs`)
 */
export function compareOneShotRefreshPriority(
  left: ActiveWorkspaceCandidate,
  right: ActiveWorkspaceCandidate,
): number {
  const forcedOrder = Number(!left.needsForcedRefresh) - Number(!right.needsForcedRefresh);
  if (forcedOrder !== 0) {
    return forcedOrder;
  }

  const leftAttention = isAttentionRefreshCandidate(left);
  const rightAttention = isAttentionRefreshCandidate(right);
  if (leftAttention !== rightAttention) {
    return leftAttention ? -1 : 1;
  }

  if (leftAttention && rightAttention) {
    const leftBucket = getWorkspaceStateBucketPriority(left.status);
    const rightBucket = getWorkspaceStateBucketPriority(right.status);
    if (leftBucket !== rightBucket) {
      return leftBucket - rightBucket;
    }
  }

  const pinnedOrder = Number(!left.pinnedAt) - Number(!right.pinnedAt);
  if (pinnedOrder !== 0) {
    return pinnedOrder;
  }

  return compareRecencyDescending(left, right);
}

/**
 * Splits workspace candidates into three modes:
 * - Mode 1 (`liveWatch`, uncapped): directly demanded workspaces and foreground running workspaces.
 * - Mode 2 (`forgePoll`, zero file watchers): non-demanded, non-running foreground Git workspaces
 *   with an open pull request (pending or settled checks), deduplicated by resolved directory.
 * - Mode 3 (`oneShotRefresh`, prioritized, zero persistent watchers): unwatched foreground Git
 *   workspaces that need initial hydration or a forced post-live-watch flush.
 */
export function planWorkspaceObservation(
  input: WorkspaceObservationPlanInput,
): WorkspaceObservationPlan {
  const { demandedWorkspaceIds, demandedCwds } = input;

  const demanded: ActiveWorkspaceCandidate[] = [];
  const running: ActiveWorkspaceCandidate[] = [];
  const openPrCandidates: ActiveWorkspaceCandidate[] = [];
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

    if (candidate.workspaceKind === "directory") {
      continue;
    }

    if (candidate.hasOpenPullRequest) {
      openPrCandidates.push(candidate);
    }

    if (!candidate.hasHydratedSnapshot || candidate.needsForcedRefresh) {
      refreshCandidates.push(candidate);
    }
  }

  demanded.sort(compareLiveWatchOrder);
  running.sort(compareLiveWatchOrder);
  openPrCandidates.sort(compareLiveWatchOrder);
  refreshCandidates.sort(compareOneShotRefreshPriority);

  const forgePoll: ActiveWorkspaceCandidate[] = [];
  const polledCwds = new Set<string>();
  for (const candidate of openPrCandidates) {
    const resolvedCwd = resolve(candidate.workspaceDirectory);
    if (liveGitCwds.has(resolvedCwd) || polledCwds.has(resolvedCwd)) {
      continue;
    }
    polledCwds.add(resolvedCwd);
    forgePoll.push(candidate);
  }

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
    liveWatch: [...demanded, ...running],
    forgePoll,
    oneShotRefresh,
  };
}
