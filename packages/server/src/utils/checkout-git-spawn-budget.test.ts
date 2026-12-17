import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileObserver } from "../server/file-observer/index.js";
import { WorkspaceGitServiceImpl } from "../server/workspace-git-service.js";
import { createGitHubService } from "../services/github-service.js";
import {
  getCheckoutShortstat,
  getCheckoutSnapshotFacts,
  getCheckoutStatus,
  getCheckoutWorktreeState,
} from "./checkout-git.js";
import { withManagedGitDiscoveryCeiling } from "./managed-workspace.js";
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
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), "paseo-git-spawn-metrics-")));
    paseoHome = join(tempDir, "paseo-home");
    mkdirSync(paseoHome, { recursive: true });
  });

  afterEach(async () => {
    stopGitCommandMetrics();
    for (const cleanup of cleanups.splice(0).toReversed()) {
      await cleanup();
    }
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
    const repoDir = join(tempDir, "github-passthrough-repo");
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, "init", "-b", "main");
    git(repoDir, "config", "user.email", "test@test.com");
    git(repoDir, "config", "user.name", "Test");
    writeFileSync(join(repoDir, "README.md"), "initial\n");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "initial");
    git(repoDir, "checkout", "-b", "feature/merged-pr");
    writeFileSync(join(repoDir, "feature.txt"), "change\n");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "feature commit");
    git(repoDir, "remote", "add", "origin", "https://github.com/acme/widgets.git");

    const headSha = git(repoDir, "rev-parse", "HEAD").trim();
    const ghCalls: string[][] = [];
    const githubService = createGitHubService({
      resolveGhPath: async () => "/usr/bin/gh",
      runner: async (args) => {
        ghCalls.push(args);
        if (args[0] === "auth" && args[1] === "status") {
          return { stdout: "Logged in to github.com", stderr: "" };
        }
        if (args[0] === "repo" && args[1] === "view") {
          return {
            stdout: JSON.stringify({
              owner: { login: "acme" },
              name: "widgets",
              parent: null,
              defaultBranchRef: { name: "main" },
            }),
            stderr: "",
          };
        }
        if (args[0] === "pr" && args[1] === "view") {
          return {
            stdout: JSON.stringify({
              number: 42,
              url: "https://github.com/acme/widgets/pull/42",
              title: "Merged PR",
              state: "MERGED",
              baseRefName: "main",
              headRefName: "feature/merged-pr",
              headRefOid: headSha,
              headRepositoryOwner: { login: "acme" },
              mergedAt: "2026-01-01T00:00:00Z",
              isDraft: false,
              mergeable: "UNKNOWN",
              reviewDecision: null,
              statusCheckRollup: [],
            }),
            stderr: "",
          };
        }
        if (args[0] === "pr" && args[1] === "list") {
          return { stdout: "[]", stderr: "" };
        }
        if (args[0] === "api") {
          return {
            stdout: JSON.stringify({ data: { repository: { pullRequest: null } } }),
            stderr: "",
          };
        }
        return { stdout: "{}", stderr: "" };
      },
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
    await waitForGitCommandMetricsIdle({ quietMs: 50, timeoutMs: 5_000 });
    const metrics = stopGitCommandMetrics();
    const runtimeMetrics = snapshotGitCommandRuntimeMetrics();

    expect(snapshot.forge.authState).toBe("authenticated");
    expect(snapshot.forge.pullRequest?.number).toBe(42);
    expect(ghCalls.some((args) => args[0] === "repo" && args[1] === "view")).toBe(true);
    expect(
      metrics.submissions.filter(
        (cmd) => cmd.args[0] === "config" && cmd.args.includes("remote.origin.url"),
      ),
    ).toEqual([]);
    expect(metrics.submissions.filter((cmd) => cmd.provenance === "unattributed")).toEqual([]);
    expect(
      runtimeMetrics.provenanceTop.find(([label]) => label === "unattributed"),
    ).toBeUndefined();
  });

  it("shares origin URL resolution in standalone GitHubService and keeps github.com cached past 60s", async () => {
    const repoDir = join(tempDir, "github-standalone-repo");
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, "init", "-b", "main");
    git(repoDir, "config", "user.email", "test@test.com");
    git(repoDir, "config", "user.name", "Test");
    writeFileSync(join(repoDir, "README.md"), "initial\n");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "initial");
    git(repoDir, "checkout", "-b", "feature/standalone");
    git(repoDir, "remote", "add", "origin", "https://github.com/acme/standalone.git");

    const headSha = git(repoDir, "rev-parse", "HEAD").trim();
    let nowMs = 1_000;
    const githubService = createGitHubService({
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => nowMs,
      runner: async (args) => {
        if (args[0] === "auth" && args[1] === "status") {
          return { stdout: "Logged in to github.com", stderr: "" };
        }
        if (args[0] === "repo" && args[1] === "view") {
          return {
            stdout: JSON.stringify({
              owner: { login: "acme" },
              name: "standalone",
              parent: null,
              defaultBranchRef: { name: "main" },
            }),
            stderr: "",
          };
        }
        if (args[0] === "pr" && args[1] === "view") {
          return {
            stdout: JSON.stringify({
              number: 7,
              url: "https://github.com/acme/standalone/pull/7",
              title: "Merged standalone PR",
              state: "MERGED",
              baseRefName: "main",
              headRefName: "feature/standalone",
              headRefOid: headSha,
              headRepositoryOwner: { login: "acme" },
              mergedAt: "2026-01-01T00:00:00Z",
              isDraft: false,
              mergeable: "UNKNOWN",
              reviewDecision: null,
              statusCheckRollup: [],
            }),
            stderr: "",
          };
        }
        if (args[0] === "pr" && args[1] === "list") {
          return { stdout: "[]", stderr: "" };
        }
        if (args[0] === "api") {
          return {
            stdout: JSON.stringify({ data: { repository: { pullRequest: null } } }),
            stderr: "",
          };
        }
        return { stdout: "{}", stderr: "" };
      },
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

    // Advance past REPO_HOST_NULL_TTL_MS (60s): authoritative github.com host must NOT expire.
    nowMs += 65_000;
    await expect(
      githubService.isAuthenticated({ cwd: repoDir, force: true, reason: "recheck-after-60s" }),
    ).resolves.toBe(true);

    const metrics = stopGitCommandMetrics();
    const runtimeMetrics = snapshotGitCommandRuntimeMetrics();

    const originConfigSpawns = metrics.submissions.filter(
      (cmd) => cmd.args[0] === "config" && cmd.args.includes("remote.origin.url"),
    );
    expect(originConfigSpawns).toHaveLength(1);
    expect(originConfigSpawns[0]?.provenance).toBe("forge:github-origin-url");
    expect(metrics.submissions.filter((cmd) => cmd.provenance === "unattributed")).toEqual([]);
    expect(
      runtimeMetrics.provenanceTop.find(([label]) => label === "unattributed"),
    ).toBeUndefined();
  });

  it("attributes every Git spawn during registerWorkspace, getCheckout, and loadIgnoredDirs with 0 unattributed commands", async () => {
    const { repoDir } = initTrackedRepo(tempDir, "attribution-repo");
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

    // 1. Cold getCheckout without explicit priority + readCheckoutIdentity (resolveRepoRoot)
    const checkout = await service.getCheckout(repoDir);
    expect(checkout.isGit).toBe(true);
    const repoRoot = await service.resolveRepoRoot(repoDir);
    expect(repoRoot).toBe(repoDir);

    // 2. registerWorkspace triggers initial refresh + observation setup + loadIgnoredDirs
    const receivedSnapshot = new Promise<void>((resolveSnapshot) => {
      const sub = service.registerWorkspace({ cwd: repoDir }, (snapshot) => {
        if (snapshot.git.isGit) {
          resolveSnapshot();
        }
      });
      cleanups.push(() => sub.unsubscribe());
    });
    await receivedSnapshot;
    await waitForGitCommandMetricsIdle({ quietMs: 150, timeoutMs: 5_000 });

    const metrics = stopGitCommandMetrics();
    const runtimeMetrics = snapshotGitCommandRuntimeMetrics();

    expect(metrics.submitted).toBeGreaterThan(0);
    expect(metrics.submissions.filter((cmd) => cmd.provenance === "unattributed")).toEqual([]);
    expect(
      runtimeMetrics.provenanceTop.find(([label]) => label === "unattributed"),
    ).toBeUndefined();
    // Initial refresh wins `loadCheckoutFacts` before observation setup, so facts
    // carry `workspace-refresh:initial` rather than an unattributed observation race.
    expect(metrics.submissions.some((cmd) => cmd.provenance === "workspace-refresh:initial")).toBe(
      true,
    );
    expect(
      metrics.submissions.some((cmd) => cmd.provenance === "workspace-observation:ignored-dirs"),
    ).toBe(true);
    expect(metrics.submissions.some((cmd) => cmd.provenance === "checkout-read")).toBe(true);
    expect(metrics.submissions.some((cmd) => cmd.provenance === "checkout-identity")).toBe(true);
  });
});
