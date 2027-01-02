import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "vitest";
import {
  type CheckoutSnapshotFacts,
  type KnownMergeBase,
  getCheckoutRefDerivedState,
  getCheckoutSnapshotFacts,
} from "./checkout-git.js";
import {
  startGitCommandMetrics,
  stopGitCommandMetrics,
  waitForGitCommandMetricsIdle,
} from "./run-git-command.js";
import { createGitFixture } from "../test-utils/git-fixture.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

async function seedFeatureCheckout(): Promise<{
  cwd: string;
  facts: Extract<CheckoutSnapshotFacts, { isGit: true }>;
}> {
  const repo = await createGitFixture();
  const cwd = repo.dir;
  await repo.git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  await repo.git(["switch", "--quiet", "-c", "feature"]);
  writeFileSync(join(cwd, "feature.txt"), "feature\n");
  await repo.git(["add", "feature.txt"]);
  await repo.git(["commit", "-m", "feature"]);

  return {
    cwd,
    facts: {
      isGit: true,
      worktreeRoot: cwd,
      currentBranch: "feature",
      remoteUrl: "https://example.com/repo.git",
      absoluteGitDir: join(cwd, ".git"),
      gitCommonDir: join(cwd, ".git"),
      paseoWorktree: { isPaseoOwnedWorktree: false },
      storedBaseRef: null,
      resolvedBaseRef: "main",
      mainRepoRoot: null,
      comparisonBaseRef: "origin/main",
      branchRemoteName: "origin",
      branchMergeRef: "refs/heads/main",
      fetchRemotes: ["origin"],
      upstreamStatus: {
        state: "tracked",
        ref: "refs/remotes/origin/main",
        aheadBehind: { ahead: 0, behind: 0 },
      },
      pushTarget: { kind: "upstream", remoteName: "origin", headRef: "main" },
      pullRequestLookupTarget: { headRef: "feature" },
    },
  };
}

async function seedMainCheckout(): Promise<{
  cwd: string;
  facts: Extract<CheckoutSnapshotFacts, { isGit: true }>;
}> {
  const repo = await createGitFixture();
  const cwd = repo.dir;
  await repo.git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  writeFileSync(join(cwd, "local.txt"), "local\n");
  await repo.git(["add", "local.txt"]);
  await repo.git(["commit", "-m", "local"]);

  return {
    cwd,
    facts: {
      isGit: true,
      worktreeRoot: cwd,
      currentBranch: "main",
      remoteUrl: "https://example.com/repo.git",
      absoluteGitDir: join(cwd, ".git"),
      gitCommonDir: join(cwd, ".git"),
      paseoWorktree: { isPaseoOwnedWorktree: false },
      storedBaseRef: null,
      resolvedBaseRef: "main",
      mainRepoRoot: null,
      comparisonBaseRef: null,
      branchRemoteName: "origin",
      branchMergeRef: "refs/heads/main",
      fetchRemotes: ["origin"],
      upstreamStatus: {
        state: "tracked",
        ref: "refs/remotes/origin/main",
        aheadBehind: { ahead: 1, behind: 0 },
      },
      pushTarget: { kind: "upstream", remoteName: "origin", headRef: "main" },
      pullRequestLookupTarget: { headRef: "main" },
    },
  };
}

test("one comparison refresh updates a shared base and upstream ref", async () => {
  const { cwd, facts } = await seedFeatureCheckout();
  startGitCommandMetrics();
  const result = await getCheckoutRefDerivedState(
    cwd,
    facts,
    { aheadBehind: { ahead: 0, behind: 0 }, diffStat: null },
    new Set(["origin/main"]),
  );
  await waitForGitCommandMetricsIdle({ quietMs: 50, timeoutMs: 5_000 });
  const metrics = stopGitCommandMetrics();

  expect(result.aheadBehind).toEqual({ ahead: 1, behind: 0 });
  expect(result.upstreamStatus).toEqual({
    state: "tracked",
    ref: "refs/remotes/origin/main",
    aheadBehind: { ahead: 1, behind: 0 },
  });
  expect(result.diffStat).toEqual({ additions: 1, deletions: 0 });
  expect(metrics.submissions.map((command) => command.args[0]).sort()).toEqual([
    "diff",
    "ls-files",
    "merge-base",
    "rev-list",
  ]);
});

