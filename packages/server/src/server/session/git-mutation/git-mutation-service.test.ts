import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pino } from "pino";
import { afterEach, describe, expect, test } from "vitest";
import {
  WorkspaceGitServiceImpl,
  type WorkspaceGitBranchValidationResult,
  type WorkspaceGitRuntimeSnapshot,
  type WorkspaceGitService,
} from "../../workspace-git-service.js";
import { resolveBranchCheckout } from "../../../utils/checkout-git.js";
import { createGitMutationService } from "./git-mutation-service.js";

// The production module reads only WorkspaceGitService.{validateBranchRef,getSnapshot,
// hasLocalBranch,invalidateForge}. The fake below implements exactly that slice as an
// in-memory adapter; the happy-path tests cross the real git boundary against a temp repo,
// since that is where checkoutResolvedBranch / `git checkout -b` actually run.

type GitSource = Pick<
  WorkspaceGitService,
  "validateBranchRef" | "getGitSnapshot" | "getSnapshot" | "hasLocalBranch" | "invalidateForge"
>;

const logger = pino({ level: "silent" });

interface FakeGitOptions {
  resolution?: WorkspaceGitBranchValidationResult;
  isDirty?: boolean | null;
  branchExists?: boolean;
  getSnapshotThrows?: boolean;
}

function createFakeGit(opts: FakeGitOptions = {}) {
  const resolution = opts.resolution ?? { kind: "local", name: "main" };
  const isDirty = opts.isDirty ?? false;
  const branchExists = opts.branchExists ?? false;
  const snapshotCalls: Array<{
    method: "getGitSnapshot" | "getSnapshot";
    cwd: string;
    force: boolean;
    includeForge: boolean;
    reason?: string;
  }> = [];
  const invalidateCalls: Array<{ cwd: string }> = [];
  const git: GitSource = {
    async validateBranchRef() {
      return resolution;
    },
    async getGitSnapshot(cwd, options) {
      snapshotCalls.push({
        method: "getGitSnapshot",
        cwd,
        force: options?.force === true,
        includeForge: false,
        reason: options?.reason,
      });
      if (opts.getSnapshotThrows) {
        throw new Error("snapshot boom");
      }
      return { cwd, git: { isDirty } } as unknown as WorkspaceGitRuntimeSnapshot;
    },
    async getSnapshot(cwd, options) {
      snapshotCalls.push({
        method: "getSnapshot",
        cwd,
        force: options.force === true,
        includeForge: options.includeForge,
        reason: options.reason,
      });
      if (opts.getSnapshotThrows) {
        throw new Error("snapshot boom");
      }
      return { cwd, git: { isDirty } } as unknown as WorkspaceGitRuntimeSnapshot;
    },
    async hasLocalBranch() {
      return branchExists;
    },
    invalidateForge(cwd) {
      invalidateCalls.push({ cwd });
    },
  };
  return { git, snapshotCalls, invalidateCalls };
}

function buildService(gitOptions: FakeGitOptions = {}) {
  const { git, snapshotCalls, invalidateCalls } = createFakeGit(gitOptions);
  const service = createGitMutationService({ workspaceGitService: git, logger });
  return { service, snapshotCalls, invalidateCalls };
}

function buildCachedService(dir: string) {
  const git = new WorkspaceGitServiceImpl({
    logger,
    paseoHome: join(dir, ".git", "paseo-home"),
    // Keep every switch inside the lifetime of the first branch lookup.
    deps: { now: () => new Date(0) },
  });
  return { git, service: createGitMutationService({ workspaceGitService: git, logger }) };
}

const tempRepos: string[] = [];

function initRepo(extraBranch?: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "git-mutation-")));
  tempRepos.push(dir);
  const run = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  run("init", "-b", "main");
  run("config", "user.email", "test@example.com");
  run("config", "user.name", "Paseo Test");
  writeFileSync(join(dir, "README.md"), "hello\n");
  run("add", "-A");
  run("commit", "-m", "init");
  if (extraBranch) {
    run("branch", extraBranch);
  }
  return dir;
}

function headBranch(dir: string): string {
  return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir }).toString().trim();
}

