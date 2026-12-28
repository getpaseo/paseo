import { describe, expect, it } from "vitest";
import { parseGitStatusPorcelainV2 } from "./git-status-v2.js";

describe("parseGitStatusPorcelainV2", () => {
  it("parses tracked, gone, local-upstream, unborn, detached, and dirty/untracked states", () => {
    expect(
      parseGitStatusPorcelainV2(
        [
          "# branch.oid 0123456789abcdef0123456789abcdef01234567",
          "# branch.head feature",
          "# branch.upstream origin/feature",
          "# branch.ab +2 -1",
          "1 .M N... 100644 100644 100644 abc def src/app.ts",
          "",
        ].join("\n"),
      ),
    ).toEqual({
      headOid: "0123456789abcdef0123456789abcdef01234567",
      branchHead: "feature",
      isDetached: false,
      isUnborn: false,
      upstreamName: "origin/feature",
      upstreamGone: false,
      upstreamAheadBehind: { ahead: 2, behind: 1 },
      isDirty: true,
      hasUntracked: false,
      conflictedCount: 0,
    });

    expect(
      parseGitStatusPorcelainV2(
        [
          "# branch.oid 0123456789abcdef0123456789abcdef01234567",
          "# branch.head gone-branch",
          "# branch.upstream origin/gone-branch",
          "? untracked.txt",
        ].join("\n"),
      ),
    ).toMatchObject({
      branchHead: "gone-branch",
      upstreamName: "origin/gone-branch",
      upstreamGone: true,
      upstreamAheadBehind: null,
      isDirty: true,
      hasUntracked: true,
    });

    expect(
      parseGitStatusPorcelainV2(["# branch.oid (initial)", "# branch.head main"].join("\n")),
    ).toEqual({
      headOid: null,
      branchHead: null,
      isDetached: false,
      isUnborn: true,
      upstreamName: null,
      upstreamGone: false,
      upstreamAheadBehind: null,
      isDirty: false,
      hasUntracked: false,
      conflictedCount: 0,
    });

    expect(
      parseGitStatusPorcelainV2(
        ["# branch.oid 0123456789abcdef0123456789abcdef01234567", "# branch.head (detached)"].join(
          "\n",
        ),
      ),
    ).toMatchObject({
      headOid: "0123456789abcdef0123456789abcdef01234567",
      branchHead: null,
      isDetached: true,
      isUnborn: false,
      isDirty: false,
      hasUntracked: false,
    });

    // Non-numeric `# branch.ab +? -?` (e.g. `status.aheadBehind=false`) means upstream exists, not gone.
    expect(
      parseGitStatusPorcelainV2(
        [
          "# branch.oid 0123456789abcdef0123456789abcdef01234567",
          "# branch.head feature",
          "# branch.upstream origin/feature",
          "# branch.ab +? -?",
        ].join("\n"),
      ),
    ).toMatchObject({
      branchHead: "feature",
      upstreamName: "origin/feature",
      upstreamGone: false,
      upstreamAheadBehind: null,
    });

    expect(parseGitStatusPorcelainV2("not porcelain output\n")).toBeNull();
  });

  it("counts unmerged files apart from ordinary edits", () => {
    expect(
      parseGitStatusPorcelainV2(
        [
          "# branch.oid 0123456789abcdef0123456789abcdef01234567",
          "# branch.head feature",
          "u UU N... 100644 100644 100644 100644 abc def 123 src/both-modified.ts",
          "u DU N... 100644 000000 100644 100644 abc def 123 src/deleted-by-us.ts",
          "1 .M N... 100644 100644 100644 abc def src/edited.ts",
          "? untracked.txt",
        ].join("\n"),
      ),
    ).toMatchObject({ conflictedCount: 2, isDirty: true, hasUntracked: true });
  });
});
