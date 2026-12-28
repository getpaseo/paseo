import { describe, expect, it } from "vitest";
import { readBranchPullRequest } from "./branch-pull-request";

type BranchPullRequestInput = Parameters<typeof readBranchPullRequest>[0];
type Live = NonNullable<BranchPullRequestInput["live"]>;
type Saved = NonNullable<BranchPullRequestInput["saved"]>;

const FACTS = {
  number: 128,
  url: "https://github.com/acme/web/pull/128",
  title: "Add search",
  state: "open",
  baseRefName: "main",
  headRefName: "feat/search",
  isMerged: false,
};

function live(overrides: Partial<NonNullable<Live["status"]>> = {}): Live {
  return {
    status: {
      ...FACTS,
      forge: "github",
      isDraft: false,
      mergeable: "MERGEABLE",
      checks: [],
      checksStatus: "pending",
      reviewDecision: null,
      ...overrides,
    },
    forge: "github",
    error: null,
  };
}

function saved(
  overrides: Partial<NonNullable<NonNullable<Saved["githubRuntime"]>["pullRequest"]>> = {},
): Saved {
  return {
    githubRuntime: { pullRequest: { ...FACTS, checksStatus: "failure", ...overrides } },
    forge: "github",
  };
}

const NO_PULL_REQUEST: Live = { status: null, forge: "github", error: null };
const UNREACHABLE: Live = {
  status: null,
  forge: "github",
  error: { code: "UNKNOWN", message: "Could not reach GitHub" },
};

describe("readBranchPullRequest", () => {
  it("shows the saved pull request until the forge answers", () => {
    expect(readBranchPullRequest({ live: null, saved: saved() })).toMatchObject({
      number: 128,
      state: "open",
      status: "checks-failed",
    });
    expect(readBranchPullRequest({ live: live(), saved: saved() })).toMatchObject({
      number: 128,
      status: "checks-running",
    });
  });

  it("keeps the saved pull request while the forge cannot be reached", () => {
    expect(readBranchPullRequest({ live: UNREACHABLE, saved: saved() })?.number).toBe(128);
  });

  it("drops the saved pull request once the forge reports none", () => {
    expect(readBranchPullRequest({ live: NO_PULL_REQUEST, saved: saved() })).toBeNull();
    expect(readBranchPullRequest({ live: null, saved: null })).toBeNull();
  });

  it("reports a saved conflict, and leaves readiness for the forge to say", () => {
    const passing = { checksStatus: "success", mergeable: "MERGEABLE" } as const;
    expect(readBranchPullRequest({ live: null, saved: saved(passing) })?.status).toBe(
      "checks-passed",
    );
    expect(
      readBranchPullRequest({
        live: null,
        saved: saved({ ...passing, mergeable: "CONFLICTING" }),
      })?.status,
    ).toBe("merge-conflicts");
  });

  it("reads the number from the page address when an older daemon leaves it out", () => {
    expect(readBranchPullRequest({ live: live({ number: undefined }), saved: null })?.number).toBe(
      128,
    );
  });
});
