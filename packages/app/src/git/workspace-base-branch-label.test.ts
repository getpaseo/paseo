import { describe, expect, it } from "vitest";

import { workspaceBaseBranchLabel } from "./workspace-base-branch-label";

describe("workspaceBaseBranchLabel", () => {
  it("marks a pinned local base when origin has a branch it could be confused with", () => {
    expect(workspaceBaseBranchLabel("refs/heads/main", { hasRemote: true })).toBe("main (local)");
    expect(workspaceBaseBranchLabel("refs/remotes/origin/main", { hasRemote: true })).toBe("main");
  });

  it("keeps a local base unmarked in a repository without origin", () => {
    expect(workspaceBaseBranchLabel("refs/heads/main", { hasRemote: false })).toBe("main");
  });

  it("names the remote of a base on another remote", () => {
    expect(workspaceBaseBranchLabel("refs/remotes/upstream/main", { hasRemote: true })).toBe(
      "upstream/main",
    );
  });

  it("keeps a local branch whose name starts with origin slash intact", () => {
    expect(workspaceBaseBranchLabel("refs/heads/origin/release", { hasRemote: true })).toBe(
      "origin/release (local)",
    );
  });

  it("reads a legacy bare base name as is", () => {
    expect(workspaceBaseBranchLabel("main", { hasRemote: true })).toBe("main");
  });
});
