#!/usr/bin/env npx tsx

/**
 * Phase 11: Wait Command Tests
 *
 * Tests the wait command - waiting for an agent to become idle (top-level command).
 */

import assert from "node:assert";
import { runPaseoCli, startTestDaemon } from "./helpers/test-daemon.ts";

console.log("=== Wait Command Tests ===\n");

{
  // Test 13: wait reports AGENT_NOT_FOUND for an unknown ID
  {
    console.log("Test 13: wait reports AGENT_NOT_FOUND for an unknown ID");
    const daemon = await startTestDaemon();
    try {
      const result = await runPaseoCli(daemon, [
        "wait",
        "does-not-exist",
        "--host",
        `127.0.0.1:${daemon.port}`,
        "--json",
      ]);
      assert.notStrictEqual(result.exitCode, 0, "wait should fail for an unknown ID");
      const { error } = JSON.parse(result.stderr);
      assert.strictEqual(error.code, "AGENT_NOT_FOUND", result.stderr);
      assert.match(error.details, /paseo ls/);
    } finally {
      await daemon.stop();
    }
    console.log("✓ wait reports AGENT_NOT_FOUND for an unknown ID\n");
  }
}

console.log("=== All wait tests passed ===");
