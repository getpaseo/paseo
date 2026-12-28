import { readUpstreamState } from "@/git/policy";
import type { CheckoutStatusPayload } from "@/git/use-status-query";

type GitCheckoutStatus = Extract<CheckoutStatusPayload, { isGit: true }>;

/** What the line under the branch name says about the branch and its remote. */
export type BranchStatus =
  | {
      kind: "fetch-failed";
      reason: "sign-in" | "error";
      error: string | null;
      lastFetchedAt: string | null;
    }
  | { kind: "fetching" }
  | { kind: "detached" }
  | { kind: "unpublished" }
  | { kind: "upstream-gone" }
  | { kind: "diverged"; behind: number; ahead: number }
  | { kind: "up-to-date" };

export type BranchStatusFacts = Pick<
  GitCheckoutStatus,
  | "currentBranch"
  | "fetchState"
  | "upstreamState"
  | "aheadOfOrigin"
  | "behindOfOrigin"
  | "isPaseoOwnedWorktree"
>;

/** Null when the daemon cannot tell how the branch relates to a remote. */
export function readBranchStatus(checkout: BranchStatusFacts): BranchStatus | null {
  return readFetchProblem(checkout.fetchState) ?? readRemoteRelation(checkout);
}

/** A failed fetch makes every count below it stale, so it comes first. */
function readFetchProblem(fetchState: BranchStatusFacts["fetchState"]): BranchStatus | null {
  if (!fetchState) {
    return null;
  }
  const { status, lastError, lastFetchedAt } = fetchState;
  switch (status) {
    case "paused-auth":
      return { kind: "fetch-failed", reason: "sign-in", error: lastError, lastFetchedAt };
    case "error":
      return { kind: "fetch-failed", reason: "error", error: lastError, lastFetchedAt };
    case "fetching":
      // A routine background fetch changes nothing the reader sees. A retry replaces the failure
      // it is retrying.
      return lastError === null ? null : { kind: "fetching" };
    case "idle":
      return null;
  }
}

function readRemoteRelation(checkout: BranchStatusFacts): BranchStatus | null {
  if (!readCheckedOutBranch(checkout)) {
    return { kind: "detached" };
  }
  switch (readUpstreamState(checkout)) {
    case "none":
      return { kind: "unpublished" };
    case "gone":
      return { kind: "upstream-gone" };
    case "unknown":
      return null;
    case "tracked":
      return readDivergence(checkout.behindOfOrigin ?? 0, checkout.aheadOfOrigin ?? 0);
  }
}

function readDivergence(behind: number, ahead: number): BranchStatus {
  if (behind === 0 && ahead === 0) {
    return { kind: "up-to-date" };
  }
  return { kind: "diverged", behind, ahead };
}

/** Null on a detached HEAD, which some daemons report as a branch named HEAD. */
export function readCheckedOutBranch(
  checkout: Pick<GitCheckoutStatus, "currentBranch">,
): string | null {
  const branch = checkout.currentBranch;
  return branch && branch !== "HEAD" ? branch : null;
}