test("an upstream move refreshes the main checkout shortstat", async () => {
  const { cwd, facts } = await seedMainCheckout();
  git(cwd, ["update-ref", "refs/remotes/origin/main", git(cwd, ["rev-parse", "HEAD"])]);

  const result = await getCheckoutRefDerivedState(
    cwd,
    facts,
    { aheadBehind: null, diffStat: { additions: 1, deletions: 0 } },
    new Set(["origin/main"]),
  );

  expect(result).toEqual({
    aheadBehind: null,
    diffStat: null,
    upstreamStatus: {
      state: "tracked",
      ref: "refs/remotes/origin/main",
      aheadBehind: { ahead: 0, behind: 0 },
    },
  });
});

test("an origin move refreshes an untracked main checkout shortstat", async () => {
  const seeded = await seedMainCheckout();
  const facts = {
    ...seeded.facts,
    branchRemoteName: null,
    branchMergeRef: null,
    fetchRemotes: [],
    upstreamStatus: { state: "none" as const },
  };
  git(seeded.cwd, [
    "update-ref",
    "refs/remotes/origin/main",
    git(seeded.cwd, ["rev-parse", "HEAD"]),
  ]);

  expect(
    await getCheckoutRefDerivedState(
      seeded.cwd,
      facts,
      { aheadBehind: null, diffStat: { additions: 1, deletions: 0 } },
      new Set(["origin/main"]),
    ),
  ).toEqual({ aheadBehind: null, diffStat: null, upstreamStatus: { state: "none" } });
});