// A clone whose local branch tracks origin/main. Upstream inheritance only shows up
// against a real remote, so these fixtures cross the git boundary like the happy paths above.
function initClonedRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "git-mutation-clone-")));
  tempRepos.push(root);
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  const work = join(root, "work");
  function run(cwd: string, ...args: string[]): void {
    execFileSync("git", args, { cwd, stdio: "pipe" });
  }
  execFileSync("git", ["init", "--bare", "-b", "main", remote], { cwd: root, stdio: "pipe" });
  execFileSync("git", ["clone", "--quiet", remote, seed], { cwd: root, stdio: "pipe" });
  run(seed, "config", "user.email", "test@example.com");
  run(seed, "config", "user.name", "Paseo Test");
  writeFileSync(join(seed, "README.md"), "hello\n");
  run(seed, "add", "-A");
  run(seed, "commit", "-m", "init");
  run(seed, "push", "--quiet", "-u", "origin", "main");
  execFileSync("git", ["clone", "--quiet", remote, work], { cwd: root, stdio: "pipe" });
  run(work, "config", "user.email", "test@example.com");
  run(work, "config", "user.name", "Paseo Test");
  return work;
}

// Always exits 0 and prints an empty line when the branch has no upstream, so a git or
// process failure surfaces as a throw instead of being read as "no upstream".
function upstreamOf(dir: string, branch: string): string {
  return execFileSync(
    "git",
    ["for-each-ref", "--format=%(upstream:short)", `refs/heads/${branch}`],
    { cwd: dir, stdio: ["pipe", "pipe", "pipe"] },
  )
    .toString()
    .trim();
}

