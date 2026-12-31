import { normalizeForge, type Forge } from "@/git/forge";
import type { ClientForgeHostSnapshot } from "@/git/client-forge-registry";
import { deriveMergeCapability } from "@/git/merge-capability";
import { readPullRequestNumber } from "@/git/pr-hint";
import type { CheckoutPrStatusPayload } from "@/git/pr-status";
import { readPullRequestState, type PullRequestState } from "@/git/pull-request-state";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { readPullRequestStatus, type PullRequestStatus } from "./pull-request-status";

export interface BranchPullRequest {
  number: number;
  url: string;
  forge: Forge;
  state: PullRequestState;
  status: PullRequestStatus | null;
}

type LivePullRequest = Pick<CheckoutPrStatusPayload, "status" | "forge" | "error">;
type SavedPullRequest = Pick<WorkspaceDescriptor, "githubRuntime" | "forge">;

/**
 * The pull request open for the checked-out branch. Until the forge answers, or while it cannot,
 * the one saved with the workspace stands in, so its row is there from the first frame.
 */
export function readBranchPullRequest(input: {
  clientForgeHost?: ClientForgeHostSnapshot;
  live: LivePullRequest | null;
  saved: SavedPullRequest | null;
}): BranchPullRequest | null {
  const { live, saved } = input;
  if (live && (live.status || !live.error)) {
    return (
      live.status && describeLive(live.status, normalizeForge(live.forge), input.clientForgeHost)
    );
  }
  const savedPullRequest = saved?.githubRuntime?.pullRequest;
  return savedPullRequest
    ? describeSaved(savedPullRequest, normalizeForge(saved.forge), input.clientForgeHost)
    : null;
}

function describeLive(
  pullRequest: NonNullable<LivePullRequest["status"]>,
  forge: Forge,
  clientForgeHost?: ClientForgeHostSnapshot,
): BranchPullRequest | null {
  const number = readPullRequestNumber(pullRequest);
  if (number === null) {
    return null;
  }
  return {
    number,
    url: pullRequest.url,
    forge,
    state: readPullRequestState(pullRequest),
    status: readPullRequestStatus({
      ...pullRequest,
      mergeCapability: deriveMergeCapability(
        pullRequest.forgeSpecific,
        pullRequest.github,
        clientForgeHost,
      ),
    }),
  };
}

function describeSaved(
  pullRequest: NonNullable<NonNullable<SavedPullRequest["githubRuntime"]>["pullRequest"]>,
  forge: Forge,
  clientForgeHost?: ClientForgeHostSnapshot,
): BranchPullRequest | null {
  const number = readPullRequestNumber(pullRequest);
  if (number === null) {
    return null;
  }
  const { github } = pullRequest;
  const facts = { ...pullRequest, isDraft: pullRequest.isDraft ?? false };
  return {
    number,
    url: pullRequest.url,
    forge,
    state: readPullRequestState(facts),
    status: readPullRequestStatus({
      ...facts,
      // The saved copy leaves out what other forges say about merging. Without it only a conflict
      // is certain, so the row waits for the forge before it calls the pull request ready.
      mergeable: pullRequest.mergeable === "CONFLICTING" ? "CONFLICTING" : "UNKNOWN",
      mergeCapability: deriveMergeCapability(
        undefined,
        typeof github === "object" ? github : undefined,
        clientForgeHost,
      ),
    }),
  };
}
