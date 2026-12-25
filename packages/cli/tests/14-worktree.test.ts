#!/usr/bin/env npx tsx

/**
 * Phase 14: Worktree Command Tests
 *
 * Tests the worktree commands for managing Paseo-managed git worktrees.
 * Since daemon may not be running, we test both:
 * - Help and argument parsing
 * - Graceful error handling when daemon not running
 * - All flags are accepted
 *
 * Tests:
 * - worktree --help shows subcommands
 * - worktree ls --help shows options
 * - worktree ls handles daemon not running
 * - worktree archive --help shows options
 * - worktree archive requires name argument
 * - worktree archive handles daemon not running
 */

import assert from "node:assert";
import { getAvailablePort } from "./helpers/network.ts";
import { $ } from "zx";
import { mkdtemp, rm, mkdir, realpath, writeFile } from "fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { runPaseoCli, startTestDaemon, type TestDaemonContext } from "./helpers/test-daemon.ts";
import { tmpdir } from "os";
import { join } from "path";

$.verbose = false;

console.log("=== Worktree Command Tests ===\n");

// Allocate an unused endpoint for connection-error and argument-validation checks.
const port = await getAvailablePort();
const paseoHome = await mkdtemp(join(tmpdir(), "paseo-test-home-"));

try {
  // Test 1: worktree --help shows subcommands
  {
    console.log("Test 1: worktree --help shows subcommands");
    const result = await $`npx paseo worktree --help`.nothrow();
    assert.strictEqual(result.exitCode, 0, "worktree --help should exit 0");
    assert(result.stdout.includes("ls"), "help should mention ls subcommand");
    assert(result.stdout.includes("archive"), "help should mention archive subcommand");
    console.log("✓ worktree --help shows subcommands\n");
  }

  // Test 2: worktree ls --help shows options
  {
    console.log("Test 2: worktree ls --help shows options");
    const result = await $`npx paseo worktree ls --help`.nothrow();
    assert.strictEqual(result.exitCode, 0, "worktree ls --help should exit 0");
    assert(result.stdout.includes("--host"), "help should mention --host option");
    assert(result.stdout.includes("--cwd"), "help should mention --cwd option");
    console.log("✓ worktree ls --help shows options\n");
  }

  // Test 3: worktree ls handles daemon not running
  {
    console.log("Test 3: worktree ls handles daemon not running");
    const result =
      await $`PASEO_HOME=${paseoHome} npx paseo --host localhost:${port} worktree ls`.nothrow();
    // Should fail because daemon not running
    assert.notStrictEqual(result.exitCode, 0, "should fail when daemon not running");
    const output = result.stdout + result.stderr;
    const hasError =
      output.toLowerCase().includes("daemon") ||
      output.toLowerCase().includes("connect") ||
      output.toLowerCase().includes("cannot");
    assert(hasError, "error message should mention connection issue");
    console.log("✓ worktree ls handles daemon not running\n");
  }

  // Test 4: worktree ls with --host flag is accepted
  {
    console.log("Test 4: worktree ls with --host flag is accepted");
    const result =
      await $`PASEO_HOME=${paseoHome} npx paseo --host localhost:${port} worktree ls --host localhost:${port}`.nothrow();
    const output = result.stdout + result.stderr;
    assert(!output.includes("unknown option"), "should accept --host flag");
    assert(!output.includes("error: option"), "should not have option parsing error");
    console.log("✓ worktree ls with --host flag is accepted\n");
  }

  // Test 5: worktree archive --help shows options
  {
    console.log("Test 5: worktree archive --help shows options");
    const result = await $`npx paseo worktree archive --help`.nothrow();
    assert.strictEqual(result.exitCode, 0, "worktree archive --help should exit 0");
    assert(result.stdout.includes("--host"), "help should mention --host option");
    assert(result.stdout.includes("--cwd"), "help should mention --cwd option");
    assert(result.stdout.includes("<name>"), "help should mention required name argument");
    assert(result.stdout.includes("--force"), "help should mention --force option");
    assert.match(result.stdout, /\bkeep(?:s|ing)?\s+the branch\b/i);
    console.log("✓ worktree archive --help shows options\n");
  }

  // Test 6: worktree archive requires name argument
  {
    console.log("Test 6: worktree archive requires name argument");
    const result =
      await $`PASEO_HOME=${paseoHome} npx paseo --host localhost:${port} worktree archive`.nothrow();
    assert.notStrictEqual(result.exitCode, 0, "should fail without name");
    const output = result.stdout + result.stderr;
    const hasError =
      output.toLowerCase().includes("missing") ||
      output.toLowerCase().includes("required") ||
      output.toLowerCase().includes("argument");
    assert(hasError, "error should mention missing argument");
    console.log("✓ worktree archive requires name argument\n");
  }

  // Test 7: worktree archive handles daemon not running
  {
    console.log("Test 7: worktree archive handles daemon not running");
    const result =
      await $`PASEO_HOME=${paseoHome} npx paseo --host localhost:${port} worktree archive test-worktree`.nothrow();
    // Should fail because daemon not running
    assert.notStrictEqual(result.exitCode, 0, "should fail when daemon not running");
    const output = result.stdout + result.stderr;
    const hasError =
      output.toLowerCase().includes("daemon") ||
      output.toLowerCase().includes("connect") ||
      output.toLowerCase().includes("cannot");
    assert(hasError, "error message should mention connection issue");
    console.log("✓ worktree archive handles daemon not running\n");
  }

  // Test 8: worktree archive with name and --host flag is accepted
  {
    console.log("Test 8: worktree archive with name and --host flag is accepted");
    const result =
      await $`PASEO_HOME=${paseoHome} npx paseo --host localhost:${port} worktree archive test-worktree --host localhost:${port}`.nothrow();
    const output = result.stdout + result.stderr;
    assert(!output.includes("unknown option"), "should accept --host flag");
    assert(!output.includes("error: option"), "should not have option parsing error");
    console.log("✓ worktree archive with name and --host flag is accepted\n");
  }

  // Test 9: -q (quiet) flag is accepted with worktree ls
  {
    console.log("Test 9: -q (quiet) flag is accepted with worktree ls");
    const result =
      await $`PASEO_HOME=${paseoHome} npx paseo --host localhost:${port} -q worktree ls`.nothrow();
    const output = result.stdout + result.stderr;
    assert(!output.includes("unknown option"), "should accept -q flag");
    assert(!output.includes("error: option"), "should not have option parsing error");
    console.log("✓ -q (quiet) flag is accepted with worktree ls\n");
  }

  // Test 10: --json flag is accepted with worktree ls
  {
    console.log("Test 10: --json flag is accepted with worktree ls");
    const result =
      await $`PASEO_HOME=${paseoHome} npx paseo --host localhost:${port} worktree ls --json`.nothrow();
    const output = result.stdout + result.stderr;
    assert(!output.includes("unknown option"), "should accept --json flag");
    assert(!output.includes("error: option"), "should not have option parsing error");
    console.log("✓ --json flag is accepted with worktree ls\n");
  }

  // Test 11: paseo --help keeps the compatibility command hidden
  {
    console.log("Test 11: paseo --help hides worktree compatibility command");
    const result = await $`npx paseo --help`.nothrow();
    assert.strictEqual(result.exitCode, 0, "paseo --help should exit 0");
    assert(!result.stdout.includes("worktree"), "help should not advertise worktree subcommand");
    console.log("✓ paseo --help hides worktree compatibility command\n");
  }
} finally {
  // Clean up temp directory
  await rm(paseoHome, { recursive: true, force: true });
}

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
