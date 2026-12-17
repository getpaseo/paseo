import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileObserver } from "../server/file-observer/index.js";
import { createTestRegistries } from "../server/test-fixtures/reconciliation-registries.js";
import { WorkspaceGitServiceImpl } from "../server/workspace-git-service.js";
import { WorkspaceReconciliationService } from "../server/workspace-reconciliation-service.js";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
} from "../server/workspace-registry.js";
import { createGitMetadataReader } from "../git-metadata/index.js";
import { createGitHubService } from "../services/github-service.js";
import {
  type KnownMergeBase,
  getCheckoutIdentity,
  getCheckoutShortstat,
  getCheckoutSnapshotFacts,
  getCheckoutStatus,
  getCheckoutWorktreeState,
} from "./checkout-git.js";
import { isGitVersionAtLeast, readGitVersion } from "./git-version.js";
import { withManagedGitDiscoveryCeiling } from "./managed-workspace.js";
import { isolateTestGitEnv } from "./git-test-env.js";

const SUPPORTS_FETCH_PORCELAIN = isGitVersionAtLeast(await readGitVersion(), [2, 41]);
import {
  runGitCommand,
  snapshotGitCommandRuntimeMetrics,
  startGitCommandMetrics,
  stopGitCommandMetrics,
  waitForGitCommandMetricsIdle,
} from "./run-git-command.js";
import { createWorktree, isPaseoOwnedWorktreeCwd } from "./worktree.js";
import { writePaseoWorktreeMetadata } from "./worktree-metadata.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function initTrackedRepo(tempDir: string, name = "repo"): { repoDir: string; remoteDir: string } {
  const remoteDir = join(tempDir, `${name}-remote.git`);
  const repoDir = join(tempDir, name);
  mkdirSync(remoteDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  git(remoteDir, "init", "--bare", "-b", "main");
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.email", "test@test.com");
  git(repoDir, "config", "user.name", "Test");
  writeFileSync(join(repoDir, "README.md"), "initial\n");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "initial");
  git(repoDir, "remote", "add", "origin", remoteDir);
  git(repoDir, "push", "-u", "origin", "main");
  return { repoDir, remoteDir };
}

function initGitHubRepo(input: {
  tempDir: string;
  name: string;
  branch: string;
  remoteUrl: string;
}): { repoDir: string; headSha: string } {
  const repoDir = join(input.tempDir, input.name);
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.email", "test@test.com");
  git(repoDir, "config", "user.name", "Test");
  writeFileSync(join(repoDir, "README.md"), "initial\n");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "initial");
  git(repoDir, "checkout", "-b", input.branch);
  writeFileSync(join(repoDir, "feature.txt"), "change\n");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "feature commit");
  git(repoDir, "remote", "add", "origin", input.remoteUrl);
  return { repoDir, headSha: git(repoDir, "rev-parse", "HEAD").trim() };
}

function createFakeGitHubRunner(input: {
  owner: string;
  name: string;
  prNumber: number;
  branch: string;
  headSha: string;
}) {
  const calls: string[][] = [];
  let resolveReferenceLookup!: () => void;
  const referenceLookupDone = new Promise<void>((resolve) => {
    resolveReferenceLookup = resolve;
  });

  const runner = async (args: string[]) => {
    calls.push(args);
    const command = `${args[0] ?? ""} ${args[1] ?? ""}`.trim();
    if (command === "auth status") {
      return { stdout: "Logged in to github.com", stderr: "" };
    }
    if (command === "repo view") {
      resolveReferenceLookup();
      return {
        stdout: JSON.stringify({
          owner: { login: input.owner },
          name: input.name,
          parent: null,
          defaultBranchRef: { name: "main" },
        }),
        stderr: "",
      };
    }
    if (command === "pr view") {
      return {
        stdout: JSON.stringify({
          number: input.prNumber,
          url: `https://github.com/${input.owner}/${input.name}/pull/${input.prNumber}`,
          title: `Merged PR #${input.prNumber}`,
          state: "MERGED",
          baseRefName: "main",
          headRefName: input.branch,
          headRefOid: input.headSha,
          headRepositoryOwner: { login: input.owner },
          mergedAt: "2026-01-01T00:00:00Z",
          isDraft: false,
          mergeable: "UNKNOWN",
          reviewDecision: null,
          statusCheckRollup: [],
        }),
        stderr: "",
      };
    }
    if (command === "pr list") {
      return { stdout: "[]", stderr: "" };
    }
    if (args[0] === "api") {
      return {
        stdout: JSON.stringify({ data: { repository: { pullRequest: null } } }),
        stderr: "",
      };
    }
    return { stdout: "{}", stderr: "" };
  };

  return { calls, runner, referenceLookupDone };
}

function registerAndAwaitGitSnapshot(
  service: WorkspaceGitServiceImpl,
  cwd: string,
  cleanups: Array<() => Promise<void> | void>,
): Promise<void> {
  return new Promise<void>((resolveSnapshot) => {
    const subscription = service.registerWorkspace({ cwd }, (snapshot) => {
      if (snapshot.git.isGit) {
        resolveSnapshot();
      }
    });
    cleanups.push(() => subscription.unsubscribe());
  });
}

async function waitForObservationReady(
  service: WorkspaceGitServiceImpl,
  expectedWatchTargetCount: number,
): Promise<void> {
  await vi.waitFor(
    () => {
      const metrics = service.getMetrics();
      expect(metrics.workingTreeWatchTargetCount).toBeGreaterThanOrEqual(expectedWatchTargetCount);
      expect(metrics.workspaceObservationSetupInFlightCount).toBe(0);
      expect(metrics.workingTreeWatchSetupInFlightCount).toBe(0);
      expect(metrics.workspaceRefreshInFlightCount).toBe(0);
      expect(metrics.workspaceRefreshQueuedCount).toBe(0);
      expect(metrics.fetchInFlightCount).toBe(0);
    },
    { timeout: 10_000, interval: 10 },
  );
}

