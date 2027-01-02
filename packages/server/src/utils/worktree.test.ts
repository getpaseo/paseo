import { describe, it, expect, beforeEach, afterAll } from "vitest";
import {
  createWorktree as createWorktreePrimitive,
  deriveWorktreeProjectHash,
  deletePaseoWorktree as deletePaseoWorktreePrimitive,
  readWorktreeHead,
  rollbackCreatedPaseoWorktree,
  isPaseoOwnedWorktreeCwd,
  listPaseoWorktrees,
  mapWorkspaceCwdToWorktree,
  runWorktreeSetupCommands as runWorktreeSetupCommandsPrimitive,
  runWorktreeTeardownCommands as runWorktreeTeardownCommandsPrimitive,
  slugify,
  WorktreeSetupError,
  type CreateWorktreeOptions,
  type DeletePaseoWorktreeOptions,
  type WorktreeConfig,
} from "./worktree";
import { createTestProjectConfigStore } from "../test-utils/project-config-store.js";
import { execFileSync } from "child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  existsSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import { createServer, type AddressInfo, type Socket } from "net";
import { createRealpathAwarePathMatcher } from "./path";
import { createTempDirSync, removeTempDir, removeTempDirSync } from "../test-utils/temp-dir.js";

function runWorktreeSetupCommands(
  options: Omit<Parameters<typeof runWorktreeSetupCommandsPrimitive>[0], "projectConfigStore">,
) {
  return runWorktreeSetupCommandsPrimitive({
    ...options,
    projectConfigStore: createTestProjectConfigStore(),
  });
}

function runWorktreeTeardownCommands(
  options: Omit<Parameters<typeof runWorktreeTeardownCommandsPrimitive>[0], "projectConfigStore">,
) {
  return runWorktreeTeardownCommandsPrimitive({
    ...options,
    projectConfigStore: createTestProjectConfigStore(),
  });
}

function deletePaseoWorktree(
  options: Omit<DeletePaseoWorktreeOptions, "projectConfigStore"> & {
    projectConfigStore?: DeletePaseoWorktreeOptions["projectConfigStore"];
  },
) {
  return deletePaseoWorktreePrimitive({
    ...options,
    projectConfigStore: options.projectConfigStore ?? createTestProjectConfigStore(),
  });
}

interface LegacyCreateWorktreeTestOptions {
  branchName: string;
  cwd: string;
  baseBranch: string;
  worktreeSlug: string;

  paseoHome?: string;
}

function createLegacyWorktreeForTest(
  options: CreateWorktreeOptions | LegacyCreateWorktreeTestOptions,
): Promise<WorktreeConfig> {
  if ("source" in options) {
    return createWorktreePrimitive(options);
  }

  return createWorktreePrimitive({
    cwd: options.cwd,
    worktreeSlug: options.worktreeSlug,
    source: {
      kind: "branch-off",
      baseBranch: options.baseBranch,
      branchName: options.branchName,
    },

    paseoHome: options.paseoHome,
  });
}

