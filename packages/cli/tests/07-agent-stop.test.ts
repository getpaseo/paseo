#!/usr/bin/env npx tsx

/**
 * Phase 6: Stop Command Tests
 *
 * Tests the stop command - interrupting agents (no-op if idle) (top-level command).
 */

import assert from "node:assert";
import { runPaseoCli, startTestDaemon } from "./helpers/test-daemon.ts";

console.log("=== Stop Command Tests ===\n");

{
  {
    console.log("Test 9: stop reports AGENT_NOT_FOUND for an unknown ID");
    const daemon = await startTestDaemon();
    try {
      const result = await runPaseoCli(daemon, [
        "agent",
        "stop",
        "does-not-exist",
        "--host",
        `127.0.0.1:${daemon.port}`,
        "--json",
      ]);
      assert.notStrictEqual(result.exitCode, 0, "stop should fail for an unknown ID");
      const { error } = JSON.parse(result.stderr);
      assert.strictEqual(error.code, "AGENT_NOT_FOUND", result.stderr);
      assert.match(error.details, /paseo ls/);
    } finally {
      await daemon.stop();
    }
    console.log("✓ stop reports AGENT_NOT_FOUND for an unknown ID\n");
  }
}

console.log("=== All stop tests passed ===");
