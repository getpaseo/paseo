import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileObserver } from "../server/file-observer/index.js";
import { WorkspaceGitServiceImpl } from "../server/workspace-git-service.js";
import {
  getCheckoutShortstat,
  getCheckoutSnapshotFacts,
  getCheckoutStatus,
  getCheckoutWorktreeState,
} from "./checkout-git.js";
import {
  hasLegacyGitRemotesDir,
  normalizeGitConfigKey,
  parseGitConfigListZ,
  readGitConfigSnapshot,
} from "./git-config-snapshot.js";
import { parseGitStatusPorcelainV2 } from "./git-status-v2.js";
import { withManagedGitDiscoveryCeiling } from "./managed-workspace.js";
import {
  runGitCommand,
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

describe("GitConfigSnapshot", () => {
  it("normalizes section and variable casing while preserving case-sensitive subsections", () => {
    expect(normalizeGitConfigKey("branch.MyBranch.pushRemote")).toBe("branch.MyBranch.pushremote");
    expect(normalizeGitConfigKey("REMOTE.Team/Company.URL")).toBe("remote.Team/Company.url");
    expect(normalizeGitConfigKey("Remote.PushDefault")).toBe("remote.pushdefault");
  });

  it("parses last-value-wins, valueless booleans, multiline values, and longest-first remotes", () => {
    const raw = [
      "remote.team.url\nhttps://example.com/team.git",
      "remote.team/company.url\nhttps://example.com/team-company.git",
      "remote.with.dot.url\nhttps://example.com/dot.git",
      "remote.origin.url\nhttps://example.com/first.git",
      "remote.origin.url\nhttps://example.com/second.git",
      "branch.MyBranch.pushremote\nteam/company",
      "remote.pushdefault\norigin",
      "test.valueless",
      "test.empty\n",
      "test.multiline\nline1\nline2",
    ].join("\0");

    const snapshot = parseGitConfigListZ(`${raw}\0`);
    expect(snapshot.get("remote.origin.url")).toBe("https://example.com/second.git");
    expect(snapshot.get("branch.MyBranch.pushRemote")).toBe("team/company");
    expect(snapshot.get("branch.mybranch.pushRemote")).toBeNull();
    expect(snapshot.get("remote.pushDefault")).toBe("origin");
    expect(snapshot.has("test.valueless")).toBe(true);
    expect(snapshot.get("test.valueless")).toBeNull();
    expect(snapshot.has("test.empty")).toBe(true);
    expect(snapshot.get("test.empty")).toBeNull();
    expect(snapshot.get("test.multiline")).toBe("line1\nline2");
    expect(snapshot.getRemotes()).toEqual(["team/company", "with.dot", "origin", "team"]);
  });

  it("respects extensions.worktreeConfig and detects legacy .git/remotes directories", async () => {
    const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "paseo-git-config-snap-")));
    try {
      const { repoDir } = initTrackedRepo(tempDir);
      const wtDir = join(tempDir, "wt");
      git(repoDir, "worktree", "add", "-b", "wt-branch", wtDir);
      git(repoDir, "config", "extensions.worktreeConfig", "true");
      git(wtDir, "config", "--worktree", "branch.wt-branch.pushRemote", "custom");
      git(wtDir, "config", "--worktree", "remote.custom.url", "https://example.com/custom.git");

      const snapshot = await readGitConfigSnapshot(wtDir, runGitCommand);
      expect(snapshot?.get("branch.wt-branch.pushRemote")).toBe("custom");
      expect(snapshot?.getRemotes()).toContain("custom");

      const commonDir = join(repoDir, ".git");
      expect(await hasLegacyGitRemotesDir(commonDir)).toBe(false);

      mkdirSync(join(commonDir, "remotes"), { recursive: true });
      writeFileSync(join(commonDir, "remotes", "legacy"), "URL: https://example.com/legacy.git\n");
      expect(await hasLegacyGitRemotesDir(commonDir)).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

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

    expect(parseGitStatusPorcelainV2("not porcelain output\n")).toBeNull();
  });
});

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