afterEach(() => {
  while (tempRepos.length > 0) {
    const dir = tempRepos.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("checkoutExistingBranch", () => {
  test("rejects when the branch does not resolve", async () => {
    const { service } = buildService({ resolution: { kind: "not-found" } });
    await expect(service.checkoutExistingBranch("/tmp/nope", "missing")).rejects.toThrow(
      /Branch not found: missing/,
    );
  });

  test("rejects when the working tree is dirty", async () => {
    const { service } = buildService({ resolution: { kind: "local", name: "x" }, isDirty: true });
    await expect(service.checkoutExistingBranch("/tmp/nope", "x")).rejects.toThrow(
      /uncommitted changes/,
    );
  });

  test("wraps a git-status failure with the inspecting-status message", async () => {
    const { service } = buildService({
      resolution: { kind: "local", name: "x" },
      getSnapshotThrows: true,
    });
    await expect(service.checkoutExistingBranch("/tmp/nope", "x")).rejects.toThrow(
      /Unable to inspect git status/,
    );
  });

  test.each([
    "feature",
    "fix/#123-login",
    "feat/c++",
    "user@host",
    "исправление",
    "fix/\u0080x",
    "release,1",
  ])("checks out %s and invalidates github", async (branch) => {
    const dir = initRepo(branch);
    const { git, snapshotCalls, invalidateCalls } = createFakeGit();
    const service = createGitMutationService({
      workspaceGitService: { ...git, validateBranchRef: resolveBranchCheckout },
      logger,
    });
    const result = await service.checkoutExistingBranch(dir, branch);
    expect(result.source).toBe("local");
    expect(headBranch(dir)).toBe(branch);
    expect(invalidateCalls).toEqual([{ cwd: dir }]);
    expect(snapshotCalls).toContainEqual({
      method: "getSnapshot",
      cwd: dir,
      force: true,
      includeForge: true,
      reason: "switch-branch",
    });
  });

  test("switching back to a newly tracked branch reuses the local branch", async () => {
    const dir = initClonedRepo();
    execFileSync("git", ["push", "origin", "main:refs/heads/feature"], { cwd: dir });
    const { git, service } = buildCachedService(dir);
    try {
      expect(await service.checkoutExistingBranch(dir, "feature")).toEqual({ source: "remote" });
      await service.checkoutExistingBranch(dir, "main");
      expect(await service.checkoutExistingBranch(dir, "feature")).toEqual({ source: "local" });
      expect(headBranch(dir)).toBe("feature");
      expect(upstreamOf(dir, "feature")).toBe("origin/feature");
    } finally {
      await git.dispose();
    }
  });

  test("a deleted branch cannot turn a cached switch into a detached tag checkout", async () => {
    const dir = initRepo("release");
    execFileSync("git", ["tag", "release"], { cwd: dir });
    const { git, service } = buildCachedService(dir);
    try {
      expect(await git.validateBranchRef(dir, "release")).toEqual({
        kind: "local",
        name: "release",
      });
      execFileSync("git", ["branch", "-d", "release"], { cwd: dir });

      await expect(service.checkoutExistingBranch(dir, "release")).rejects.toThrow(
        "Branch not found: release",
      );
      expect(headBranch(dir)).toBe("main");
    } finally {
      await git.dispose();
    }
  });

  test("a cached branch cannot validate a padded name", async () => {
    const dir = initRepo("feature");
    const git = new WorkspaceGitServiceImpl({ logger });
    try {
      await expect(git.validateBranchRef(dir, "feature")).resolves.toEqual({
        kind: "local",
        name: "feature",
      });
      await expect(git.validateBranchRef(dir, " feature ")).rejects.toThrow(/Invalid branch/);
    } finally {
      git.dispose();
    }
  });

  test("rejects branch switches inside a non-git managed workspace even when PASEO_HOME sits inside an enclosing git repo", async () => {
    const enclosingRepo = initRepo("feature");
    const paseoHome = join(enclosingRepo, ".dev", "paseo-home");
    const managedDir = join(paseoHome, "workspaces", "wks_1111111111111111");
    mkdirSync(managedDir, { recursive: true });
    const gitService = new WorkspaceGitServiceImpl({ logger, paseoHome });
    try {
      const service = createGitMutationService({
        workspaceGitService: gitService,
        logger,
        paseoHome,
      });
      await expect(service.checkoutExistingBranch(managedDir, "feature")).rejects.toThrow(
        /Branch not found|Not a git repository/i,
      );
      expect(headBranch(enclosingRepo)).toBe("main");
    } finally {
      gitService.dispose();
    }
  });
});

describe("createBranchFromBase", () => {
  test("rejects an unsafe new-branch ref before checkout", async () => {
    const { service } = buildService({ resolution: { kind: "local", name: "main" } });
    await expect(
      service.createBranchFromBase({
        cwd: initRepo(),
        baseBranch: "main",
        newBranchName: "bad x",
      }),
    ).rejects.toThrow(/Invalid new/);
  });

  test("rejects when the base branch does not resolve", async () => {
    const { service } = buildService({ resolution: { kind: "not-found" } });
    await expect(
      service.createBranchFromBase({ cwd: initRepo(), baseBranch: "main", newBranchName: "feat" }),
    ).rejects.toThrow(/Base branch not found: main/);
  });

  test("rejects when the new branch already exists", async () => {
    const { service } = buildService({
      resolution: { kind: "local", name: "main" },
      branchExists: true,
    });
    await expect(
      service.createBranchFromBase({ cwd: initRepo(), baseBranch: "main", newBranchName: "feat" }),
    ).rejects.toThrow(/Branch already exists: feat/);
  });

  test("rejects when the working tree is dirty", async () => {
    const { service } = buildService({
      resolution: { kind: "local", name: "main" },
      branchExists: false,
      isDirty: true,
    });
    await expect(
      service.createBranchFromBase({ cwd: initRepo(), baseBranch: "main", newBranchName: "feat" }),
    ).rejects.toThrow(/uncommitted changes/);
  });

  test("creates the branch from base and refreshes without github invalidation (real repo)", async () => {
    const dir = initRepo();
    const { service, snapshotCalls, invalidateCalls } = buildService({
      resolution: { kind: "local", name: "main" },
    });
    await service.createBranchFromBase({ cwd: dir, baseBranch: "main", newBranchName: "feature2" });
    expect(headBranch(dir)).toBe("feature2");
    expect(invalidateCalls).toEqual([]);
    expect(snapshotCalls).toContainEqual({
      method: "getGitSnapshot",
      cwd: dir,
      force: true,
      includeForge: false,
      reason: "create-branch",
    });
  });

  // https://github.com/getpaseo/paseo/issues/5213 — a branch that tracks origin/main sends the
  // next push to main: `git push` under push.default=tracking and Paseo's own push both read
  // branch.<name>.merge. A branch Paseo creates must carry no upstream, exactly as the worktree
  // path already guarantees with `git worktree add -b <branch> --no-track <base>`.
  test("leaves no upstream when the base is a remote-tracking ref (real repo)", async () => {
    const dir = initClonedRepo();
    const { service } = buildService({
      resolution: { kind: "remote-only", name: "main", remoteRef: "origin/main" },
    });
    await service.createBranchFromBase({
      cwd: dir,
      baseBranch: "origin/main",
      newBranchName: "feature-from-remote",
    });
    expect(headBranch(dir)).toBe("feature-from-remote");
    expect(upstreamOf(dir, "feature-from-remote")).toBe("");
  });

  test("leaves no upstream when git is configured to inherit tracking (real repo)", async () => {
    const dir = initClonedRepo();
    execFileSync("git", ["config", "branch.autoSetupMerge", "inherit"], {
      cwd: dir,
      stdio: "pipe",
    });
    const { service } = buildService({ resolution: { kind: "local", name: "main" } });
    await service.createBranchFromBase({
      cwd: dir,
      baseBranch: "main",
      newBranchName: "feature-inherited",
    });
    expect(headBranch(dir)).toBe("feature-inherited");
    expect(upstreamOf(dir, "feature-inherited")).toBe("");
  });
});

describe("notifyGitMutation", () => {
  test("invalidates github and force-refreshes with includeForge when invalidateForge is set", async () => {
    const { service, snapshotCalls, invalidateCalls } = buildService();
    await service.notifyGitMutation("/tmp/repo", "commit-changes", { invalidateForge: true });
    expect(invalidateCalls).toEqual([{ cwd: "/tmp/repo" }]);
    expect(snapshotCalls).toEqual([
      {
        method: "getSnapshot",
        cwd: "/tmp/repo",
        force: true,
        includeForge: true,
        reason: "commit-changes",
      },
    ]);
  });

  test("force-refreshes local git only without invalidating github by default", async () => {
    const { service, snapshotCalls, invalidateCalls } = buildService();
    await service.notifyGitMutation("/tmp/repo", "pull");
    expect(invalidateCalls).toEqual([]);
    expect(snapshotCalls).toEqual([
      {
        method: "getGitSnapshot",
        cwd: "/tmp/repo",
        force: true,
        includeForge: false,
        reason: "pull",
      },
    ]);
  });

  test("swallows a snapshot-refresh failure", async () => {
    const { service } = buildService({ getSnapshotThrows: true });
    await expect(service.notifyGitMutation("/tmp/repo", "pull")).resolves.toBeUndefined();
  });

  test("local notifyGitMutation does not invoke forge on a real WorkspaceGitServiceImpl, while invalidateForge: true does", async () => {
    const dir = initRepo();
    execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/repo.git"], {
      cwd: dir,
      stdio: "pipe",
    });
    let forgeCalls = 0;
    let invalidateCalls = 0;
    const github = {
      invalidate: () => {
        invalidateCalls += 1;
      },
      getCurrentPullRequestStatus: async () => {
        forgeCalls += 1;
        return {
          status: null,
          authState: "authenticated" as const,
          featuresEnabled: true,
        };
      },
    };
    const gitService = new WorkspaceGitServiceImpl({
      logger,
      paseoHome: join(dir, ".paseo"),
      deps: {
        forgeOverrides: { github: github as never },
        getPullRequestStatus: async () => {
          forgeCalls += 1;
          return {
            status: null,
            authState: "authenticated",
            featuresEnabled: true,
            githubFeaturesEnabled: true,
          };
        },
      },
    });
    try {
      const service = createGitMutationService({ workspaceGitService: gitService, logger });

      await service.notifyGitMutation(dir, "commit-changes");
      expect(forgeCalls).toBe(0);
      expect(invalidateCalls).toBe(0);

      await service.notifyGitMutation(dir, "push", { invalidateForge: true });
      expect(invalidateCalls).toBeGreaterThanOrEqual(1);
      expect(forgeCalls).toBe(1);
    } finally {
      await gitService.dispose();
    }
  });
});
