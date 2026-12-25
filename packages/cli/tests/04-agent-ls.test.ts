#!/usr/bin/env npx tsx

/**
 * Host selector routing through the built CLI: which endpoint `ls` connects to
 * and what it reports when the connection fails.
 */

import assert from "node:assert";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { getAvailablePort } from "./helpers/network.ts";
import { runLocalPaseo } from "./helpers/local-cli.ts";

console.log("=== Host Selector Tests ===\n");

// An unused endpoint, for connection errors.
const port = await getAvailablePort();
const paseoHome = await mkdtemp(join(tmpdir(), "paseo-test-home-"));

try {
  // Test 1: global --host reaches the command handler
  {
    console.log("Test 1: global --host targets the requested daemon");
    const host = `localhost:${port}`;
    const result = await runLocalPaseo(["--host", host, "ls"], {
      PASEO_HOST: "localhost:1",
      PASEO_HOME: paseoHome,
    });
    const output = result.stdout + result.stderr;
    assert.notStrictEqual(result.exitCode, 0, "should fail when the selected daemon is absent");
    assert(output.includes(host), "connection error should name the global host");
    assert.match(output, /Check the selected endpoint and credentials/);
    console.log("✓ global --host targets the requested daemon\n");
  }

  // Test 2: a bare endpoint that returns HTTP 400 gets TLS guidance
  {
    console.log("Test 2: an HTTP 400 endpoint gets TLS guidance");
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
    } finally {
      server.close();
    }
  }

  // Test 3: conflicting explicit --host selectors are rejected
  {
    console.log("Test 3: conflicting explicit --host selectors are rejected");
    const firstHost = `localhost:${port}`;
    // Guarantee a distinct second selector: `port` is unbound, so a second getAvailablePort()
    // call can hand back the same port and turn this into a non-conflicting duplicate.
    const conflictingPort = port === 65535 ? port - 1 : port + 1;
    const lastHost = `localhost:${conflictingPort}`;
    const result = await runLocalPaseo(["--host", firstHost, "ls", "--host", lastHost]);
    const output = result.stdout + result.stderr;
    assert.notStrictEqual(result.exitCode, 0, "should reject conflicting explicit selectors");
    assert(
      output.includes("Conflicting duplicate --host selectors."),
      "should report the selector conflict",
    );
    assert(
      !output.includes("Cannot connect"),
      "must reject the selectors before attempting a connection",
    );
    console.log("✓ conflicting explicit --host selectors are rejected\n");
  }
} finally {
  // Clean up temp directory
  await rm(paseoHome, { recursive: true, force: true });
}

console.log("=== All host selector tests passed ===");
