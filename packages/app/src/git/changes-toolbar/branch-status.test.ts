import { describe, expect, it } from "vitest";
import { readBranchStatus, type BranchStatusFacts } from "./branch-status";

const FETCHED_AT = "2026-12-28T08:00:00.000Z";

function checkout(overrides: Partial<BranchStatusFacts> = {}): BranchStatusFacts {
  return {
    currentBranch: "feature",
    upstreamState: "tracked",
    aheadOfOrigin: 0,
    behindOfOrigin: 0,
    isPaseoOwnedWorktree: false,
    fetchState: { status: "idle", lastFetchedAt: FETCHED_AT, lastError: null },
    ...overrides,
  } as BranchStatusFacts;
}

describe("readBranchStatus", () => {
  it("says how far the branch and its upstream have moved apart", () => {
    expect(readBranchStatus(checkout())).toEqual({ kind: "up-to-date" });
    expect(readBranchStatus(checkout({ behindOfOrigin: 3, aheadOfOrigin: 2 }))).toEqual({
      kind: "diverged",
      behind: 3,
      ahead: 2,
    });
  });

  it("names a branch that has no upstream to compare with", () => {
    expect(
      readBranchStatus(
        checkout({ upstreamState: "none", aheadOfOrigin: null, behindOfOrigin: null }),
      ),
    ).toEqual({ kind: "unpublished" });
    expect(
      readBranchStatus(
        checkout({ upstreamState: "gone", aheadOfOrigin: null, behindOfOrigin: null }),
      ),
    ).toEqual({ kind: "upstream-gone" });
  });

  it("says a checkout without a branch is detached", () => {
    expect(readBranchStatus(checkout({ currentBranch: null }))).toEqual({ kind: "detached" });
    expect(readBranchStatus(checkout({ currentBranch: "HEAD" }))).toEqual({ kind: "detached" });
  });

  it("puts a failed fetch before counts it has made stale", () => {
    expect(
      readBranchStatus(
        checkout({
          behindOfOrigin: 3,
          fetchState: {
            status: "paused-auth",
            lastFetchedAt: FETCHED_AT,
            lastError: "Authentication failed",
          },
        }),
      ),
    ).toEqual({
      kind: "fetch-failed",
      reason: "sign-in",
      error: "Authentication failed",
      lastFetchedAt: FETCHED_AT,
    });
    expect(
      readBranchStatus(
        checkout({
          fetchState: { status: "error", lastFetchedAt: null, lastError: "Could not resolve host" },
        }),
      ),
    ).toEqual({
      kind: "fetch-failed",
      reason: "error",
      error: "Could not resolve host",
      lastFetchedAt: null,
    });
  });

  it("shows a fetch only while it retries a failed one", () => {
    expect(
      readBranchStatus(
        checkout({
          fetchState: { status: "fetching", lastFetchedAt: FETCHED_AT, lastError: null },
        }),
      ),
    ).toEqual({ kind: "up-to-date" });
    expect(
      readBranchStatus(
        checkout({
          fetchState: {
            status: "fetching",
            lastFetchedAt: null,
            lastError: "Authentication failed",
          },
        }),
      ),
    ).toEqual({ kind: "fetching" });
  });

  it("stays quiet when an older daemon cannot describe the upstream", () => {
    expect(
      readBranchStatus(
        checkout({
          upstreamState: undefined,
          fetchState: undefined,
          aheadOfOrigin: null,
          behindOfOrigin: null,
        }),
      ),
    ).toBeNull();
  });
});
