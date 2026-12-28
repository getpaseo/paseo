import type { MergeCapability } from "@/git/merge-capability";
import type { CheckoutPrStatusPayload } from "@/git/pr-status";
import { hasMergeConflicts, readPullRequestState } from "@/git/pull-request-state";

/** The one thing about a pull request that matters most right now. */
export type PullRequestStatus =
  | "merge-conflicts"
  | "checks-failed"
  | "changes-requested"
  | "auto-merge"
  | "checks-running"
  | "ready"
  | "checks-passed";

export interface PullRequestStatusFacts extends Pick<
  NonNullable<CheckoutPrStatusPayload["status"]>,
  "state" | "isMerged" | "isDraft" | "mergeable"
> {
  checksStatus?: string;
  reviewDecision?: string | null;
  mergeCapability: MergeCapability | null;
}

/** Null when the pull request is over, or open with nothing to report. */
export function readPullRequestStatus(
  pullRequest: PullRequestStatusFacts,
): PullRequestStatus | null {
  const state = readPullRequestState(pullRequest);
  if (state === "merged" || state === "closed") {
    return null;
  }
  if (hasMergeConflicts(pullRequest)) {
    return "merge-conflicts";
  }
  if (pullRequest.checksStatus === "failure") {
    return "checks-failed";
  }
  if (pullRequest.reviewDecision === "changes_requested") {
    return "changes-requested";
  }
  if (pullRequest.mergeCapability?.autoMergeEnabled) {
    return "auto-merge";
  }
  if (pullRequest.checksStatus === "pending") {
    return "checks-running";
  }
  if (state === "open" && isReadyToMerge(pullRequest)) {
    return "ready";
  }
  return pullRequest.checksStatus === "success" ? "checks-passed" : null;
}

function isReadyToMerge({ mergeCapability, mergeable, reviewDecision }: PullRequestStatusFacts) {
  if (mergeCapability) {
    return mergeCapability.directMergeReady && !mergeCapability.mergeBlockedByQueue;
  }
  // The forge gave no verdict of its own. Mergeable only means the branches do not conflict, so a
  // review still waited for keeps it from being ready.
  return mergeable === "MERGEABLE" && reviewDecision !== "pending";
}
