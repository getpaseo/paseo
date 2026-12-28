import { describe, expect, it } from "vitest";
import type { MergeCapability } from "@/git/merge-capability";
import { readPullRequestStatus, type PullRequestStatusFacts } from "./pull-request-status";

const CAPABILITY: MergeCapability = {
  directMergeReady: false,
  canEnableAutoMerge: false,
  autoMergeEnabled: false,
  canDisableAutoMerge: false,
  mergeBlockedByQueue: false,
  allowedMethods: ["squash"],
  preferredMethod: "squash",
};

function pullRequest(overrides: Partial<PullRequestStatusFacts> = {}): PullRequestStatusFacts {
  return {
    state: "open",
    isMerged: false,
    isDraft: false,
    mergeable: "MERGEABLE",
    checksStatus: "success",
    reviewDecision: null,
    mergeCapability: CAPABILITY,
    ...overrides,
  };
}

const READY: MergeCapability = { ...CAPABILITY, directMergeReady: true };
const AUTO_MERGING: MergeCapability = { ...CAPABILITY, autoMergeEnabled: true };

describe("readPullRequestStatus", () => {
  it("reports the most urgent problem and drops to the next once it is solved", () => {
    const everything = pullRequest({
      mergeable: "CONFLICTING",
      checksStatus: "failure",
      reviewDecision: "changes_requested",
      mergeCapability: AUTO_MERGING,
    });
    expect(readPullRequestStatus(everything)).toBe("merge-conflicts");
    const withoutConflicts = { ...everything, mergeable: "MERGEABLE" as const };
    expect(readPullRequestStatus(withoutConflicts)).toBe("checks-failed");
    const checksRunning = { ...withoutConflicts, checksStatus: "pending" };
    expect(readPullRequestStatus(checksRunning)).toBe("changes-requested");
    const approved = { ...checksRunning, reviewDecision: "approved" };
    expect(readPullRequestStatus(approved)).toBe("auto-merge");
    const withoutAutoMerge = { ...approved, mergeCapability: CAPABILITY };
    expect(readPullRequestStatus(withoutAutoMerge)).toBe("checks-running");
    const checksPassed = { ...withoutAutoMerge, checksStatus: "success" };
    expect(readPullRequestStatus({ ...checksPassed, mergeCapability: READY })).toBe("ready");
    expect(readPullRequestStatus(checksPassed)).toBe("checks-passed");
  });

  it("never calls a draft ready", () => {
    expect(readPullRequestStatus(pullRequest({ isDraft: true, mergeCapability: READY }))).toBe(
      "checks-passed",
    );
  });

  it("is not ready while a merge queue holds it", () => {
    expect(
      readPullRequestStatus(
        pullRequest({ mergeCapability: { ...READY, mergeBlockedByQueue: true } }),
      ),
    ).toBe("checks-passed");
  });

  it("falls back to mergeability when the forge gives no verdict", () => {
    expect(readPullRequestStatus(pullRequest({ mergeCapability: null }))).toBe("ready");
    expect(
      readPullRequestStatus(pullRequest({ mergeCapability: null, reviewDecision: "pending" })),
    ).toBe("checks-passed");
  });

  it("says nothing about a pull request that is over or has nothing to report", () => {
    expect(
      readPullRequestStatus(pullRequest({ state: "closed", checksStatus: "failure" })),
    ).toBeNull();
    expect(readPullRequestStatus(pullRequest({ state: "merged", isMerged: true }))).toBeNull();
    expect(readPullRequestStatus(pullRequest({ checksStatus: "none" }))).toBeNull();
  });
});