describe("Git spawn reduction regression metrics", () => {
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

  it("runs a full Paseo worktree refresh in 7 git spawns when clean and 8 with untracked files", async () => {
    const { repoDir } = initTrackedRepo(tempDir);
    const created = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "feature-spawn-count",
      source: { kind: "branch-off", baseBranch: "main", branchName: "feature/spawn-count" },
      paseoHome,
    });
    writeFileSync(join(created.worktreePath, "feature.txt"), "one\ntwo\n");
    git(created.worktreePath, "add", "feature.txt");
    git(created.worktreePath, "commit", "-m", "feature commit");
    git(created.worktreePath, "push", "-u", "origin", "feature/spawn-count");

    const context = { paseoHome };

    // Clean working tree: 7 spawns total (0 worktree list, 0 config --get, 0 remote, 0 show-ref, 0 ls-files).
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

    const cleanVerbs = cleanMetrics.commands.map((command) => command.args[0]);
    expect(cleanMetrics.commands).toHaveLength(7);
    expect(cleanVerbs.sort()).toEqual([
      "config",
      "diff",
      "for-each-ref",
      "merge-base",
      "rev-list",
      "rev-parse",
      "status",
    ]);
    expect(cleanMetrics.commands.filter((c) => c.args[0] === "worktree")).toHaveLength(0);
    expect(cleanMetrics.commands.filter((c) => c.args[0] === "ls-files")).toHaveLength(0);
    expect(cleanMetrics.commands.filter((c) => c.args[0] === "show-ref")).toHaveLength(0);
    expect(cleanMetrics.commands.filter((c) => c.args[0] === "remote")).toHaveLength(0);

    // With an untracked file: 8 spawns total (adds ls-files) and counts untracked additions.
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
    expect(dirtyMetrics.commands).toHaveLength(8);
    expect(dirtyMetrics.commands.filter((c) => c.args[0] === "ls-files")).toHaveLength(1);
  });

  it("skips git status when preservedWorktreeDirty is supplied (structure-only refresh)", async () => {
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
    expect(metrics.commands).toHaveLength(5);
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
    expect(trackedMetrics.commands).toHaveLength(3);

    writeFileSync(join(repoDir, "new-untracked.txt"), "hello\nworld\n");
    startGitCommandMetrics();
    const withUntracked = await getCheckoutWorktreeState(repoDir, { paseoHome, facts });
    const untrackedMetrics = stopGitCommandMetrics();
    expect(withUntracked).toEqual({ isDirty: true, diffStat: { additions: 3, deletions: 1 } });
    expect(untrackedMetrics.commands.filter((c) => c.args[0] === "ls-files")).toHaveLength(1);
    expect(untrackedMetrics.commands).toHaveLength(4);
  });

  it("routes cold resolveRepoRoot/getProjectSlug/resolveRepoRemoteUrl to getCheckoutIdentity (3 spawns cold, 0 warm)", async () => {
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
    // One cached getCheckoutIdentity call: 3 spawns (rev-parse 3-in-1 + rev-parse HEAD branch + config --get).
    expect(coldMetrics.commands).toHaveLength(3);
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

  it("avoids double structural refresh and redundant rev-parse on cold registerWorkspace", async () => {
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
    // + 1 ls-files for ignored dirs + 1 status --porcelain=v2 coverage probe = 9 spawns total.
    expect(metrics.commands.filter((c) => c.args[0] === "for-each-ref")).toHaveLength(1);
    expect(metrics.commands.filter((c) => c.args[0] === "config")).toHaveLength(1);
    expect(metrics.commands.filter((c) => c.args[0] === "rev-parse")).toHaveLength(1);
    expect(metrics.commands.filter((c) => c.args[0] === "status")).toHaveLength(2);
    expect(metrics.commands).toHaveLength(9);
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

    // 3. Local upstream (`remote = .`)
    git(repoDir, "checkout", "-b", "local-tracked", "--track", "refs/heads/main");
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
});
