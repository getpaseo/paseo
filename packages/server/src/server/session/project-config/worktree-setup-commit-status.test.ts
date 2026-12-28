import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { PaseoConfigRaw } from "@getpaseo/protocol/paseo-config-schema";
import { startGitCommandMetrics, stopGitCommandMetrics } from "../../../utils/run-git-command.js";
import { hasUncommittedWorktreeSetupChanges } from "./worktree-setup-commit-status.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeGitRepo(config?: PaseoConfigRaw): string {
  const repoRoot = realpathSync(mkdtempSync(join(tmpdir(), "worktree-setup-status-test-")));
  tempDirs.push(repoRoot);
  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot });
  execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: repoRoot });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoRoot });
  writeFileSync(join(repoRoot, "README.md"), "test\n");
  if (config) writeConfig(repoRoot, config);
  execFileSync("git", ["add", "."], { cwd: repoRoot });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repoRoot });
  return repoRoot;
}

function writeConfig(repoRoot: string, config: PaseoConfigRaw): void {
  writeFileSync(join(repoRoot, "paseo.json"), `${JSON.stringify(config, null, 2)}\n`);
}

describe("worktree setup commit status", () => {
  test("reports matching committed setup as clean", async () => {
    const repoRoot = makeGitRepo({ worktree: { setup: "npm ci" } });
    await expect(
      hasUncommittedWorktreeSetupChanges({
        repoRoot,
        currentConfig: { worktree: { setup: "npm ci" } },
      }),
    ).resolves.toBe(false);
  });

  test("reads a committed config saved with a UTF-8 byte order mark", async () => {
    const repoRoot = makeGitRepo();
    writeFileSync(join(repoRoot, "paseo.json"), '\uFEFF{"worktree":{"setup":"npm ci"}}\n');
    execFileSync("git", ["add", "paseo.json"], { cwd: repoRoot });
    execFileSync("git", ["commit", "-m", "config"], { cwd: repoRoot });

    await expect(
      hasUncommittedWorktreeSetupChanges({
        repoRoot,
        currentConfig: { worktree: { setup: "npm ci" } },
      }),
    ).resolves.toBe(false);
  });

  test("reports modified and staged setup as uncommitted", async () => {
    const repoRoot = makeGitRepo({ worktree: { setup: "npm ci" } });
    const currentConfig = { worktree: { setup: "npm install" } };
    writeConfig(repoRoot, currentConfig);
    await expect(hasUncommittedWorktreeSetupChanges({ repoRoot, currentConfig })).resolves.toBe(
      true,
    );

    execFileSync("git", ["add", "paseo.json"], { cwd: repoRoot });
    await expect(hasUncommittedWorktreeSetupChanges({ repoRoot, currentConfig })).resolves.toBe(
      true,
    );
  });

  test("reports an untracked config with setup as uncommitted", async () => {
    const repoRoot = makeGitRepo();
    const currentConfig = { worktree: { setup: "npm ci" } };
    writeConfig(repoRoot, currentConfig);
    await expect(hasUncommittedWorktreeSetupChanges({ repoRoot, currentConfig })).resolves.toBe(
      true,
    );
  });

  test("ignores representation-only and unrelated config changes", async () => {
    const repoRoot = makeGitRepo({
      worktree: { setup: "npm ci", teardown: "echo old" },
      scripts: { dev: { command: "npm run dev" } },
    });
    const currentConfig = {
      worktree: { setup: ["npm ci"], teardown: "echo new" },
      scripts: { dev: { command: "npm run start" } },
      metadataGeneration: { branchName: { instructions: "Use fix/" } },
    };
    writeConfig(repoRoot, currentConfig);
    await expect(hasUncommittedWorktreeSetupChanges({ repoRoot, currentConfig })).resolves.toBe(
      false,
    );
  });

  test("resolves paseo.json relative to a nested project root", async () => {
    const repoRoot = makeGitRepo();
    const projectRoot = join(repoRoot, "packages", "app");
    mkdirSync(projectRoot, { recursive: true });
    writeConfig(projectRoot, { worktree: { setup: "npm ci" } });
    execFileSync("git", ["add", "packages/app/paseo.json"], { cwd: repoRoot });
    execFileSync("git", ["commit", "-m", "add nested config"], { cwd: repoRoot });
    const currentConfig = { worktree: { setup: "npm install" } };
    writeConfig(projectRoot, currentConfig);
    await expect(
      hasUncommittedWorktreeSetupChanges({ repoRoot: projectRoot, currentConfig }),
    ).resolves.toBe(true);
  });

  test("skips git spawns on non-git directories", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-wt-setup-nogit-"));
    tempDirs.push(dir);

    startGitCommandMetrics();
    try {
      await expect(
        hasUncommittedWorktreeSetupChanges({ repoRoot: dir, currentConfig: null }),
      ).rejects.toThrow();
    } finally {
      const metrics = stopGitCommandMetrics();
      expect(metrics.commands).toHaveLength(0);
    }
  });

  test("coalesces cold git reads to 1 spawn, hits cache on unchanged HEAD, and invalidates on commit", async () => {
    const repo = makeGitRepo({ worktree: { setup: "echo v1" } });

    startGitCommandMetrics();
    const [matchesCommitted, differsFromCommitted] = await Promise.all([
      hasUncommittedWorktreeSetupChanges({
        repoRoot: repo,
        currentConfig: { worktree: { setup: "echo v1" } },
      }),
      hasUncommittedWorktreeSetupChanges({
        repoRoot: repo,
        currentConfig: { worktree: { setup: "echo v2" } },
      }),
    ]);
    const coldMetrics = stopGitCommandMetrics();
    expect(matchesCommitted).toBe(false);
    expect(differsFromCommitted).toBe(true);
    expect(coldMetrics.commands.length).toBeLessThanOrEqual(1);

    startGitCommandMetrics();
    expect(
      await hasUncommittedWorktreeSetupChanges({
        repoRoot: repo,
        currentConfig: { worktree: { setup: "echo v2" } },
      }),
    ).toBe(true);
    expect(stopGitCommandMetrics().commands).toHaveLength(0);

    // Move HEAD with a committed update: cache must invalidate immediately.
    writeConfig(repo, { worktree: { setup: "echo v2" } });
    execFileSync("git", ["add", "paseo.json"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "update setup"], { cwd: repo });

    startGitCommandMetrics();
    expect(
      await hasUncommittedWorktreeSetupChanges({
        repoRoot: repo,
        currentConfig: { worktree: { setup: "echo v2" } },
      }),
    ).toBe(false);
    expect(stopGitCommandMetrics().commands.length).toBeLessThanOrEqual(1);
  });

  test("handles nested subdirectory and linked worktrees with <= 1 git spawn", async () => {
    const repo = makeGitRepo();
    const wt = mkdtempSync(join(tmpdir(), "paseo-wt-setup-linked-"));
    tempDirs.push(wt);
    rmSync(wt, { recursive: true, force: true });

    mkdirSync(join(repo, "apps/web"), { recursive: true });
    writeConfig(join(repo, "apps/web"), { worktree: { setup: "npm run build" } });
    execFileSync("git", ["add", "apps/web/paseo.json"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "nested config"], { cwd: repo });
    execFileSync("git", ["worktree", "add", "-b", "wt-branch", wt], { cwd: repo });

    startGitCommandMetrics();
    expect(
      await hasUncommittedWorktreeSetupChanges({
        repoRoot: join(repo, "apps/web"),
        currentConfig: { worktree: { setup: "npm run build" } },
      }),
    ).toBe(false);
    expect(stopGitCommandMetrics().commands.length).toBeLessThanOrEqual(1);

    startGitCommandMetrics();
    expect(
      await hasUncommittedWorktreeSetupChanges({
        repoRoot: join(wt, "apps/web"),
        currentConfig: { worktree: { setup: "npm run test" } },
      }),
    ).toBe(true);
    expect(stopGitCommandMetrics().commands.length).toBeLessThanOrEqual(1);
  });

  test("handles symlinked .git directories without losing setup status", async () => {
    const repo = makeGitRepo({ worktree: { setup: "npm ci" } });
    const symlinkRepo = mkdtempSync(join(tmpdir(), "paseo-wt-setup-symgit-"));
    tempDirs.push(symlinkRepo);
    symlinkSync(join(repo, ".git"), join(symlinkRepo, ".git"));

    expect(
      await hasUncommittedWorktreeSetupChanges({
        repoRoot: symlinkRepo,
        currentConfig: { worktree: { setup: "npm ci" } },
      }),
    ).toBe(false);
    expect(
      await hasUncommittedWorktreeSetupChanges({
        repoRoot: symlinkRepo,
        currentConfig: { worktree: { setup: "npm test" } },
      }),
    ).toBe(true);
  });

  test("resolves uncommitted setup changes when repoRoot is a symlink to a subdirectory inside a repo", async () => {
    const repo = makeGitRepo();
    mkdirSync(join(repo, "apps/web"), { recursive: true });
    writeFileSync(
      join(repo, "apps/web/paseo.json"),
      JSON.stringify({ worktree: { setup: "npm run build" } }),
    );
    execFileSync("git", ["add", "apps/web/paseo.json"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "nested config"], { cwd: repo });

    const shortcutParent = mkdtempSync(join(tmpdir(), "paseo-wt-setup-shortcut-"));
    tempDirs.push(shortcutParent);
    const shortcutPath = join(shortcutParent, "web-shortcut");
    symlinkSync(join(repo, "apps/web"), shortcutPath, "junction");

    expect(
      await hasUncommittedWorktreeSetupChanges({
        repoRoot: shortcutPath,
        currentConfig: { worktree: { setup: "npm run build" } },
      }),
    ).toBe(false);
    expect(
      await hasUncommittedWorktreeSetupChanges({
        repoRoot: shortcutPath,
        currentConfig: { worktree: { setup: "npm run test" } },
      }),
    ).toBe(true);
  });
});