describe("withManagedGitDiscoveryCeiling", () => {
  it("avoids double-wrapping for the same paseoHome", () => {
    const tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), "paseo-ceiling-wrap-")));
    try {
      const wrappedOnce = withManagedGitDiscoveryCeiling(runGitCommand, tempDir);
      const wrappedTwice = withManagedGitDiscoveryCeiling(wrappedOnce, tempDir);
      expect(wrappedTwice).toBe(wrappedOnce);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("Checkout Git spawn budgets", () => {
  let tempDir: string;
  let paseoHome: string;
  let restoreAmbientGitEnv: (() => void) | null = null;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), "paseo-git-spawn-metrics-")));
    restoreAmbientGitEnv = isolateTestGitEnv();
    paseoHome = join(tempDir, "paseo-home");
    mkdirSync(paseoHome, { recursive: true });
  });

  afterEach(async () => {
    stopGitCommandMetrics();
    for (const cleanup of cleanups.splice(0).toReversed()) {
      await cleanup();
    }
    restoreAmbientGitEnv?.();
    restoreAmbientGitEnv = null;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("stays within budget on full Paseo worktree refresh (<= 7 clean, <= 8 with untracked files)", async () => {
    const { repoDir } = initTrackedRepo(tempDir);
    const created = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "feature-spawn-count",
      source: { kind: "branch-off", baseBranch: "main", branchName: "feature/spawn-count" },
      paseoHome,
    });
    writeFileSync(join(created.worktreePath, "feature.txt"), "line1\nline2\n");
    git(created.worktreePath, "add", "feature.txt");
    git(created.worktreePath, "commit", "-m", "add feature");
    git(created.worktreePath, "push", "-u", "origin", "feature/spawn-count");

    const context = { paseoHome };

    startGitCommandMetrics();
    const facts = await getCheckoutSnapshotFacts(created.worktreePath, context);
    const status = await getCheckoutStatus(created.worktreePath, { ...context, facts });
    const shortstat = await getCheckoutShortstat(
      created.worktreePath,
      { ...context, facts },
      {
        force: true,
        hasUntracked: facts.isGit ? facts.worktreeStatus?.hasUntracked : undefined,
      },
    );
    const cleanMetrics = stopGitCommandMetrics();

    expect(status).toMatchObject({
      isGit: true,
      isPaseoOwnedWorktree: true,
      currentBranch: "feature/spawn-count",
      isDirty: false,
      comparisonBaseRef: "refs/remotes/origin/main",
      aheadBehind: { ahead: 1, behind: 0 },
      upstreamState: "tracked",
    });
    expect(shortstat).toEqual({ additions: 2, deletions: 0 });

    expect(cleanMetrics.commands.length).toBeLessThanOrEqual(7);
    expect(cleanMetrics.commands.filter((c) => c.args[0] === "rev-parse")).toHaveLength(1);
    expect(cleanMetrics.commands.filter((c) => c.args[0] === "config")).toHaveLength(1);
    expect(cleanMetrics.commands.filter((c) => c.args[0] === "for-each-ref")).toHaveLength(1);
    expect(cleanMetrics.commands.filter((c) => c.args[0] === "status")).toHaveLength(1);
    expect(cleanMetrics.commands.filter((c) => c.args[0] === "worktree")).toHaveLength(0);
    expect(cleanMetrics.commands.filter((c) => c.args[0] === "ls-files")).toHaveLength(0);
    expect(cleanMetrics.commands.filter((c) => c.args[0] === "show-ref")).toHaveLength(0);
    expect(cleanMetrics.commands.filter((c) => c.args[0] === "remote")).toHaveLength(0);

    // With an untracked file: adds 1 ls-files (<= 8 total) and counts untracked additions.
    writeFileSync(join(created.worktreePath, "untracked.txt"), "u1\nu2\nu3\n");
    startGitCommandMetrics();
    const dirtyFacts = await getCheckoutSnapshotFacts(created.worktreePath, context);
    const dirtyStatus = await getCheckoutStatus(created.worktreePath, {
      ...context,
      facts: dirtyFacts,
    });
    const dirtyShortstat = await getCheckoutShortstat(
      created.worktreePath,
      { ...context, facts: dirtyFacts },
      {
        force: true,
        hasUntracked: dirtyFacts.isGit ? dirtyFacts.worktreeStatus?.hasUntracked : undefined,
      },
    );
    const dirtyMetrics = stopGitCommandMetrics();

    expect(dirtyStatus).toMatchObject({ isGit: true, isDirty: true });
    expect(dirtyShortstat).toEqual({ additions: 5, deletions: 0 });
    expect(dirtyMetrics.commands.length).toBeLessThanOrEqual(8);
    expect(dirtyMetrics.commands.filter((c) => c.args[0] === "ls-files")).toHaveLength(1);
    expect(dirtyMetrics.commands.filter((c) => c.args[0] === "worktree")).toHaveLength(0);
    expect(dirtyMetrics.commands.filter((c) => c.args[0] === "show-ref")).toHaveLength(0);
    expect(dirtyMetrics.commands.filter((c) => c.args[0] === "remote")).toHaveLength(0);
  });

  it("skips git status when preservedWorktreeDirty is supplied (structure-only refresh, <= 5 spawns)", async () => {
    const { repoDir } = initTrackedRepo(tempDir);
    git(repoDir, "checkout", "-b", "feature/structure-only");
    writeFileSync(join(repoDir, "file.txt"), "a\n");
    git(repoDir, "add", "file.txt");
    git(repoDir, "commit", "-m", "commit");
    git(repoDir, "push", "-u", "origin", "feature/structure-only");

    startGitCommandMetrics();
    const facts = await getCheckoutSnapshotFacts(repoDir, {
      paseoHome,
      preservedWorktreeDirty: true,
    });
    const status = await getCheckoutStatus(repoDir, {
      paseoHome,
      preservedWorktreeDirty: true,
      facts,
    });
    const metrics = stopGitCommandMetrics();

    expect(status).toMatchObject({
      isGit: true,
      isDirty: true,
      currentBranch: "feature/structure-only",
      upstreamState: "tracked",
      upstreamRef: "refs/remotes/origin/feature/structure-only",
      aheadOfOrigin: 0,
      behindOfOrigin: 0,
      aheadBehind: { ahead: 1, behind: 0 },
    });
    expect(metrics.commands.filter((c) => c.args[0] === "status")).toHaveLength(0);
    expect(metrics.commands.filter((c) => c.args[0] === "rev-parse")).toHaveLength(1);
    expect(metrics.commands.filter((c) => c.args[0] === "config")).toHaveLength(1);
    expect(metrics.commands.filter((c) => c.args[0] === "for-each-ref")).toHaveLength(1);
    expect(metrics.commands.length).toBeLessThanOrEqual(5);
  });

  it("skips ls-files in getCheckoutWorktreeState when no untracked files exist", async () => {
    const { repoDir } = initTrackedRepo(tempDir);
    git(repoDir, "checkout", "-b", "feature/wt-edit");
    writeFileSync(join(repoDir, "README.md"), "modified\n");
    const facts = await getCheckoutSnapshotFacts(repoDir, { paseoHome });

    startGitCommandMetrics();
    const trackedOnly = await getCheckoutWorktreeState(repoDir, { paseoHome, facts });
    const trackedMetrics = stopGitCommandMetrics();
    expect(trackedOnly).toEqual({ isDirty: true, diffStat: { additions: 1, deletions: 1 } });
    expect(trackedMetrics.commands.filter((c) => c.args[0] === "ls-files")).toHaveLength(0);
    expect(trackedMetrics.commands.length).toBeLessThanOrEqual(3);

    writeFileSync(join(repoDir, "new-untracked.txt"), "hello\nworld\n");
    startGitCommandMetrics();
    const withUntracked = await getCheckoutWorktreeState(repoDir, { paseoHome, facts });
    const untrackedMetrics = stopGitCommandMetrics();
    expect(withUntracked).toEqual({ isDirty: true, diffStat: { additions: 3, deletions: 1 } });
    expect(untrackedMetrics.commands.filter((c) => c.args[0] === "ls-files")).toHaveLength(1);
    expect(untrackedMetrics.commands.length).toBeLessThanOrEqual(4);
  });

  it("routes cold resolveRepoRoot/getProjectSlug/resolveRepoRemoteUrl to getCheckoutIdentity (<= 3 spawns cold, 0 warm)", async () => {
    const { repoDir } = initTrackedRepo(tempDir);
    const service = new WorkspaceGitServiceImpl({
      logger: pino({ enabled: false }),
      paseoHome,
    });
    cleanups.push(() => service.dispose());

    startGitCommandMetrics();
    const repoRoot = await service.resolveRepoRoot(repoDir);
    const slug = await service.getProjectSlug(repoDir);
    const remoteUrl = await service.resolveRepoRemoteUrl(repoDir);
    const coldMetrics = stopGitCommandMetrics();

    expect(realpathSync.native(repoRoot)).toBe(repoDir);
    expect(slug).toBe("repo");
    expect(remoteUrl).toBe(join(tempDir, "repo-remote.git"));
    // One cached getCheckoutIdentity call: <= 3 spawns (topology rev-parse, branch rev-parse, remote config).
    expect(coldMetrics.commands.length).toBeLessThanOrEqual(3);
    expect(
      coldMetrics.commands.filter((c) =>
        ["status", "for-each-ref", "diff", "ls-files", "rev-list"].includes(c.args[0] ?? ""),
      ),
    ).toHaveLength(0);

    // Warm snapshot serves subsequent identity reads with 0 git spawns.
    await service.getGitSnapshot(repoDir);
    startGitCommandMetrics();
    expect(realpathSync.native(await service.resolveRepoRoot(repoDir))).toBe(repoDir);
    expect(await service.getProjectSlug(repoDir)).toBe("repo");
    expect(await service.resolveRepoRemoteUrl(repoDir)).toBe(join(tempDir, "repo-remote.git"));
    const warmMetrics = stopGitCommandMetrics();
    expect(warmMetrics.commands).toHaveLength(0);
  });

  it("avoids double structural refresh and redundant rev-parse on cold registerWorkspace (<= 9 spawns)", async () => {
    const repoDir = join(tempDir, "local-repo");
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, "init", "-b", "main");
    git(repoDir, "config", "user.email", "test@test.com");
    git(repoDir, "config", "user.name", "Test");
    writeFileSync(join(repoDir, "README.md"), "hello\n");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "initial");
    git(repoDir, "checkout", "-b", "feature/cold-open");
    writeFileSync(join(repoDir, "work.txt"), "line\n");
    git(repoDir, "add", "work.txt");
    git(repoDir, "commit", "-m", "work");

    const observer = createFileObserver();
    const service = new WorkspaceGitServiceImpl({
      logger: pino({ enabled: false }),
      paseoHome,
      fileObserver: observer,
    });

    startGitCommandMetrics();
    const sub = service.registerWorkspace({ cwd: repoDir }, () => {});
    cleanups.push(async () => {
      sub.unsubscribe();
      await service.dispose();
      await observer.close();
    });

    await waitForGitCommandMetricsIdle({ quietMs: 500, timeoutMs: 10_000 });
    const metrics = stopGitCommandMetrics();

    // Expect only ONE structural refresh:
    // 7 initial refresh spawns (rev-parse, config, status, for-each-ref, rev-list, merge-base, diff)
    // + 1 ls-files for ignored dirs + 1 status --porcelain=v2 coverage probe <= 9 spawns total.
    expect(metrics.commands.filter((c) => c.args[0] === "for-each-ref")).toHaveLength(1);
    expect(metrics.commands.filter((c) => c.args[0] === "config")).toHaveLength(1);
    expect(metrics.commands.filter((c) => c.args[0] === "rev-parse")).toHaveLength(1);
    expect(metrics.commands.filter((c) => c.args[0] === "status").length).toBeLessThanOrEqual(2);
    expect(metrics.commands.length).toBeLessThanOrEqual(9);
  }, 20_000);

  it("handles unborn, detached/mid-rebase, ambiguous branch+tag, local/gone upstream, and legacy bare baseRef", async () => {
    // 1. Unborn repository
    const unbornDir = join(tempDir, "unborn");
    mkdirSync(unbornDir, { recursive: true });
    git(unbornDir, "init", "-b", "main");
    const unbornStatus = await getCheckoutStatus(unbornDir, { paseoHome });
    expect(unbornStatus).toMatchObject({
      isGit: true,
      currentBranch: null,
      isDirty: false,
      upstreamState: "none",
    });

    // 2. Ambiguous branch + tag (`release` branch ahead of `release` tag)
    const { repoDir } = initTrackedRepo(tempDir, "edge-repo");
    git(repoDir, "checkout", "-b", "release");
    writeFileSync(join(repoDir, "r1.txt"), "r1\n");
    git(repoDir, "add", "r1.txt");
    git(repoDir, "commit", "-m", "r1");
    git(repoDir, "tag", "release");
    writeFileSync(join(repoDir, "r2.txt"), "r2\n");
    git(repoDir, "add", "r2.txt");
    git(repoDir, "commit", "-m", "r2");

    startGitCommandMetrics();
    const ambiguousStatus = await getCheckoutStatus(repoDir, { paseoHome });
    const ambiguousMetrics = stopGitCommandMetrics();
    expect(ambiguousStatus).toMatchObject({
      isGit: true,
      currentBranch: "release",
      aheadBehind: { ahead: 2, behind: 0 },
    });
    expect(ambiguousMetrics.commands.filter((c) => c.args[0] === "symbolic-ref")).toHaveLength(0);

    // 2b. Branch literally named `refs/heads/main` must compare `refs/heads/refs/heads/main`, not `refs/heads/main`
    git(repoDir, "checkout", "-b", "refs/heads/main", "main");
    writeFileSync(join(repoDir, "literal-prefix.txt"), "lp1\n");
    git(repoDir, "add", "literal-prefix.txt");
    git(repoDir, "commit", "-m", "literal prefix branch commit");
    const literalPrefixStatus = await getCheckoutStatus(repoDir, { paseoHome });
    expect(literalPrefixStatus).toMatchObject({
      isGit: true,
      currentBranch: "refs/heads/main",
      aheadBehind: { ahead: 1, behind: 0 },
    });
    git(repoDir, "checkout", "main");
    git(repoDir, "branch", "-D", "refs/heads/main");

    // 3. Local upstream (`remote = .`), including when `status.aheadBehind=false` is configured
    git(repoDir, "checkout", "-b", "local-tracked", "--track", "refs/heads/main");
    git(repoDir, "config", "status.aheadBehind", "false");
    writeFileSync(join(repoDir, "lt.txt"), "lt\n");
    git(repoDir, "add", "lt.txt");
    git(repoDir, "commit", "-m", "lt");
    const localUpstreamStatus = await getCheckoutStatus(repoDir, { paseoHome });
    expect(localUpstreamStatus).toMatchObject({
      isGit: true,
      currentBranch: "local-tracked",
      upstreamState: "tracked",
      upstreamRef: "refs/heads/main",
      aheadOfOrigin: 1,
      behindOfOrigin: 0,
    });
    git(repoDir, "config", "--unset", "status.aheadBehind");

    // 4. Detached HEAD + mid-rebase (`rebase-merge/head-name` read without `rev-parse --git-path`)
    git(repoDir, "checkout", "--detach", "HEAD");
    const rebaseMergeDir = join(repoDir, ".git", "rebase-merge");
    mkdirSync(rebaseMergeDir, { recursive: true });
    writeFileSync(join(rebaseMergeDir, "head-name"), "refs/heads/local-tracked\n");

    startGitCommandMetrics();
    const rebaseStatus = await getCheckoutStatus(repoDir, { paseoHome });
    const rebaseMetrics = stopGitCommandMetrics();
    expect(rebaseStatus).toMatchObject({
      isGit: true,
      currentBranch: "local-tracked",
      upstreamState: "tracked",
      upstreamRef: "refs/heads/main",
    });
    expect(
      rebaseMetrics.commands.filter(
        (c) => c.args[0] === "rev-parse" && c.args.includes("--git-path"),
      ),
    ).toHaveLength(0);
    rmSync(rebaseMergeDir, { recursive: true, force: true });

    // 5. Legacy bare `baseRef` ("main") resolves with 0 show-ref spawns
    const legacyWt = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "legacy-bare",
      source: { kind: "branch-off", baseBranch: "main", branchName: "feature/legacy-bare" },
      paseoHome,
    });
    await writePaseoWorktreeMetadata(legacyWt.worktreePath, { baseRefName: "main" });

    startGitCommandMetrics();
    const legacyStatus = await getCheckoutStatus(legacyWt.worktreePath, { paseoHome });
    const legacyMetrics = stopGitCommandMetrics();
    expect(legacyStatus).toMatchObject({
      isGit: true,
      isPaseoOwnedWorktree: true,
      baseRef: "main",
      comparisonBaseRef: "refs/remotes/origin/main",
    });
    expect(legacyMetrics.commands.filter((c) => c.args[0] === "show-ref")).toHaveLength(0);
    expect(legacyMetrics.commands.filter((c) => c.args[0] === "for-each-ref")).toHaveLength(1);
  });

  it("recognizes default-layout worktrees without git worktree list while resolving nested plugin worktrees to their own root", async () => {
    const { repoDir } = initTrackedRepo(tempDir, "ownership-repo");
    const defaultWt = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "default-layout",
      source: { kind: "branch-off", baseBranch: "main", branchName: "feature/default-layout" },
      paseoHome,
    });

    // Default `<worktreesRoot>/<hash>/<slug>` resolves by path shape with 0 `git worktree list` spawns.
    startGitCommandMetrics();
    const ownedDefault = await isPaseoOwnedWorktreeCwd(defaultWt.worktreePath, { paseoHome });
    const defaultMetrics = stopGitCommandMetrics();
    expect(ownedDefault).toMatchObject({
      allowed: true,
      worktreePath: defaultWt.worktreePath,
    });
    expect(defaultMetrics.commands.filter((c) => c.args[0] === "worktree")).toHaveLength(0);

    // A registered plugin worktree nested deeper beneath `<worktreesRoot>/<hash>/<slug>/...`
    // must still be recognized as owned without collapsing onto the outer path-shape directory.
    const nestedDir = join(paseoHome, "worktrees", "plugin-vendor", "nested", "topic");
    mkdirSync(join(paseoHome, "worktrees", "plugin-vendor", "nested"), { recursive: true });
    git(repoDir, "worktree", "add", "-b", "feature/nested-plugin", nestedDir, "main");
    await writePaseoWorktreeMetadata(nestedDir, { baseRefName: "refs/remotes/origin/main" });
    mkdirSync(join(nestedDir, "sub"), { recursive: true });

    expect(await isPaseoOwnedWorktreeCwd(nestedDir, { paseoHome })).toMatchObject({
      allowed: true,
      worktreePath: nestedDir,
    });
    expect(await isPaseoOwnedWorktreeCwd(join(nestedDir, "sub"), { paseoHome })).toMatchObject({
      allowed: true,
      worktreePath: nestedDir,
    });
  });

  it("passes remoteUrl from WorkspaceGitService into GitHubService with 0 git config remote.origin.url spawns", async () => {
    const { repoDir, headSha } = initGitHubRepo({
      tempDir,
      name: "github-passthrough-repo",
      branch: "feature/merged-pr",
      remoteUrl: "https://github.com/acme/widgets.git",
    });
    const fakeGh = createFakeGitHubRunner({
      owner: "acme",
      name: "widgets",
      prNumber: 42,
      branch: "feature/merged-pr",
      headSha,
    });
    const githubService = createGitHubService({
      resolveGhPath: async () => "/usr/bin/gh",
      runner: fakeGh.runner,
    });
    const service = new WorkspaceGitServiceImpl({
      paseoHome,
      logger: pino({ level: "silent" }),
      deps: {
        forgeOverrides: { github: githubService },
      },
    });
    cleanups.push(() => service.dispose());

    snapshotGitCommandRuntimeMetrics();
    startGitCommandMetrics();
    const snapshot = await service.getSnapshot(repoDir, {
      force: true,
      reason: "test-forge-passthrough",
      includeForge: true,
    });
    await fakeGh.referenceLookupDone;
    await service.dispose();
    const metrics = stopGitCommandMetrics();
    const runtimeMetrics = snapshotGitCommandRuntimeMetrics();

    expect(snapshot.forge.authState).toBe("authenticated");
    expect(snapshot.forge.pullRequest?.number).toBe(42);
    expect(fakeGh.calls.some((args) => args[0] === "repo" && args[1] === "view")).toBe(true);
    expect(
      metrics.submissions.filter(
        (cmd) =>
          cmd.provenance === "forge:github-origin-url" ||
          (cmd.args[0] === "config" && cmd.args.includes("remote.origin.url")),
      ),
    ).toEqual([]);
    expect(metrics.submissions.filter((cmd) => cmd.provenance === "unattributed")).toEqual([]);
    expect(
      runtimeMetrics.provenanceTop.find(([label]) => label === "unattributed"),
    ).toBeUndefined();
  });

  it("shares origin URL resolution in standalone GitHubService, keeps github.com cached past 60s, and re-reads on forced standalone check", async () => {
    const { repoDir, headSha } = initGitHubRepo({
      tempDir,
      name: "github-standalone-repo",
      branch: "feature/standalone",
      remoteUrl: "https://github.com/acme/standalone.git",
    });
    const fakeGh = createFakeGitHubRunner({
      owner: "acme",
      name: "standalone",
      prNumber: 7,
      branch: "feature/standalone",
      headSha,
    });
    let nowMs = 1_000;
    const githubService = createGitHubService({
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => nowMs,
      runner: fakeGh.runner,
    });
    cleanups.push(() => githubService.dispose?.());

    snapshotGitCommandRuntimeMetrics();
    startGitCommandMetrics();
    await expect(githubService.isAuthenticated({ cwd: repoDir })).resolves.toBe(true);
    await expect(githubService.getReferenceRepository?.({ cwd: repoDir })).resolves.toBeNull();
    const prStatus = await githubService.getCurrentPullRequestStatus({
      cwd: repoDir,
      headRef: "feature/standalone",
      headSha,
    });
    expect(prStatus?.number).toBe(7);

    // Advance past both auth TTL (30s) and REPO_HOST_NULL_TTL_MS (60s):
    // authoritative github.com host must stay cached without re-spawning git config.
    nowMs += 65_000;
    await expect(githubService.isAuthenticated({ cwd: repoDir })).resolves.toBe(true);

    const steadyMetrics = stopGitCommandMetrics();
    const steadyRuntimeMetrics = snapshotGitCommandRuntimeMetrics();
    const originConfigSpawns = steadyMetrics.submissions.filter(
      (cmd) => cmd.args[0] === "config" && cmd.provenance === "forge:github-origin-url",
    );
    expect(originConfigSpawns).toHaveLength(1);
    expect(steadyMetrics.submissions.filter((cmd) => cmd.provenance === "unattributed")).toEqual(
      [],
    );
    expect(
      steadyRuntimeMetrics.provenanceTop.find(([label]) => label === "unattributed"),
    ).toBeUndefined();

    // A linked sibling worktree reuses the shared commonDir GitConfigSnapshot with 0 git config spawns.
    const siblingWt = join(tempDir, "github-standalone-sibling");
    git(repoDir, "worktree", "add", "-b", "feature/sibling", siblingWt, "main");
    startGitCommandMetrics();
    await expect(githubService.isAuthenticated({ cwd: siblingWt })).resolves.toBe(true);
    const siblingMetrics = stopGitCommandMetrics();
    expect(siblingMetrics.submissions.filter((cmd) => cmd.args[0] === "config")).toEqual([]);

    // A forced standalone read without remoteUrl re-reads Git so `git remote set-url` is noticed.
    git(repoDir, "remote", "set-url", "origin", "https://github.com/acme/renamed.git");
    startGitCommandMetrics();
    await expect(
      githubService.getReferenceRepository?.({
        cwd: repoDir,
        force: true,
        reason: "after-remote-change",
      }),
    ).resolves.toBeNull();
    const forcedMetrics = stopGitCommandMetrics();
    expect(
      forcedMetrics.submissions.filter(
        (cmd) => cmd.args[0] === "config" && cmd.provenance === "forge:github-origin-url",
      ),
    ).toHaveLength(1);
    expect(fakeGh.calls).toContainEqual([
      "repo",
      "view",
      "acme/renamed",
      "--json",
      "owner,name,parent,defaultBranchRef",
    ]);
  });

  it("attributes every Git spawn during registerWorkspace, getCheckout, and loadIgnoredDirs with 0 unattributed commands", async () => {
    const { repoDir } = initTrackedRepo(tempDir, "attribution-repo");
    const { repoDir: identityRepoDir } = initTrackedRepo(tempDir, "attribution-identity-repo");
    writeFileSync(join(repoDir, ".gitignore"), "ignored-dir/\n");
    mkdirSync(join(repoDir, "ignored-dir"), { recursive: true });
    writeFileSync(join(repoDir, "ignored-dir", "junk.txt"), "x\n");
    git(repoDir, "add", ".gitignore");
    git(repoDir, "commit", "-m", "add gitignore");

    const service = new WorkspaceGitServiceImpl({
      paseoHome,
      logger: pino({ level: "silent" }),
    });
    cleanups.push(() => service.dispose());

    snapshotGitCommandRuntimeMetrics();
    startGitCommandMetrics();

    const checkout = await service.getCheckout(repoDir);
    expect(checkout.isGit).toBe(true);
    const repoRoot = await service.resolveRepoRoot(identityRepoDir);
    expect(realpathSync.native(repoRoot)).toBe(identityRepoDir);

    await registerAndAwaitGitSnapshot(service, repoDir, cleanups);
    await waitForObservationReady(service, 1);
    await service.dispose();

    const metrics = stopGitCommandMetrics();
    const runtimeMetrics = snapshotGitCommandRuntimeMetrics();

    expect(metrics.submitted).toBeGreaterThan(0);
    expect(metrics.submissions.filter((cmd) => cmd.provenance === "unattributed")).toEqual([]);
    expect(
      runtimeMetrics.provenanceTop.find(([label]) => label === "unattributed"),
    ).toBeUndefined();
    expect(metrics.submissions.some((cmd) => cmd.provenance === "workspace-refresh:initial")).toBe(
      true,
    );
    expect(
      metrics.submissions.some((cmd) => cmd.provenance === "workspace-observation:ignored-dirs"),
    ).toBe(true);
    expect(metrics.submissions.some((cmd) => cmd.provenance === "checkout-read")).toBe(true);
    expect(metrics.submissions.some((cmd) => cmd.provenance === "checkout-identity")).toBe(true);
  });

  it("keeps initial refresh as the sole facts owner across saturated concurrent registerWorkspace calls", async () => {
    const repoDirs = Array.from(
      { length: 6 },
      (_, index) => initTrackedRepo(tempDir, `saturated-repo-${index}`).repoDir,
    );
    const service = new WorkspaceGitServiceImpl({
      paseoHome,
      logger: pino({ level: "silent" }),
    });
    cleanups.push(() => service.dispose());

    snapshotGitCommandRuntimeMetrics();
    startGitCommandMetrics();
    await Promise.all(repoDirs.map((dir) => registerAndAwaitGitSnapshot(service, dir, cleanups)));
    await waitForObservationReady(service, repoDirs.length);
    await service.dispose();

    const metrics = stopGitCommandMetrics();
    const runtimeMetrics = snapshotGitCommandRuntimeMetrics();

    expect(metrics.submissions.filter((cmd) => cmd.provenance === "unattributed")).toEqual([]);
    expect(
      metrics.submissions.filter((cmd) => cmd.provenance === "workspace-observation:facts"),
    ).toEqual([]);
    expect(
      runtimeMetrics.provenanceTop.find(([label]) => label === "unattributed"),
    ).toBeUndefined();
    expect(
      metrics.submissions.filter(
        (cmd) => cmd.args[0] === "for-each-ref" && cmd.provenance === "workspace-refresh:initial",
      ),
    ).toHaveLength(repoDirs.length);
  }, 20_000);

  it("cuts cold getCheckoutIdentity to 1 rev-parse and warm getCheckoutIdentity + getCheckoutSnapshotFacts to 0 rev-parse spawns", async () => {
    const { repoDir } = initTrackedRepo(tempDir, "phase2-revparse-budget");
    const metadataReader = createGitMetadataReader({ paseoHome });

    // Cold getCheckoutIdentity: 1 rev-parse (topology), 0 rev-parse --abbrev-ref HEAD.
    startGitCommandMetrics();
    const coldIdentity = await getCheckoutIdentity(repoDir, { paseoHome, metadataReader });
    const coldMetrics = stopGitCommandMetrics();

    expect(coldIdentity).toMatchObject({
      isGit: true,
      currentBranch: "main",
      remoteUrl: join(tempDir, "phase2-revparse-budget-remote.git"),
    });
    expect(coldMetrics.commands.filter((c) => c.args[0] === "rev-parse")).toHaveLength(1);
    expect(coldMetrics.commands.filter((c) => c.args.includes("--abbrev-ref"))).toHaveLength(0);
    expect(coldMetrics.commands.length).toBeLessThanOrEqual(2);

    // Warm getCheckoutIdentity after a branch switch: 0 rev-parse spawns, fresh branch read from .git/HEAD.
    git(repoDir, "checkout", "-b", "feature/zero-rev-parse");
    startGitCommandMetrics();
    const warmIdentity = await getCheckoutIdentity(repoDir, { paseoHome, metadataReader });
    const warmIdentityMetrics = stopGitCommandMetrics();

    expect(warmIdentity).toMatchObject({
      isGit: true,
      currentBranch: "feature/zero-rev-parse",
    });
    expect(warmIdentityMetrics.commands.filter((c) => c.args[0] === "rev-parse")).toHaveLength(0);

    // Warm getCheckoutSnapshotFacts reuses cached topology: 0 rev-parse spawns (and 0 symbolic-ref on structure-only).
    startGitCommandMetrics();
    const warmFacts = await getCheckoutSnapshotFacts(repoDir, {
      paseoHome,
      metadataReader,
      preservedWorktreeDirty: false,
    });
    const warmFactsMetrics = stopGitCommandMetrics();

    expect(warmFacts).toMatchObject({
      isGit: true,
      currentBranch: "feature/zero-rev-parse",
    });
    expect(warmFactsMetrics.commands.filter((c) => c.args[0] === "rev-parse")).toHaveLength(0);
    expect(warmFactsMetrics.commands.filter((c) => c.args[0] === "symbolic-ref")).toHaveLength(0);

    // End-to-end WorkspaceGitService: getCheckout warms topology, so subsequent getSnapshot runs 0 rev-parse spawns.
    const service = new WorkspaceGitServiceImpl({
      paseoHome,
      logger: pino({ level: "silent" }),
    });
    cleanups.push(() => service.dispose());

    startGitCommandMetrics();
    const checkout = await service.getCheckout(repoDir);
    const checkoutMetrics = stopGitCommandMetrics();
    expect(checkout).toMatchObject({ isGit: true, currentBranch: "feature/zero-rev-parse" });
    expect(checkoutMetrics.commands.filter((c) => c.args[0] === "rev-parse")).toHaveLength(1);

    startGitCommandMetrics();
    const snapshot = await service.getSnapshot(repoDir, {
      force: true,
      reason: "test-warm-topology",
      includeForge: false,
    });
    const snapshotMetrics = stopGitCommandMetrics();
    expect(snapshot.git).toMatchObject({ isGit: true, currentBranch: "feature/zero-rev-parse" });
    expect(snapshotMetrics.commands.filter((c) => c.args[0] === "rev-parse")).toHaveLength(0);
    expect(snapshotMetrics.submissions.filter((c) => c.provenance === "unattributed")).toEqual([]);
  });

  it("shares config and refs across 5 linked worktrees on cold start (config <= 1, for-each-ref <= 1, remote === 0, unattributed === 0)", async () => {
    const { repoDir } = initTrackedRepo(tempDir, "phase3-5wt-cold");
    const worktreePaths: string[] = [];
    for (let index = 1; index <= 5; index += 1) {
      const created = await createWorktree({
        cwd: repoDir,
        worktreeSlug: `wt-${index}`,
        source: { kind: "branch-off", baseBranch: "main", branchName: `feature/p3-${index}` },
        paseoHome,
      });
      writeFileSync(join(created.worktreePath, `wt-${index}.txt`), `change ${index}\n`);
      git(created.worktreePath, "add", `wt-${index}.txt`);
      git(created.worktreePath, "commit", "-m", `commit ${index}`);
      worktreePaths.push(created.worktreePath);
    }
    // Remove paseo/worktree.json from worktree 1 to exercise the legacy-worktree default-branch path
    // in getCheckoutIdentity and verify 0 `git remote` spawns.
    const legacyGitDir = git(worktreePaths[0]!, "rev-parse", "--absolute-git-dir").trim();
    unlinkSync(join(legacyGitDir, "paseo", "worktree.json"));

    const service = new WorkspaceGitServiceImpl({
      paseoHome,
      logger: pino({ level: "silent" }),
    });
    cleanups.push(() => service.dispose());

    snapshotGitCommandRuntimeMetrics();
    startGitCommandMetrics();
    // Simulate cold reconciliation identities followed by concurrent snapshot hydration across all 5 worktrees.
    const checkouts = await Promise.all(worktreePaths.map((wt) => service.getCheckout(wt)));
    const snapshots = await Promise.all(
      worktreePaths.map((wt) =>
        service.getSnapshot(wt, {
          force: true,
          reason: "test-5wt-cold-start",
          includeForge: false,
        }),
      ),
    );
    const coldMetrics = stopGitCommandMetrics();
    const runtimeMetrics = snapshotGitCommandRuntimeMetrics();

    for (let index = 0; index < worktreePaths.length; index += 1) {
      expect(checkouts[index]).toMatchObject({
        isGit: true,
        isPaseoOwnedWorktree: true,
        currentBranch: `feature/p3-${index + 1}`,
      });
      expect(snapshots[index]?.git).toMatchObject({
        isGit: true,
        isPaseoOwnedWorktree: true,
        currentBranch: `feature/p3-${index + 1}`,
        aheadBehind: { ahead: 1, behind: 0 },
      });
    }

    expect(coldMetrics.commands.filter((c) => c.args[0] === "config").length).toBeLessThanOrEqual(
      1,
    );
    expect(
      coldMetrics.commands.filter((c) => c.args[0] === "for-each-ref").length,
    ).toBeLessThanOrEqual(1);
    expect(coldMetrics.commands.filter((c) => c.args[0] === "remote")).toHaveLength(0);
    expect(coldMetrics.submissions.filter((c) => c.provenance === "unattributed")).toEqual([]);
    expect(
      runtimeMetrics.provenanceTop.find(([label]) => label === "unattributed"),
    ).toBeUndefined();
  }, 20_000);

  it("runs warm 5-worktree WorkspaceReconciliationService pass with 0 git spawns", async () => {
    const { repoDir } = initTrackedRepo(tempDir, "phase3-reconcile");
    const worktreePaths: string[] = [];
    for (let index = 1; index <= 5; index += 1) {
      const created = await createWorktree({
        cwd: repoDir,
        worktreeSlug: `rec-${index}`,
        source: { kind: "branch-off", baseBranch: "main", branchName: `feature/rec-${index}` },
        paseoHome,
      });
      worktreePaths.push(created.worktreePath);
    }
    // Include one legacy worktree without paseo/worktree.json so reconciliation exercises refs lookup too.
    const legacyRecGitDir = git(worktreePaths[0]!, "rev-parse", "--absolute-git-dir").trim();
    unlinkSync(join(legacyRecGitDir, "paseo", "worktree.json"));

    const service = new WorkspaceGitServiceImpl({
      paseoHome,
      logger: pino({ level: "silent" }),
    });
    cleanups.push(() => service.dispose());

    const { projectRegistry, workspaceRegistry } = createTestRegistries();
    const nowIso = "2026-01-01T00:00:00.000Z";
    const project = createPersistedProjectRecord({
      projectId: "prj_reconcile",
      rootPath: repoDir,
      kind: "git",
      displayName: "phase3-reconcile",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    await projectRegistry.upsert(project);
    for (let index = 0; index < worktreePaths.length; index += 1) {
      await workspaceRegistry.upsert(
        createPersistedWorkspaceRecord({
          workspaceId: `wks_rec_${index + 1}`,
          projectId: project.projectId,
          cwd: worktreePaths[index]!,
          kind: "worktree",
          displayName: `rec-${index + 1}`,
          branch: `feature/rec-${index + 1}`,
          worktreeRoot: worktreePaths[index]!,
          mainRepoRoot: repoDir,
          isPaseoOwnedWorktree: true,
          baseBranch: "main",
          createdAt: nowIso,
          updatedAt: nowIso,
        }),
      );
    }

    const reconciliation = new WorkspaceReconciliationService({
      paseoHome,
      projectRegistry,
      workspaceRegistry,
      workspaceGitService: service,
      logger: pino({ level: "silent" }),
    });
    cleanups.push(() => reconciliation.dispose());

    // First (cold) pass populates topology, config, and refs caches.
    await reconciliation.reconcileNow();

    // Second (warm) pass across all 5 worktrees + project root must spawn 0 git subprocesses.
    startGitCommandMetrics();
    await reconciliation.reconcileNow();
    const warmMetrics = stopGitCommandMetrics();
    expect(warmMetrics.commands).toEqual([]);
  }, 20_000);

  it("short-circuits rev-list, merge-base, and diff --shortstat on a clean checkout at base (headOid === comparisonBaseOid)", async () => {
    const { repoDir } = initTrackedRepo(tempDir, "phase4-clean-at-base");
    const created = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "clean-at-base",
      source: { kind: "branch-off", baseBranch: "main", branchName: "feature/clean-at-base" },
      paseoHome,
    });
    const metadataReader = createGitMetadataReader({ paseoHome });

    // Warm topology/config/refs via primary checkout first so sibling worktree starts warm.
    await getCheckoutSnapshotFacts(repoDir, { paseoHome, metadataReader });

    startGitCommandMetrics();
    const facts = await getCheckoutSnapshotFacts(created.worktreePath, {
      paseoHome,
      metadataReader,
    });
    const status = await getCheckoutStatus(created.worktreePath, {
      paseoHome,
      metadataReader,
      facts,
    });
    const shortstat = await getCheckoutShortstat(
      created.worktreePath,
      { paseoHome, metadataReader, facts },
      {
        force: true,
        isDirty: status.isGit ? status.isDirty : undefined,
        hasUntracked: facts.isGit ? facts.worktreeStatus?.hasUntracked : undefined,
      },
    );
    const cleanAtBaseMetrics = stopGitCommandMetrics();

    expect(status).toMatchObject({
      isGit: true,
      currentBranch: "feature/clean-at-base",
      isDirty: false,
      aheadBehind: { ahead: 0, behind: 0 },
    });
    expect(shortstat).toBeNull();
    expect(cleanAtBaseMetrics.commands.filter((c) => c.args[0] === "rev-list")).toHaveLength(0);
    expect(cleanAtBaseMetrics.commands.filter((c) => c.args[0] === "merge-base")).toHaveLength(0);
    expect(cleanAtBaseMetrics.commands.filter((c) => c.args[0] === "diff")).toHaveLength(0);
    expect(cleanAtBaseMetrics.commands.filter((c) => c.args[0] === "ls-files")).toHaveLength(0);

    // Editing a tracked file on the same-OID branch must still run diff --shortstat and report exact additions/deletions.
    writeFileSync(join(created.worktreePath, "README.md"), "edited\nline2\n");
    startGitCommandMetrics();
    const dirtyWorktree = await getCheckoutWorktreeState(created.worktreePath, {
      paseoHome,
      metadataReader,
      facts,
    });
    const dirtyMetrics = stopGitCommandMetrics();
    expect(dirtyWorktree).toEqual({ isDirty: true, diffStat: { additions: 2, deletions: 1 } });
    expect(dirtyMetrics.commands.filter((c) => c.args[0] === "merge-base")).toHaveLength(0);
    expect(dirtyMetrics.commands.filter((c) => c.args[0] === "ls-files")).toHaveLength(0);
    expect(dirtyMetrics.commands.length).toBeLessThanOrEqual(2);
  });

  it("reuses mergeBaseOid on warm working-tree edits (<= 2 spawns tracked-only, <= 3 with untracked)", async () => {
    const { repoDir } = initTrackedRepo(tempDir, "phase4-worktree-edit");
    git(repoDir, "checkout", "-b", "feature/diverged-edit");
    writeFileSync(join(repoDir, "committed.txt"), "c1\nc2\n");
    git(repoDir, "add", "committed.txt");
    git(repoDir, "commit", "-m", "committed feature");

    const metadataReader = createGitMetadataReader({ paseoHome });
    const facts = await getCheckoutSnapshotFacts(repoDir, { paseoHome, metadataReader });
    let resolvedMergeBase: KnownMergeBase | null = null;
    await getCheckoutShortstat(
      repoDir,
      {
        paseoHome,
        metadataReader,
        facts,
        onMergeBaseResolved: (resolved) => {
          resolvedMergeBase = resolved;
        },
      },
      {
        force: true,
        isDirty: false,
        hasUntracked: false,
      },
    );
    expect(resolvedMergeBase).not.toBeNull();

    // Warm tracked-only edit: 0 merge-base, 0 ls-files, <= 2 spawns (`status` + `diff`).
    writeFileSync(join(repoDir, "committed.txt"), "c1\nc2\nc3\n");
    startGitCommandMetrics();
    const trackedEdit = await getCheckoutWorktreeState(repoDir, {
      paseoHome,
      metadataReader,
      facts,
      knownMergeBase: resolvedMergeBase,
    });
    const trackedMetrics = stopGitCommandMetrics();
    expect(trackedEdit).toEqual({ isDirty: true, diffStat: { additions: 3, deletions: 0 } });
    expect(trackedMetrics.commands.filter((c) => c.args[0] === "merge-base")).toHaveLength(0);
    expect(trackedMetrics.commands.filter((c) => c.args[0] === "ls-files")).toHaveLength(0);
    expect(trackedMetrics.commands.length).toBeLessThanOrEqual(2);

    // Warm edit with untracked file: 0 merge-base, <= 3 spawns (`status` + `diff` + `ls-files`).
    writeFileSync(join(repoDir, "untracked.txt"), "u1\nu2\n");
    startGitCommandMetrics();
    const untrackedEdit = await getCheckoutWorktreeState(repoDir, {
      paseoHome,
      metadataReader,
      facts,
      knownMergeBase: resolvedMergeBase,
    });
    const untrackedMetrics = stopGitCommandMetrics();
    expect(untrackedEdit).toEqual({ isDirty: true, diffStat: { additions: 5, deletions: 0 } });
    expect(untrackedMetrics.commands.filter((c) => c.args[0] === "merge-base")).toHaveLength(0);
    expect(untrackedMetrics.commands.filter((c) => c.args[0] === "ls-files")).toHaveLength(1);
    expect(untrackedMetrics.commands.length).toBeLessThanOrEqual(3);

    // Without metadataReader, a matching knownMergeBase still avoids git merge-base,
    // while a stale knownMergeBase whose headOid does not match current facts is rejected.
    startGitCommandMetrics();
    const standaloneMatched = await getCheckoutWorktreeState(repoDir, {
      paseoHome,
      facts,
      knownMergeBase: resolvedMergeBase,
    });
    const standaloneMatchedMetrics = stopGitCommandMetrics();
    expect(standaloneMatched).toEqual({ isDirty: true, diffStat: { additions: 5, deletions: 0 } });
    expect(
      standaloneMatchedMetrics.commands.filter((c) => c.args[0] === "merge-base"),
    ).toHaveLength(0);

    const mismatchedMergeBase: KnownMergeBase = {
      ...resolvedMergeBase!,
      headOid: "0".repeat(40),
    };
    startGitCommandMetrics();
    const recomputed = await getCheckoutWorktreeState(repoDir, {
      paseoHome,
      facts,
      knownMergeBase: mismatchedMergeBase,
    });
    const recomputedMetrics = stopGitCommandMetrics();
    expect(recomputed).toEqual({ isDirty: true, diffStat: { additions: 5, deletions: 0 } });
    expect(recomputedMetrics.commands.filter((c) => c.args[0] === "merge-base")).toHaveLength(1);
  });

  it("does not skip diff --shortstat in getCheckoutWorktreeState when HEAD commits race ahead of stale facts", async () => {
    const { repoDir } = initTrackedRepo(tempDir, "phase4-head-race");
    const metadataReader = createGitMetadataReader({ paseoHome });

    // Clean checkout at base: HEAD === origin/main.
    const staleFacts = await getCheckoutSnapshotFacts(repoDir, { paseoHome, metadataReader });
    expect(staleFacts.isGit).toBe(true);
    if (!staleFacts.isGit) {
      throw new Error("expected git facts");
    }

    // Commit a new file locally before staleFacts has been refreshed by the ref watcher.
    writeFileSync(join(repoDir, "raced-commit.txt"), "r1\nr2\nr3\n");
    git(repoDir, "add", "raced-commit.txt");
    git(repoDir, "commit", "-m", "raced commit");

    // Working tree is clean now, but `# branch.oid` differs from `staleFacts.headSha`,
    // so getCheckoutWorktreeState must still run `diff --shortstat` and count the commit.
    const state = await getCheckoutWorktreeState(repoDir, {
      paseoHome,
      metadataReader,
      facts: staleFacts,
    });
    expect(state).toEqual({
      isDirty: false,
      diffStat: { additions: 3, deletions: 0 },
    });
  });

  it.skipIf(!SUPPORTS_FETCH_PORCELAIN)(
    "cuts warm no-op background fetch to 1 spawn and origin/main FF narrow refresh to <= 2 spawns per worktree in WorkspaceGitService",
    async () => {
      const { repoDir, remoteDir } = initTrackedRepo(tempDir, "phase4-bg-fetch");
      // Real cloned repos already have `refs/remotes/origin/HEAD`; set it before starting observation
      // so the initial cold fetch warms `knownRefs` without creating `origin/HEAD` mid-test.
      git(repoDir, "remote", "set-head", "origin", "main");
      const wt = await createWorktree({
        cwd: repoDir,
        worktreeSlug: "ff-feature",
        source: { kind: "branch-off", baseBranch: "main", branchName: "feature/ff-feature" },
        paseoHome,
      });
      writeFileSync(join(wt.worktreePath, "feat.txt"), "f1\nf2\n");
      git(wt.worktreePath, "add", "feat.txt");
      git(wt.worktreePath, "commit", "-m", "feature work");

      let scheduledFetchCallback: (() => void) | null = null;
      const observer = createFileObserver();
      const service = new WorkspaceGitServiceImpl({
        paseoHome,
        logger: pino({ level: "silent" }),
        fileObserver: observer,
        deps: {
          scheduleRepoFetch: (callback) => {
            scheduledFetchCallback = callback;
            return setTimeout(() => {}, 60 * 60 * 1000);
          },
        },
      });
      cleanups.push(async () => {
        await service.dispose();
        await observer.close();
      });

      const triggerScheduledFetch = async (): Promise<void> => {
        await vi.waitFor(
          () => {
            expect(scheduledFetchCallback).not.toBeNull();
            expect(service.getMetrics().fetchInFlightCount).toBe(0);
          },
          { timeout: 10_000, interval: 10 },
        );
        const runFetch = scheduledFetchCallback!;
        scheduledFetchCallback = null;
        runFetch();
        await vi.waitFor(
          () => {
            expect(scheduledFetchCallback).not.toBeNull();
            expect(service.getMetrics().fetchInFlightCount).toBe(0);
            expect(service.getMetrics().workspaceRefreshInFlightCount).toBe(0);
            expect(service.getMetrics().workspaceRefreshQueuedCount).toBe(0);
          },
          { timeout: 10_000, interval: 10 },
        );
      };

      let latestEmittedGit: {
        isGit: boolean;
        currentBranch?: string | null;
        aheadBehind?: { ahead: number; behind: number } | null;
        diffStat?: { additions: number; deletions: number } | null;
      } | null = null;
      const subscription = service.registerWorkspace({ cwd: wt.worktreePath }, (snapshot) => {
        if (snapshot.git.isGit) {
          latestEmittedGit = snapshot.git;
        }
      });
      cleanups.push(() => subscription.unsubscribe());
      await vi.waitFor(() => expect(latestEmittedGit?.isGit).toBe(true), {
        timeout: 10_000,
        interval: 10,
      });
      await waitForObservationReady(service, 1);
      await vi.waitFor(() => expect(scheduledFetchCallback).not.toBeNull(), {
        timeout: 10_000,
        interval: 10,
      });

      // 1. Warm no-op background fetch: exactly 1 git spawn (`fetch --dry-run --porcelain`).
      startGitCommandMetrics();
      await triggerScheduledFetch();
      await waitForGitCommandMetricsIdle({ quietMs: 300, timeoutMs: 10_000 });
      const noOpMetrics = stopGitCommandMetrics();

      expect(noOpMetrics.submissions).toHaveLength(1);
      expect(noOpMetrics.submissions[0]?.args).toContain("fetch");
      expect(noOpMetrics.submissions.filter((c) => c.args[0] === "for-each-ref")).toHaveLength(0);
      expect(noOpMetrics.submissions.filter((c) => c.args[0] === "rev-parse")).toHaveLength(0);

      // 2. Push a new commit to remote `main`, then run background fetch:
      //    `origin/main` fast-forwards -> narrow refresh executes <= 2 worktree spawns (no `diff`, no `ls-files`)
      //    and accurately updates aheadBehind while preserving diffStat.
      const remoteClone = join(tempDir, "phase4-remote-pusher");
      git(tempDir, "clone", remoteDir, remoteClone);
      git(remoteClone, "config", "user.email", "test@test.com");
      git(remoteClone, "config", "user.name", "Test");
      writeFileSync(join(remoteClone, "upstream.txt"), "u1\n");
      git(remoteClone, "add", "upstream.txt");
      git(remoteClone, "commit", "-m", "upstream advance");
      git(remoteClone, "push", "origin", "main");

      startGitCommandMetrics();
      await triggerScheduledFetch();
      await vi.waitFor(
        () => {
          expect(latestEmittedGit).toMatchObject({
            isGit: true,
            currentBranch: "feature/ff-feature",
            aheadBehind: { ahead: 1, behind: 1 },
            diffStat: { additions: 2, deletions: 0 },
          });
        },
        { timeout: 10_000, interval: 20 },
      );
      await waitForGitCommandMetricsIdle({ quietMs: 300, timeoutMs: 10_000 });
      const ffMetrics = stopGitCommandMetrics();

      // Narrow worktree refresh commands (everything outside `background-fetch`): <= 2 (`rev-list` + `merge-base`), 0 `diff`, 0 `ls-files`.
      const worktreeRefreshSpawns = ffMetrics.submissions.filter(
        (c) => c.provenance !== "background-fetch",
      );
      expect(worktreeRefreshSpawns.filter((c) => c.args[0] === "diff")).toHaveLength(0);
      expect(worktreeRefreshSpawns.filter((c) => c.args[0] === "ls-files")).toHaveLength(0);
      expect(worktreeRefreshSpawns.length).toBeLessThanOrEqual(2);
      expect(ffMetrics.submissions.filter((c) => c.args[0] === "rev-parse")).toHaveLength(0);

      // 3. Force-push the feature commit onto remote `main` so `mergeBaseOid` DOES change -> diffStat resets to null!
      git(wt.worktreePath, "push", "--force", "origin", "HEAD:main");
      await triggerScheduledFetch();
      await vi.waitFor(
        () => {
          expect(latestEmittedGit).toMatchObject({
            isGit: true,
            aheadBehind: { ahead: 0, behind: 0 },
            diffStat: null,
          });
        },
        { timeout: 10_000, interval: 20 },
      );
    },
    20_000,
  );
});
