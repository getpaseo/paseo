#!/usr/bin/env npx tsx

/**
 * Delete Command Tests
 *
 * Tests the delete command - hard-deleting agents (interrupt if running first).
 */

import assert from "node:assert";
import { createTempDirs, runPaseoCli, startTestDaemon } from "./helpers/test-daemon.ts";
import { mkdir, rm, writeFile } from "fs/promises";
import { join } from "path";

console.log("=== Delete Command Tests ===\n");

{
  {
    console.log("Test 9: delete reports AGENT_NOT_FOUND for an unknown ID");
    const daemon = await startTestDaemon();
    try {
      const result = await runPaseoCli(daemon, [
        "agent",
        "delete",
        "does-not-exist",
        "--host",
        `127.0.0.1:${daemon.port}`,
        "--json",
      ]);
      assert.notStrictEqual(result.exitCode, 0, "delete should fail for an unknown ID");
      const { error } = JSON.parse(result.stderr);
      assert.strictEqual(error.code, "AGENT_NOT_FOUND", result.stderr);
      assert.match(error.details, /paseo ls/);
    } finally {
      await daemon.stop();
    }
    console.log("✓ delete reports AGENT_NOT_FOUND for an unknown ID\n");
  }

  {
    console.log(
      "Test 10: conflicts preserve both agents and directory deletion removes only its match",
    );
    const missingId = "11111111-2222-4333-8444-555555555555";
    const titledId = "c9a97e5d-4a92-4646-a016-53032146d0a1";
    const dirs = await createTempDirs();
    const otherId = "99999999-2222-4333-8444-555555555555";
    await mkdir(dirs.workDir + "-other");
    for (const [id, cwd, title] of [
      [titledId, dirs.workDir, missingId],
      [otherId, dirs.workDir + "-other", "Other project"],
    ] as const) {
      await writeFile(
        join(dirs.paseoHome, "agents", `${id}.json`),
        JSON.stringify(
          {
            id,
            provider: "codex",
            cwd,
            createdAt: "2026-09-03T18:29:21.949Z",
            updatedAt: "2026-09-03T18:29:21.949Z",
            title,
            labels: {},
            lastStatus: "closed",
          },
          null,
          2,
        ),
      );
    }
    const daemon = await startTestDaemon(dirs);
    const host = `127.0.0.1:${daemon.port}`;
    try {
      for (const command of ["inspect", "delete"]) {
        const result = await runPaseoCli(daemon, [
          "agent",
          command,
          missingId,
          "--json",
          "--host",
          host,
        ]);
        assert.strictEqual(result.exitCode, 1, `${command}: ${result.stdout}`);
        assert.strictEqual(
          JSON.parse(result.stderr).error.code,
          "AGENT_NOT_FOUND",
          `${command}: ${result.stderr}`,
        );
      }

      for (const args of [
        ["--cwd", dirs.workDir, "--all"],
        [missingId, "--all"],
        [missingId, "--cwd", dirs.workDir],
      ]) {
        for (const command of ["delete", "stop"]) {
          const result = await runPaseoCli(daemon, [command, ...args, "--json"]);
          assert.strictEqual(result.exitCode, 1, result.stdout);
          assert.strictEqual(
            JSON.parse(result.stderr).error.code,
            "INVALID_OPTIONS",
            result.stderr,
          );
        }
      }

      const deleted = await runPaseoCli(daemon, ["delete", "--cwd", dirs.workDir, "--json"]);
      assert.strictEqual(deleted.exitCode, 0, deleted.stderr);
      assert.deepStrictEqual(JSON.parse(deleted.stdout).agentIds, [titledId]);

      const other = await runPaseoCli(daemon, [
        "agent",
        "inspect",
        otherId,
        "--json",
        "--host",
        host,
      ]);
      assert.strictEqual(other.exitCode, 0, other.stderr);
      assert.strictEqual(JSON.parse(other.stdout).Id, otherId);
    } finally {
      await daemon.stop();
      await rm(dirs.workDir + "-other", { recursive: true, force: true });
    }
    console.log("✓ conflicts preserve both agents and directory deletion removes only its match\n");
  }
}

console.log("=== All delete tests passed ===");
