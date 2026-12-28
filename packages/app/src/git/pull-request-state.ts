import type { CheckoutPrStatusPayload } from "@/git/pr-status";

type PullRequestFacts = NonNullable<CheckoutPrStatusPayload["status"]>;

export type PullRequestState = "open" | "draft" | "merged" | "closed";

export function readPullRequestState(
  pullRequest: Pick<PullRequestFacts, "state" | "isMerged" | "isDraft">,
): PullRequestState {
  if (pullRequest.isMerged || pullRequest.state === "merged") {
    return "merged";
  }
  if (pullRequest.state !== "open") {
    return "closed";
  }
  return pullRequest.isDraft ? "draft" : "open";
}

/** A merged or closed pull request has nothing left to merge, so it has no conflicts to resolve. */
export function hasMergeConflicts(
  pullRequest: Pick<PullRequestFacts, "state" | "isMerged" | "isDraft" | "mergeable">,
): boolean {
  const state = readPullRequestState(pullRequest);
  return (state === "open" || state === "draft") && pullRequest.mergeable === "CONFLICTING";
}
