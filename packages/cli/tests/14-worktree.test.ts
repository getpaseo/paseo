#!/usr/bin/env npx tsx

/**
 * Phase 14: Worktree Command Tests
 *
 * Tests the worktree commands for managing Paseo-managed git worktrees.
 */

import assert from "node:assert";
import { mkdtemp, rm, mkdir, realpath, writeFile } from "fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { runPaseoCli, startTestDaemon, type TestDaemonContext } from "./helpers/test-daemon.ts";
import { tmpdir } from "os";
import { join } from "path";

console.log("=== Worktree Command Tests ===\n");

// Exercise repository selection through the real CLI and daemon. An empty
// request used to fail before Git could inspect even a valid repository.
const fixtureDir = await mkdtemp(join(tmpdir(), "paseo-worktree-test-"));
const repo = join(fixtureDir, "repository");
const git = promisify(execFile);
let daemon: TestDaemonContext | undefined;
try {
  await mkdir(repo);
  await git("git", ["init", "-b", "main", repo]);
  await git("git", [
    "-C",
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "Initial commit",
  ]);

  const home = join(await realpath(fixtureDir), "home");
  await mkdir(home);
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ version: 1, worktrees: { root: home + "-worktrees" } }),
  );
  // With an explicit endpoint, relative paths resolve from the daemon cwd.
  daemon = await startTestDaemon({ cwd: repo, paseoHome: home, workDir: repo });

  const initial = await runPaseoCli(daemon, ["worktree", "ls", "--cwd", "./repository", "--json"], {
    cwd: fixtureDir,
  });
  assert.strictEqual(initial.exitCode, 0, initial.stderr);
  assert.deepStrictEqual(JSON.parse(initial.stdout), []);

  const created = await runPaseoCli(
    daemon,
    [
      "worktree",
      "create",
      "--cwd",
      "./repository",
      "--mode",
      "branch-off",
      "--new-branch",
      "topic",
      "--base",
      "main",
      "--json",
    ],
    { cwd: fixtureDir },
  );
  assert.strictEqual(created.exitCode, 0, created.stderr);
  const { worktreePath } = JSON.parse(created.stdout);
  const source = await git("git", ["-C", repo, "rev-parse", "HEAD"]);
  const checkout = await git("git", ["-C", worktreePath, "rev-parse", "HEAD"]);
  assert.strictEqual(checkout.stdout, source.stdout);

  for (const args of [
    ["worktree", "ls", "--json"],
    ["worktree", "ls", "--cwd", repo, "--json"],
    ["worktree", "ls", "--cwd", "./repository", "--json"],
    ["worktree", "ls", "--host", `127.0.0.1:${daemon.port}`, "--cwd", ".", "--json"],
  ]) {
    const explicit = args.includes("--cwd");
    const result = await runPaseoCli(daemon, args, {
      cwd: explicit ? fixtureDir : repo,
      env: { FORCE_COLOR: undefined },
    });
    assert.strictEqual(result.exitCode, 0, result.stderr);
    assert.deepStrictEqual(
      JSON.parse(result.stdout).map((row: { cwd: string }) => row.cwd),
      [worktreePath],
    );
  }

  for (const args of [
    ["worktree", "archive", "missing", "--json"],
    ["worktree", "archive", "missing", "--cwd", repo, "--json"],
    ["worktree", "archive", "missing", "--cwd", "./repository", "--json"],
    [
      "worktree",
      "archive",
      "missing",
      "--host",
      `127.0.0.1:${daemon.port}`,
      "--cwd",
      ".",
      "--json",
    ],
  ]) {
    const result = await runPaseoCli(daemon, args, {
      cwd: args.includes("--cwd") ? fixtureDir : repo,
      env: { FORCE_COLOR: undefined },
    });
    assert.notStrictEqual(result.exitCode, 0);
    assert.strictEqual(JSON.parse(result.stderr).error.code, "WORKTREE_NOT_FOUND", result.stderr);
  }
} finally {
  try {
    await daemon?.stop();
  } finally {
    await rm(fixtureDir, { recursive: true, force: true });
  }
}

console.log("=== All worktree tests passed ===");