test("a fetch that moves the tracked default branch ahead makes the main checkout behind", async () => {
  const { cwd } = await seedMainCheckout();
  git(cwd, ["reset", "--quiet", "--hard", "origin/main"]);
  git(cwd, ["config", "branch.main.remote", "origin"]);
  git(cwd, ["config", "branch.main.merge", "refs/heads/main"]);
  const facts = await getCheckoutSnapshotFacts(cwd);
  if (!facts.isGit) throw new Error("expected a Git checkout");
  git(cwd, [
    "update-ref",
    "refs/remotes/origin/main",
    git(cwd, ["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "remote"]),
  ]);

  const result = await getCheckoutRefDerivedState(
    cwd,
    facts,
    { aheadBehind: null, diffStat: null },
    new Set(["origin/main"]),
  );

  expect(result.aheadBehind).toBeNull();
  expect(result.upstreamStatus).toEqual({
    state: "tracked",
    ref: "refs/remotes/origin/main",
    aheadBehind: { ahead: 0, behind: 1 },
  });
});

test("skips diff and ls-files when origin/main fast-forwards with unchanged mergeBaseOid, and refreshes diffStat when mergeBaseOid changes", async () => {
  const { cwd } = await seedFeatureCheckout();
  const baseOid = git(cwd, ["rev-parse", "refs/remotes/origin/main"]);
  const featureOid = git(cwd, ["rev-parse", "HEAD"]);
  const initialFacts = await getCheckoutSnapshotFacts(cwd);
  if (!initialFacts.isGit) throw new Error("expected a Git checkout");

  // 1. Fast-forward origin/main: merge-base(feature, new origin/main) is STILL baseOid!
  const advancedMain = git(cwd, [
    "commit-tree",
    `${baseOid}^{tree}`,
    "-p",
    baseOid,
    "-m",
    "advance main",
  ]);
  git(cwd, ["update-ref", "refs/remotes/origin/main", advancedMain]);

  let resolvedMergeBase: KnownMergeBase | null = null;
  startGitCommandMetrics();
  const ffResult = await getCheckoutRefDerivedState(
    cwd,
    initialFacts,
    {
      aheadBehind: { ahead: 1, behind: 0 },
      diffStat: { additions: 1, deletions: 0 },
    },
    new Set(["origin/main"]),
    {
      knownMergeBase: {
        mergeBaseOid: baseOid,
        headOid: featureOid,
        comparisonRef: "refs/remotes/origin/main",
        comparisonBaseOid: baseOid,
      },
      onMergeBaseResolved: (resolved) => {
        resolvedMergeBase = resolved;
      },
    },
  );
  await waitForGitCommandMetricsIdle({ quietMs: 50, timeoutMs: 5_000 });
  const ffMetrics = stopGitCommandMetrics();

  expect(ffResult.aheadBehind).toEqual({ ahead: 1, behind: 1 });
  expect(ffResult.diffStat).toEqual({ additions: 1, deletions: 0 });
  expect(resolvedMergeBase).toEqual({
    mergeBaseOid: baseOid,
    headOid: featureOid,
    comparisonRef: "refs/remotes/origin/main",
    comparisonBaseOid: advancedMain,
  });
  expect(ffMetrics.submissions.map((c) => c.args[0])).not.toContain("diff");
  expect(ffMetrics.submissions.map((c) => c.args[0])).not.toContain("ls-files");
  expect(ffMetrics.submissions.length).toBeLessThanOrEqual(2);

  // 2. Move origin/main directly onto featureOid: merge-base changes to featureOid === HEAD!
  //    `rev-list` and `merge-base` short-circuit (0 spawns), while `diff` + `ls-files` still
  //    refresh against the new merge-base so uncommitted edits are never dropped.
  git(cwd, ["update-ref", "refs/remotes/origin/main", featureOid]);
  startGitCommandMetrics();
  const caughtUpResult = await getCheckoutRefDerivedState(
    cwd,
    { ...initialFacts, comparisonBaseOid: advancedMain },
    {
      aheadBehind: ffResult.aheadBehind,
      diffStat: ffResult.diffStat,
    },
    new Set(["origin/main"]),
    {
      knownMergeBase: resolvedMergeBase,
      onMergeBaseResolved: (resolved) => {
        resolvedMergeBase = resolved;
      },
    },
  );
  await waitForGitCommandMetricsIdle({ quietMs: 50, timeoutMs: 5_000 });
  const caughtUpMetrics = stopGitCommandMetrics();

  expect(caughtUpResult.aheadBehind).toEqual({ ahead: 0, behind: 0 });
  expect(caughtUpResult.diffStat).toBeNull();
  expect(resolvedMergeBase).toEqual({
    mergeBaseOid: featureOid,
    headOid: featureOid,
    comparisonRef: "refs/remotes/origin/main",
    comparisonBaseOid: featureOid,
  });
  expect(caughtUpMetrics.submissions.map((c) => c.args[0])).not.toContain("rev-list");
  expect(caughtUpMetrics.submissions.map((c) => c.args[0])).not.toContain("merge-base");

  // 3. Force-push origin/main to an unrelated orphan commit: merge-base resolves to null,
  //    and onComparisonBaseOidResolved still reports the new orphan OID so callers never
  //    retain the stale pre-force-push comparisonBaseOid.
  const orphanOid = git(cwd, ["commit-tree", `${baseOid}^{tree}`, "-m", "unrelated history"]);
  git(cwd, ["update-ref", "refs/remotes/origin/main", orphanOid]);
  let resolvedComparisonBaseOid: string | null | undefined;
  const orphanResult = await getCheckoutRefDerivedState(
    cwd,
    { ...initialFacts, comparisonBaseOid: featureOid },
    {
      aheadBehind: caughtUpResult.aheadBehind,
      diffStat: caughtUpResult.diffStat,
    },
    new Set(["origin/main"]),
    {
      knownMergeBase: resolvedMergeBase,
      onMergeBaseResolved: (resolved) => {
        resolvedMergeBase = resolved;
      },
      onComparisonBaseOidResolved: (oid) => {
        resolvedComparisonBaseOid = oid;
      },
    },
  );
  expect(orphanResult.diffStat).toBeNull();
  expect(resolvedMergeBase).toBeNull();
  expect(resolvedComparisonBaseOid).toBe(orphanOid);
});

function localBaseFacts(
  cwd: string,
  comparisonBaseRef: string,
  currentBranch: string,
): Extract<CheckoutSnapshotFacts, { isGit: true }> {
  return {
    isGit: true,
    worktreeRoot: cwd,
    currentBranch,
    remoteUrl: "https://example.com/repo.git",
    absoluteGitDir: join(cwd, ".git"),
    gitCommonDir: join(cwd, ".git"),
    paseoWorktree: { isPaseoOwnedWorktree: false },
    storedBaseRef: "refs/heads/main",
    resolvedBaseRef: "refs/heads/main",
    mainRepoRoot: null,
    comparisonBaseRef,
    branchRemoteName: "origin",
    branchMergeRef: `refs/heads/${currentBranch}`,
    upstreamStatus: { state: "none" },
    pushTarget: { kind: "upstream", remoteName: "origin", headRef: currentBranch },
    pullRequestLookupTarget: { headRef: currentBranch },
  };
}

test("a narrow refresh switches a local base to origin after origin advances", async () => {
  const repo = await createGitFixture();
  const cwd = repo.dir;
  const baseOid = git(cwd, ["rev-parse", "HEAD"]);
  git(cwd, ["update-ref", "refs/remotes/origin/main", baseOid]);
  git(cwd, ["switch", "--quiet", "-c", "feature"]);
  writeFileSync(join(cwd, "feature.txt"), "feature\n");
  git(cwd, ["add", "feature.txt"]);
  git(cwd, ["-c", "commit.gpgsign=false", "commit", "-m", "feature"]);

  let originTip = baseOid;
  for (const message of ["origin one", "origin two"]) {
    originTip = git(cwd, ["commit-tree", `${baseOid}^{tree}`, "-p", originTip, "-m", message]);
  }
  git(cwd, ["update-ref", "refs/remotes/origin/main", originTip]);

  let resolvedComparisonBaseRef: string | null | undefined;
  const result = await getCheckoutRefDerivedState(
    cwd,
    localBaseFacts(cwd, "refs/heads/main", "feature"),
    { aheadBehind: { ahead: 1, behind: 0 }, diffStat: { additions: 1, deletions: 0 } },
    new Set(["origin/main"]),
    {
      onComparisonBaseRefResolved: (ref) => {
        resolvedComparisonBaseRef = ref;
      },
    },
  );

  expect(resolvedComparisonBaseRef).toBe("refs/remotes/origin/main");
  expect(result.aheadBehind).toEqual({ ahead: 1, behind: 2 });
});

test("a narrow refresh switches back to the local base after origin recedes", async () => {
  const repo = await createGitFixture();
  const cwd = repo.dir;
  const baseOid = git(cwd, ["rev-parse", "HEAD"]);
  const localMain = git(cwd, ["commit-tree", `${baseOid}^{tree}`, "-p", baseOid, "-m", "local"]);
  git(cwd, ["update-ref", "refs/heads/main", localMain]);
  git(cwd, ["update-ref", "refs/remotes/origin/main", baseOid]);
  git(cwd, ["switch", "--quiet", "-c", "feature", baseOid]);
  writeFileSync(join(cwd, "feature.txt"), "feature\n");
  git(cwd, ["add", "feature.txt"]);
  git(cwd, ["-c", "commit.gpgsign=false", "commit", "-m", "feature"]);

  let resolvedComparisonBaseRef: string | null | undefined;
  const result = await getCheckoutRefDerivedState(
    cwd,
    localBaseFacts(cwd, "refs/remotes/origin/main", "feature"),
    { aheadBehind: { ahead: 1, behind: 2 }, diffStat: { additions: 1, deletions: 0 } },
    new Set(["origin/main"]),
    {
      onComparisonBaseRefResolved: (ref) => {
        resolvedComparisonBaseRef = ref;
      },
    },
  );

  expect(resolvedComparisonBaseRef).toBe("refs/heads/main");
  expect(result.aheadBehind).toEqual({ ahead: 1, behind: 1 });
});

test("an origin recede keeps the upstream count on its own ref after the base switches back", async () => {
  const repo = await createGitFixture();
  const cwd = repo.dir;
  const baseOid = git(cwd, ["rev-parse", "HEAD"]);
  const localMain = git(cwd, ["commit-tree", `${baseOid}^{tree}`, "-p", baseOid, "-m", "local"]);
  git(cwd, ["update-ref", "refs/heads/main", localMain]);
  git(cwd, ["update-ref", "refs/remotes/origin/main", baseOid]);
  git(cwd, ["switch", "--quiet", "-c", "feature", baseOid]);
  writeFileSync(join(cwd, "feature.txt"), "feature\n");
  git(cwd, ["add", "feature.txt"]);
  git(cwd, ["-c", "commit.gpgsign=false", "commit", "-m", "feature"]);

  const facts = {
    ...localBaseFacts(cwd, "refs/remotes/origin/main", "feature"),
    branchMergeRef: "refs/heads/main",
    upstreamStatus: {
      state: "tracked" as const,
      ref: "refs/remotes/origin/main",
      aheadBehind: { ahead: 1, behind: 0 },
    },
  };

  let resolvedComparisonBaseRef: string | null | undefined;
  const result = await getCheckoutRefDerivedState(
    cwd,
    facts,
    { aheadBehind: { ahead: 1, behind: 0 }, diffStat: { additions: 1, deletions: 0 } },
    new Set(["origin/main"]),
    {
      onComparisonBaseRefResolved: (ref) => {
        resolvedComparisonBaseRef = ref;
      },
    },
  );

  expect(resolvedComparisonBaseRef).toBe("refs/heads/main");
  expect(result.aheadBehind).toEqual({ ahead: 1, behind: 1 });
  expect(result.upstreamStatus).toEqual({
    state: "tracked",
    ref: "refs/remotes/origin/main",
    aheadBehind: { ahead: 1, behind: 0 },
  });
});
