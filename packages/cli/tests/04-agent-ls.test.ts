#!/usr/bin/env npx tsx

/**
 * Phase 3: LS Command Tests
 *
 * Tests the ls command - listing agents (top-level command).
 */

import assert from "node:assert";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { getAvailablePort } from "./helpers/network.ts";
import { runLocalPaseo } from "./helpers/local-cli.ts";

console.log("=== LS Command Tests ===\n");

// Allocate an unused endpoint for connection-error checks.
const port = await getAvailablePort();
const paseoHome = await mkdtemp(join(tmpdir(), "paseo-test-home-"));

try {
  // Test 10: global --host reaches the command handler
  {
    console.log("Test 10: global --host targets the requested daemon");
    const host = `localhost:${port}`;
    const result = await runLocalPaseo(["--host", host, "ls"], {
      PASEO_HOST: "localhost:1",
      PASEO_HOME: paseoHome,
    });
    const output = result.stdout + result.stderr;
    assert.notStrictEqual(result.exitCode, 0, "should fail when the selected daemon is absent");
    assert(output.includes(host), "connection error should name the global host");
    console.log("✓ global --host targets the requested daemon\n");
  }

  // Test 11: a bare endpoint that returns HTTP 400 gets TLS guidance
  {
    const server = createServer((_request, response) => {
      response.writeHead(400).end();
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      assert(address && typeof address !== "string");
      const host = `127.0.0.1:${address.port}`;
      const result = await runLocalPaseo(["--host", host, "ls"], { PASEO_HOME: paseoHome });
      assert.strictEqual(result.exitCode, 1);
      assert.match(result.stderr, /Unexpected server response: 400/);
      assert(result.stderr.includes(`If this endpoint uses TLS, use wss://${host}`));

      const portOnly = await runLocalPaseo(["--host", String(address.port), "ls"], {
        PASEO_HOME: paseoHome,
      });
      assert.strictEqual(portOnly.exitCode, 1);
      assert.match(portOnly.stderr, /Unexpected server response: 400/);
      assert(portOnly.stderr.includes(`If this endpoint uses TLS, use wss://${host}`));

      const explicit = await runLocalPaseo(["--host", `ws://${host}`, "ls"], {
        PASEO_HOME: paseoHome,
      });
      assert.strictEqual(explicit.exitCode, 1);
      assert.match(explicit.stderr, /Unexpected server response: 400/);
      assert(!explicit.stderr.includes("If this endpoint uses TLS"));
      const help = await runLocalPaseo(["ls", "--help"]);
      assert.strictEqual(help.exitCode, 0);
      assert.match(help.stdout, /For TLS, use\s+wss:\/\/host:port/);
    } finally {
      server.close();
    }
  }
} finally {
  // Clean up temp directory
  await rm(paseoHome, { recursive: true, force: true });
}

console.log("=== All ls tests passed ===");