// A remote that accepts connections and never answers, like a VPN-only host while off the VPN.
async function startSilentRemote(): Promise<{
  url: string;
  connectionCount: () => number;
  close: () => Promise<void>;
}> {
  const connections = new Set<Socket>();
  const server = createServer((socket) => {
    connections.add(socket);
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "ECONNRESET") throw error;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/repo.git`,
    connectionCount: () => connections.size,
    close: () => {
      for (const socket of connections) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("paseo worktree manager", () => {
  let tempDir: string;
  let repoDir: string;
  let paseoHome: string;

  let templateRoot: string | null = null;
  let templateRepoDir: string | null = null;

  function getTemplateRepoDir(): string {
    if (templateRepoDir) return templateRepoDir;
    templateRoot = createTempDirSync("worktree-manager-template-", { cleanup: "manual" });
    templateRepoDir = join(templateRoot, "test-repo");
    mkdirSync(templateRepoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: templateRepoDir });
    execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: templateRepoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: templateRepoDir });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: templateRepoDir });
    execFileSync("git", ["config", "gc.auto", "0"], { cwd: templateRepoDir });
    execFileSync("git", ["config", "maintenance.auto", "false"], { cwd: templateRepoDir });
    writeFileSync(join(templateRepoDir, "file.txt"), "hello\n");
    execFileSync("git", ["add", "."], { cwd: templateRepoDir });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "initial"], {
      cwd: templateRepoDir,
    });
    return templateRepoDir;
  }

  afterAll(async () => {
    if (templateRoot) {
      await removeTempDir(templateRoot);
      templateRoot = null;
      templateRepoDir = null;
    }
  });

  beforeEach(() => {
    tempDir = createTempDirSync("worktree-manager-test-");
    repoDir = join(tempDir, "test-repo");
    paseoHome = join(tempDir, "paseo-home");
    cpSync(getTemplateRepoDir(), repoDir, { recursive: true });
  });

  function cloneBareRepository(): string {
    const bareRepo = join(tempDir, "bare.git");
    execFileSync("git", ["clone", "--bare", "-q", repoDir, bareRepo]);
    // A bare clone does not copy the checkout's local config; its linked worktrees share this one.
    execFileSync("git", ["--git-dir", bareRepo, "config", "core.autocrlf", "false"]);
    return bareRepo;
  }

  it.each([
    { existing: [], preferred: "main/patch-1", expected: "main-1/patch-1" },
    { existing: ["main-1"], preferred: "main/patch-1", expected: "main-2/patch-1" },
    {
      existing: ["main-1/patch-1"],
      preferred: "main/patch-1",
      expected: "main-1/patch-1-2",
    },
    {
      existing: ["bob/patch-1/child"],
      preferred: "bob/patch-1",
      expected: "bob/patch-1-1",
    },
  ])(
    "checks out a fork when $preferred conflicts with existing branch paths",
    async ({ existing, preferred, expected }) => {
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: repoDir, encoding: "utf8", stdio: "pipe" }).trim();
      git("config", "core.autocrlf", "false");
      const baseHead = git("rev-parse", "main");
      for (const branch of existing) git("branch", branch);
      git("checkout", "-b", "fixture-pr");
      writeFileSync(join(repoDir, "file.txt"), "from-pr\n");
      git("add", "file.txt");
      git("-c", "commit.gpgsign=false", "commit", "-m", "fork patch");
      const prHead = git("rev-parse", "HEAD");
      git("checkout", "main");
      const remote = join(tempDir, "origin.git");
      git("clone", "--bare", repoDir, remote);
      git("remote", "add", "origin", remote);
      git(`--git-dir=${remote}`, "update-ref", "refs/pull/1/head", prHead);
      git("pack-refs", "--all");

      const result = await createWorktreePrimitive({
        cwd: repoDir,
        paseoHome,
        worktreeSlug: "fork-review",

        source: {
          kind: "checkout-change-request",
          forge: "gitea",
          changeRequestNumber: 1,
          headRef: "patch-1",
          localBranchName: preferred,
          baseRefName: "main",
          checkoutRefs: [{ remoteName: "origin", remoteRef: "refs/pull/1/head" }],
        },
      });

      expect(result.branchName).toBe(expected);
      expect(git("rev-parse", result.branchName)).toBe(prHead);
      expect(readFileSync(join(result.worktreePath, "file.txt"), "utf8")).toBe("from-pr\n");
      for (const branch of ["main", ...existing]) {
        expect(git("rev-parse", branch)).toBe(baseHead);
      }
    },
  );

  it("treats a worktree as paseo-owned even when its .git admin is missing", async () => {
    const created = await createLegacyWorktreeForTest({
      branchName: "orphan-admin-branch",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "orphan-admin",
      paseoHome,
    });

    // Simulate a previous archive attempt that removed git's admin dir but left
    // the working tree on disk (e.g. because file churn prevented full cleanup).
    removeTempDirSync(join(repoDir, ".git", "worktrees", "orphan-admin"));
    expect(existsSync(created.worktreePath)).toBe(true);

    const ownership = await isPaseoOwnedWorktreeCwd(created.worktreePath, { paseoHome });
    expect(ownership).toMatchObject({ allowed: true, worktreePath: created.worktreePath });
    // Windows may report the same root through native 8.3 and JS long spellings.
    const nativeWorktreePath = realpathSync.native(created.worktreePath);
    await expect(
      runWorktreeTeardownCommands({
        worktreePath: created.worktreePath,
        teardownCwd: nativeWorktreePath,
      }),
    ).resolves.toEqual([]);
    await expect(
      isPaseoOwnedWorktreeCwd(join(created.worktreePath, "packages", "app"), { paseoHome }),
    ).resolves.toMatchObject({
      allowed: true,
      worktreePath: created.worktreePath,
    });
  });

  describe("rollback branch cleanup", () => {
    function git(...args: string[]): string {
      return execFileSync("git", args, { cwd: repoDir, encoding: "utf8", stdio: "pipe" }).trim();
    }

    function gitIn(cwd: string, ...args: string[]): string {
      return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
    }

    function readBranchTip(branchName: string): string | null {
      const tip = git("for-each-ref", "--format=%(objectname)", `refs/heads/${branchName}`);
      return tip.length > 0 ? tip : null;
    }

    function rollback(
      created: Awaited<ReturnType<typeof createWorktreePrimitive>>,
      cause = new Error("creation failed"),
    ) {
      return rollbackCreatedPaseoWorktree(
        {
          cwd: repoDir,
          createdWorktree: created,
          teardownCwds: [],
          paseoHome,
        },
        cause,
      );
    }

    beforeEach(() => {
      git("config", "core.autocrlf", "false");
    });

    it("removes the branch minted by a failed worktree creation", async () => {
      const created = await createWorktreePrimitive({
        cwd: repoDir,
        paseoHome,
        worktreeSlug: "rollback-branch",
        source: { kind: "restore-from-base", baseRef: "main", branchName: "rollback-topic" },
      });
      expect(created.createdBranch).toEqual({
        name: "rollback-topic",
        tip: readBranchTip("rollback-topic"),
      });

      const cause = new Error("creation failed");
      await expect(rollback(created, cause)).rejects.toBe(cause);
      expect(readBranchTip("rollback-topic")).toBeNull();
    });

    it("archive delete keeps the worktree branch", async () => {
      const created = await createWorktreePrimitive({
        cwd: repoDir,
        paseoHome,
        worktreeSlug: "archive-branch",
        source: { kind: "restore-from-base", baseRef: "main", branchName: "archive-topic" },
      });

      await deletePaseoWorktree({
        cwd: repoDir,
        worktreePath: created.worktreePath,
        paseoHome,
        removeReason: "archive",
      });

      expect(readBranchTip("archive-topic")).toBeTruthy();
    });

    it("keeps a minted branch that is mid-rebase in another worktree", async () => {
      const created = await createWorktreePrimitive({
        cwd: repoDir,
        paseoHome,
        worktreeSlug: "rebase-protected",
        source: { kind: "branch-off", baseBranch: "main", branchName: "mid-rebase-topic" },
      });
      // Release the branch from the rolled-back worktree and start a conflicting
      // rebase on it elsewhere so its ref tip still equals the start commit.
      gitIn(created.worktreePath, "checkout", "--detach", "HEAD");
      git("checkout", "--orphan", "other-base");
      git("rm", "-rf", ".");
      writeFileSync(join(repoDir, "file.txt"), "conflicting base\n");
      git("add", "file.txt");
      git("-c", "commit.gpgsign=false", "commit", "-m", "conflicting base");

      const otherWorktree = join(tempDir, "other-rebase-worktree");
      git("worktree", "add", otherWorktree, "mid-rebase-topic");
      let rebaseConflicted = false;
      try {
        gitIn(otherWorktree, "rebase", "other-base");
      } catch {
        rebaseConflicted = true;
      }
      expect(rebaseConflicted).toBe(true);

      const cause = new Error("creation failed");
      await expect(rollback(created, cause)).rejects.toBe(cause);
      expect(readBranchTip("mid-rebase-topic")).toBe(created.createdBranch?.tip);

      writeFileSync(join(otherWorktree, "file.txt"), "resolved\n");
      gitIn(otherWorktree, "add", "file.txt");
      execFileSync("git", ["-c", "commit.gpgsign=false", "rebase", "--continue"], {
        cwd: otherWorktree,
        encoding: "utf8",
        stdio: "pipe",
        env: { ...process.env, GIT_EDITOR: "true" },
      });
      expect(readBranchTip("mid-rebase-topic")).toBeTruthy();
    });

    it("keeps a minted branch whose tip moved after creation", async () => {
      const created = await createWorktreePrimitive({
        cwd: repoDir,
        paseoHome,
        worktreeSlug: "moved-tip-branch",
        source: { kind: "restore-from-base", baseRef: "main", branchName: "moved-topic" },
      });
      writeFileSync(join(created.worktreePath, "hook-work.txt"), "keep me\n");
      gitIn(created.worktreePath, "add", "hook-work.txt");
      gitIn(created.worktreePath, "-c", "commit.gpgsign=false", "commit", "-m", "hook commit");
      const advancedTip = readBranchTip("moved-topic");
      expect(advancedTip).not.toBe(created.createdBranch?.tip);

      await expect(rollback(created, new Error("hook failed"))).rejects.toThrow("hook failed");
      expect(readBranchTip("moved-topic")).toBe(advancedTip);
    });

    it("keeps a minted branch when a Git post-checkout hook commits during checkout", async () => {
      const hooksDir = join(repoDir, ".git", "hooks");
      mkdirSync(hooksDir, { recursive: true });
      const hookPath = join(hooksDir, "post-checkout");
      writeFileSync(
        hookPath,
        [
          "#!/bin/sh",
          "set -e",
          'echo "from-hook" > post-checkout-generated.txt',
          "git add post-checkout-generated.txt",
          'git -c commit.gpgsign=false commit -m "post-checkout generated"',
          "",
        ].join("\n"),
      );
      chmodSync(hookPath, 0o755);
      git("config", "core.hooksPath", hooksDir);

      const baseTip = readBranchTip("main");
      const created = await createWorktreePrimitive({
        cwd: repoDir,
        paseoHome,
        worktreeSlug: "post-checkout-commit",
        source: { kind: "branch-off", baseBranch: "main", branchName: "post-checkout-topic" },
      });
      const hookCommitTip = readBranchTip("post-checkout-topic");
      expect(created.createdBranch).toEqual({ name: "post-checkout-topic", tip: baseTip });
      expect(hookCommitTip).not.toBe(baseTip);

      await expect(rollback(created, new Error("after hook failed"))).rejects.toThrow(
        "after hook failed",
      );
      expect(readBranchTip("post-checkout-topic")).toBe(hookCommitTip);
    });

    it("keeps a pre-existing branch when a tag shares its name", async () => {
      git("tag", "shared-name");
      git("checkout", "-b", "shared-name");
      writeFileSync(join(repoDir, "branch-only.txt"), "unmerged work\n");
      git("add", "branch-only.txt");
      git("-c", "commit.gpgsign=false", "commit", "-m", "branch commit");
      const branchTip = readBranchTip("shared-name");
      git("checkout", "main");

      const created = await createWorktreePrimitive({
        cwd: repoDir,
        paseoHome,
        worktreeSlug: "shared-name-checkout",
        source: { kind: "checkout-branch", branchName: "shared-name" },
      });
      expect(created.createdBranch).toBeUndefined();

      await expect(rollback(created, new Error("hook failed"))).rejects.toThrow("hook failed");
      expect(readBranchTip("shared-name")).toBe(branchTip);
    });

    it("only populates createdBranch when createWorktree mints the local branch", async () => {
      git("branch", "pre-existing-branch");

      const checkedOutExisting = await createWorktreePrimitive({
        cwd: repoDir,
        paseoHome,
        worktreeSlug: "existing-checkout",
        source: { kind: "checkout-branch", branchName: "pre-existing-branch" },
      });
      expect(checkedOutExisting.branchName).toBe("pre-existing-branch");
      expect(checkedOutExisting.createdBranch).toBeUndefined();

      const branchedOff = await createWorktreePrimitive({
        cwd: repoDir,
        paseoHome,
        worktreeSlug: "fresh-branch-off",
        source: { kind: "branch-off", baseBranch: "main", branchName: "fresh-branch" },
      });
      expect(branchedOff.createdBranch).toEqual({
        name: "fresh-branch",
        tip: readBranchTip("fresh-branch"),
      });
    });

    it("removes both the worktree and minted branch when post-add config seeding fails", async () => {
      // Untracked directory at paseo.json makes seedPaseoConfigFile fail with EISDIR/EPERM.
      mkdirSync(join(repoDir, "paseo.json"));
      const worktreePath = join(tempDir, "seed-fail-worktree");

      await expect(
        createWorktreePrimitive({
          cwd: repoDir,
          paseoHome,
          worktreeSlug: "seed-fail-worktree",
          worktreePath,
          source: { kind: "branch-off", baseBranch: "main", branchName: "seed-fail-topic" },
        }),
      ).rejects.toMatchObject({ code: expect.stringMatching(/^(EISDIR|EPERM|EACCES)$/) });

      expect(existsSync(worktreePath)).toBe(false);
      expect(readBranchTip("seed-fail-topic")).toBeNull();
      expect(git("worktree", "list", "--porcelain")).not.toContain("seed-fail-worktree");
    });

    it("preserves the original error when branch deletion fails", async () => {
      const created = await createWorktreePrimitive({
        cwd: repoDir,
        paseoHome,
        worktreeSlug: "locked-rollback-branch",
        source: { kind: "restore-from-base", baseRef: "main", branchName: "locked-topic" },
      });
      const lockPath = join(repoDir, ".git", "refs", "heads", "locked-topic.lock");
      mkdirSync(join(repoDir, ".git", "refs", "heads"), { recursive: true });
      writeFileSync(lockPath, "");

      const cause = new Error("original failure");
      await expect(rollback(created, cause)).rejects.toBe(cause);
    });
  });

  it("keeps only the tail of a failed setup command's multi-megabyte output", async () => {
    const warnings = "npm warn tar TAR_ENTRY_ERROR\n".repeat(150_000);
    const failure = "npm error code ENOSPC\nnpm error no space left on device\n";
    const output = `${warnings}${failure}`;
    writeFileSync(
      join(repoDir, "fail.cjs"),
      `const output = "npm warn tar TAR_ENTRY_ERROR\\n".repeat(150000) + ${JSON.stringify(failure)};
process.stdout.write(output);
process.stderr.write(output);
process.exitCode = 1;`,
    );
    writeFileSync(
      join(repoDir, "paseo.json"),
      JSON.stringify({ worktree: { setup: "node fail.cjs" } }),
    );

    const error = await runWorktreeSetupCommands({
      worktreePath: repoDir,
      branchName: "main",
      runtimeEnv: {
        PASEO_SOURCE_CHECKOUT_PATH: repoDir,
        PASEO_ROOT_PATH: repoDir,
        PASEO_WORKTREE_PATH: repoDir,
        PASEO_BRANCH_NAME: "main",
        PASEO_WORKTREE_PORT: "12345",
      },
      onEvent: () => {},
    }).catch((thrown: unknown) => thrown);

    const limit = 64 * 1024;
    const tail = `...<${output.length - limit} earlier characters omitted>...\n${output.slice(-limit)}`;
    expect(error).toBeInstanceOf(WorktreeSetupError);
    const setupError = error as WorktreeSetupError;
    expect(setupError.message).toBe(`Worktree setup command failed: node fail.cjs\n${tail}`.trim());
    expect(setupError.results).toEqual([
      expect.objectContaining({ exitCode: 1, stdout: tail, stderr: tail }),
    ]);
  });

  it("keeps only the tail of each teardown output stream", async () => {
    const limit = 64 * 1024;
    writeFileSync(
      join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          teardown: `node -e "process.stdout.write('x'.repeat(${2 * limit}) + 'out'); process.stderr.write('y'.repeat(${2 * limit}) + 'err')"`,
        },
      }),
    );

    const [result] = await runWorktreeTeardownCommands({
      worktreePath: repoDir,
      repoRootPath: repoDir,
      branchName: "main",
    });

    const marker = `...<${limit + 3} earlier characters omitted>...\n`;
    expect(result).toMatchObject({
      exitCode: 0,
      stdout: `${marker}${"x".repeat(limit - 3)}out`,
      stderr: `${marker}${"y".repeat(limit - 3)}err`,
    });
  });

  it("stops teardown at its deadline while a plugin hook is pending, without starting the command", async () => {
    writeFileSync(
      join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          teardown: `node -e "require('fs').writeFileSync('ran.txt', 'ran')"`,
          teardownTimeoutMs: 100,
        },
      }),
    );
    let hookDone!: () => void;
    const hookSettled = new Promise<void>((resolve) => {
      hookDone = resolve;
    });

    const startedAt = Date.now();
    await expect(
      runWorktreeTeardownCommands({
        worktreePath: repoDir,
        repoRootPath: repoDir,
        branchName: "main",
        prepareCommand: async ({ env }) => {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          hookDone();
          return { env };
        },
      }),
    ).rejects.toMatchObject({
      name: "WorktreeTeardownError",
      message: `Worktree teardown command failed: node -e "require('fs').writeFileSync('ran.txt', 'ran')"\nTimed out after 0.1s`,
      results: [],
    });
    expect(Date.now() - startedAt).toBeLessThan(900);
    // The hook answering after the deadline does not start the command.
    await hookSettled;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(existsSync(join(repoDir, "ran.txt"))).toBe(false);
  });

  it("keeps a deleted worktree separate from the Paseo worktree that holds its daemon home", async () => {
    const outer = await createLegacyWorktreeForTest({
      branchName: "outer-branch",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "outer",
      paseoHome,
    });
    const nestedPaseoHome = join(outer.worktreePath, ".dev-home");
    const inner = await createLegacyWorktreeForTest({
      branchName: "inner-branch",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "inner",
      paseoHome: nestedPaseoHome,
    });
    removeTempDirSync(inner.worktreePath);
    execFileSync("git", ["worktree", "prune"], { cwd: repoDir });

    await expect(
      isPaseoOwnedWorktreeCwd(inner.worktreePath, { paseoHome: nestedPaseoHome }),
    ).resolves.toMatchObject({ allowed: true, worktreePath: inner.worktreePath });

    await deletePaseoWorktree({
      cwd: repoDir,
      worktreePath: inner.worktreePath,
      paseoHome: nestedPaseoHome,
    });
    expect(existsSync(join(outer.worktreePath, "file.txt"))).toBe(true);
  });

  it("rejects paths that are not under the paseo worktrees root", async () => {
    const outsidePath = join(tempDir, "outside-paseo-home");
    mkdirSync(outsidePath, { recursive: true });

    const ownership = await isPaseoOwnedWorktreeCwd(outsidePath, { paseoHome });

    expect(ownership.allowed).toBe(false);
  });

  it("reports the source checkout root separately from Git's common directory", async () => {
    const created = await createLegacyWorktreeForTest({
      branchName: "placement-root-branch",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "placement-root",
      paseoHome,
    });

    const ownership = await isPaseoOwnedWorktreeCwd(created.worktreePath, { paseoHome });

    expect(ownership.allowed).toBe(true);
    expect(createRealpathAwarePathMatcher(repoDir)(ownership.repoRoot ?? "")).toBe(true);
    expect(createRealpathAwarePathMatcher(created.worktreePath)(ownership.worktreePath ?? "")).toBe(
      true,
    );
  });

  it("maps only root-contained workspace paths into a replacement worktree", () => {
    const sourceWorktreePath = join(tempDir, "source-worktree");
    const targetWorktreePath = join(tempDir, "target-worktree");
    const nestedWorkspaceCwd = join(sourceWorktreePath, "packages", "app");

    expect(
      mapWorkspaceCwdToWorktree({
        sourceWorktreePath,
        workspaceCwd: sourceWorktreePath,
        targetWorktreePath,
      }),
    ).toBe(targetWorktreePath);
    expect(
      mapWorkspaceCwdToWorktree({
        sourceWorktreePath,
        workspaceCwd: nestedWorkspaceCwd,
        targetWorktreePath,
      }),
    ).toBe(join(targetWorktreePath, "packages", "app"));
    expect(() =>
      mapWorkspaceCwdToWorktree({
        sourceWorktreePath,
        workspaceCwd: join(tempDir, "outside-worktree"),
        targetWorktreePath,
      }),
    ).toThrow("outside its source worktree");
  });

  it.skipIf(process.platform === "win32")(
    "maps a realpath-equivalent source workspace into the matching target subdirectory",
    () => {
      const sourceWorktreePath = join(tempDir, "source-worktree");
      const workspaceCwd = join(sourceWorktreePath, "packages", "app");
      const sourceAlias = join(tempDir, "source-alias");
      const targetWorktreePath = join(tempDir, "target-worktree");
      mkdirSync(workspaceCwd, { recursive: true });
      symlinkSync(sourceWorktreePath, sourceAlias, "dir");

      expect(
        mapWorkspaceCwdToWorktree({
          sourceWorktreePath: sourceAlias,
          workspaceCwd,
          targetWorktreePath,
        }),
      ).toBe(join(targetWorktreePath, "packages", "app"));
    },
  );

  it("rejects the worktrees root itself and the per-repo hash dir", async () => {
    const projectHash = await deriveWorktreeProjectHash(repoDir);
    const worktreesRoot = join(paseoHome, "worktrees");
    const projectHashDir = join(worktreesRoot, projectHash);
    mkdirSync(projectHashDir, { recursive: true });

    await expect(isPaseoOwnedWorktreeCwd(worktreesRoot, { paseoHome })).resolves.toMatchObject({
      allowed: false,
    });
    await expect(isPaseoOwnedWorktreeCwd(projectHashDir, { paseoHome })).resolves.toMatchObject({
      allowed: false,
    });
  });

  it("creates and removes a worktree from a bare repository with no linked checkouts", async () => {
    const bareRepo = cloneBareRepository();

    const created = await createLegacyWorktreeForTest({
      branchName: "from-bare",
      cwd: bareRepo,
      baseBranch: "main",
      worktreeSlug: "from-bare",
      paseoHome,
    });
    expect(readFileSync(join(created.worktreePath, "file.txt"), "utf8")).toBe("hello\n");

    await deletePaseoWorktree({ cwd: bareRepo, worktreePath: created.worktreePath, paseoHome });
    expect(existsSync(created.worktreePath)).toBe(false);
    expect(
      execFileSync("git", ["--git-dir", bareRepo, "worktree", "list", "--porcelain"], {
        encoding: "utf8",
      }),
    ).not.toContain(created.worktreePath);
  });

  it("lists the worktrees of a bare repository that only Paseo checkouts use", async () => {
    const bareRepo = cloneBareRepository();
    const created = await createLegacyWorktreeForTest({
      branchName: "listed",
      cwd: bareRepo,
      baseBranch: "main",
      worktreeSlug: "listed",
      paseoHome,
    });

    const worktrees = await listPaseoWorktrees({ cwd: bareRepo, paseoHome });

    expect(worktrees.map((entry) => [entry.path, entry.branchName])).toEqual([
      [realpathSync.native(created.worktreePath), "listed"],
    ]);
  });

  it.each([false, true])(
    "archives a worktree with an initialized submodule (dirty: %s)",
    async (dirty) => {
      const submoduleRepo = join(tempDir, "submodule-source");
      execFileSync("git", ["clone", "--local", repoDir, submoduleRepo], {
        stdio: "pipe",
      });
      execFileSync(
        "git",
        ["-c", "protocol.file.allow=always", "submodule", "add", submoduleRepo, "submodule"],
        {
          cwd: repoDir,
          stdio: "pipe",
        },
      );
      execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "Add submodule"], {
        cwd: repoDir,
        stdio: "pipe",
      });
      const { worktreePath } = await createLegacyWorktreeForTest({
        branchName: "with-submodule",
        cwd: repoDir,
        baseBranch: "main",
        worktreeSlug: "with-submodule",
        paseoHome,
      });
      execFileSync("git", ["-c", "protocol.file.allow=always", "submodule", "update", "--init"], {
        cwd: worktreePath,
        stdio: "pipe",
      });

      const remove = () =>
        deletePaseoWorktree({
          cwd: repoDir,
          worktreePath,
          paseoHome,
          force: false,
        });
      if (dirty) {
        const untracked = join(worktreePath, "submodule", "keep.txt");
        writeFileSync(untracked, "keep");
        await expect(remove()).rejects.toThrow("The worktree has uncommitted changes.");
        expect(readFileSync(untracked, "utf8")).toBe("keep");
      } else {
        await remove();
        expect(existsSync(worktreePath)).toBe(false);
      }
    },
  );

  it("deletes a worktree whose .git admin dir has already been removed", async () => {
    const created = await createLegacyWorktreeForTest({
      branchName: "orphan-delete-branch",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "orphan-delete",
      paseoHome,
    });

    removeTempDirSync(join(repoDir, ".git", "worktrees", "orphan-delete"));
    expect(existsSync(created.worktreePath)).toBe(true);

    await deletePaseoWorktree({
      cwd: repoDir,
      worktreePath: created.worktreePath,
      paseoHome,
    });

    expect(existsSync(created.worktreePath)).toBe(false);
  });

  it("does not read a parent repository's HEAD when the worktree has no .git", async () => {
    const directory = join(repoDir, "missing-worktree");
    mkdirSync(directory);
    await expect(readWorktreeHead(directory)).resolves.toBeNull();
  });

  it("keeps a worktree when writing its retention ref fails", async () => {
    const created = await createLegacyWorktreeForTest({
      branchName: "ref-write-failure",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "ref-write-failure",
      paseoHome,
    });
    mkdirSync(join(repoDir, ".git", "refs", "paseo"), { recursive: true });
    writeFileSync(join(repoDir, ".git", "refs", "paseo", "kept-commits"), "blocked\n");

    await expect(
      deletePaseoWorktree({ cwd: repoDir, worktreePath: created.worktreePath, paseoHome }),
    ).rejects.toThrow();
    expect(existsSync(created.worktreePath)).toBe(true);
  });

  it("deletes a worktree when Git reports its source through native and long path spellings", async () => {
    const created = await createLegacyWorktreeForTest({
      branchName: "identity-delete",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "identity-delete",
      paseoHome,
    });
    await deletePaseoWorktree({
      cwd: realpathSync.native(repoDir),
      worktreePath: created.worktreePath,
      paseoHome,
    });
    expect(existsSync(created.worktreePath)).toBe(false);
  });

  it("is idempotent: deleting an already-absent worktree succeeds", async () => {
    const created = await createLegacyWorktreeForTest({
      branchName: "idempotent-delete-branch",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "idempotent-delete",
      paseoHome,
    });

    await deletePaseoWorktree({
      cwd: repoDir,
      worktreePath: created.worktreePath,
      paseoHome,
    });
    expect(existsSync(created.worktreePath)).toBe(false);

    // Second call — nothing left on disk and no admin entry — must not throw.
    await expect(
      deletePaseoWorktree({ cwd: repoDir, worktreePath: created.worktreePath, paseoHome }),
    ).resolves.toBeUndefined();
  });

  it("deletes a worktree when the parent repo root is not available", async () => {
    const created = await createLegacyWorktreeForTest({
      branchName: "no-cwd-branch",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "no-cwd",
      paseoHome,
    });

    const ownership = await isPaseoOwnedWorktreeCwd(created.worktreePath, { paseoHome });
    expect(ownership.allowed).toBe(true);
    expect(ownership.worktreeRoot).toBeTruthy();

    // Simulate the handler path when git has forgotten about the worktree:
    // caller forwards the path-derived worktreesRoot from the ownership check.
    await deletePaseoWorktree({
      cwd: null,
      worktreePath: created.worktreePath,
      worktreesRoot: ownership.worktreeRoot,
      paseoHome,
    });

    expect(existsSync(created.worktreePath)).toBe(false);
  });

  describe("branch-off from a remote-tracking base", () => {
    function git(args: string[], cwd: string): string {
      return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
        cwd,
        encoding: "utf8",
      }).trim();
    }

    // The repo caches <remote>/main at "initial" while the remote itself moves one commit ahead,
    // as when nothing has fetched since someone else pushed.
    function pushPastCachedRemoteRef(remoteName: string): string {
      const remoteDir = join(tempDir, "remote.git");
      git(["clone", "--bare", "-q", repoDir, remoteDir], tempDir);
      git(["remote", "add", remoteName, remoteDir], repoDir);
      git(["fetch", "-q", remoteName], repoDir);

      const pusherDir = join(tempDir, "pusher");
      git(["clone", "-q", remoteDir, pusherDir], tempDir);
      git(["config", "user.email", "test@test.com"], pusherDir);
      git(["config", "user.name", "Test"], pusherDir);
      writeFileSync(join(pusherDir, "file.txt"), "pushed after the last fetch\n");
      git(["commit", "-q", "-am", "remote ahead"], pusherDir);
      git(["push", "-q", "origin", "HEAD:main"], pusherDir);
      return git(["rev-parse", "HEAD"], pusherDir);
    }

    it("starts the new branch at the remote tip, not the cached origin/main", async () => {
      const remoteTip = pushPastCachedRemoteRef("origin");
      const fetchRefspecs = git(["config", "--get-all", "remote.origin.fetch"], repoDir);

      const created = await createLegacyWorktreeForTest({
        branchName: "from-remote-tip",
        cwd: repoDir,
        baseBranch: "origin/main",
        worktreeSlug: "from-remote-tip",
        paseoHome,
      });

      expect(git(["rev-parse", "HEAD"], created.worktreePath)).toBe(remoteTip);
      expect(git(["config", "--get-all", "remote.origin.fetch"], repoDir)).toBe(fetchRefspecs);
    });

    it("refreshes a base on a remote other than origin", async () => {
      const remoteTip = pushPastCachedRemoteRef("team/upstream");

      const created = await createLegacyWorktreeForTest({
        branchName: "from-upstream-tip",
        cwd: repoDir,
        baseBranch: "refs/remotes/team/upstream/main",
        worktreeSlug: "from-upstream-tip",
        paseoHome,
      });

      expect(git(["rev-parse", "HEAD"], created.worktreePath)).toBe(remoteTip);
    });

    it("branches from the cached ref when the remote is unreachable", async () => {
      pushPastCachedRemoteRef("origin");
      const cachedTip = git(["rev-parse", "refs/remotes/origin/main"], repoDir);
      git(["remote", "set-url", "origin", join(tempDir, "missing.git")], repoDir);

      const created = await createLegacyWorktreeForTest({
        branchName: "from-cached-ref",
        cwd: repoDir,
        baseBranch: "origin/main",
        worktreeSlug: "from-cached-ref",
        paseoHome,
      });

      expect(git(["rev-parse", "HEAD"], created.worktreePath)).toBe(cachedTip);
    });

    it("branches from the cached ref when the remote accepts but never answers", async () => {
      pushPastCachedRemoteRef("origin");
      const cachedTip = git(["rev-parse", "refs/remotes/origin/main"], repoDir);
      const silentRemote = await startSilentRemote();
      git(["remote", "set-url", "origin", silentRemote.url], repoDir);

      try {
        const startedAt = Date.now();
        const created = await createLegacyWorktreeForTest({
          branchName: "from-silent-remote",
          cwd: repoDir,
          baseBranch: "origin/main",
          worktreeSlug: "from-silent-remote",
          paseoHome,
        });

        // Clients give up on a create request after 60s, so the fallback has to land well before.
        expect(Date.now() - startedAt).toBeLessThan(30_000);
        // One fetch that was held open until Git's 15s timeout, not an immediate failure.
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(14_000);
        expect(silentRemote.connectionCount()).toBe(1);
        expect(git(["rev-parse", "HEAD"], created.worktreePath)).toBe(cachedTip);
      } finally {
        await silentRemote.close();
      }
    }, 45_000);
  });
});

describe("slugify", () => {
  function expectValidHostnameLabel(label: string): void {
    expect(label.length).toBeGreaterThan(0);
    expect(label.length).toBeLessThanOrEqual(63);
    expect(label).toMatch(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
  }

  it("converts to lowercase kebab-case", () => {
    expect(slugify("Hello World")).toBe("hello-world");
    expect(slugify("FOO_BAR")).toBe("foo-bar");
    expect(slugify("My GREAT App")).toBe("my-great-app");
  });

  it("replaces dots with hyphens", () => {
    expect(slugify("my.app")).toBe("my-app");
    expect(slugify("v1.2.3")).toBe("v1-2-3");
  });

  it("collapses multiple consecutive spaces to one hyphen", () => {
    expect(slugify("feature   cool    stuff")).toBe("feature-cool-stuff");
  });

  it("replaces slashes with hyphens", () => {
    expect(slugify("feature/cool stuff")).toBe("feature-cool-stuff");
    expect(slugify("owner/repo")).toBe("owner-repo");
  });

  it("strips unsupported unicode characters", () => {
    expect(slugify("café")).toBe("caf");
    expect(slugify("日本語")).toBe("");
  });

  it("removes leading and trailing punctuation", () => {
    expect(slugify("-foo-")).toBe("foo");
    expect(slugify("__bar__")).toBe("bar");
    expect(slugify(".baz.")).toBe("baz");
  });

  it("truncates long strings at word boundary", () => {
    const longInput =
      "https-stackoverflow-com-questions-68349031-only-run-actions-on-non-draft-pull-request";
    const result = slugify(longInput);
    expect(result.length).toBeLessThanOrEqual(50);
    expectValidHostnameLabel(result);
    expect(result).toBe("https-stackoverflow-com-questions-68349031-only");
  });

  it("truncates without trailing hyphen when no word boundary", () => {
    const longInput = "a".repeat(60);
    const result = slugify(longInput);
    expect(result.length).toBe(50);
    expect(result.endsWith("-")).toBe(false);
    expectValidHostnameLabel(result);
  });

  it("keeps very long names within the hostname label length limit", () => {
    const result = slugify("Beta Build ".repeat(12));

    expect(result.length).toBeLessThanOrEqual(63);
    expectValidHostnameLabel(result);
  });

  it("returns empty when names collapse to empty", () => {
    expect(slugify("---")).toBe("");
    expect(slugify("***")).toBe("");
    expect(slugify("日本語")).toBe("");
  });

  it("is idempotent for representative inputs", () => {
    const inputs = [
      "my.app",
      "feature/cool stuff",
      "  Café Launch  ",
      "__bar__",
      "Beta Build ".repeat(12),
      "release***candidate",
    ];

    for (const input of inputs) {
      const slug = slugify(input);
      expect(slugify(slug)).toBe(slug);
    }
  });
});
