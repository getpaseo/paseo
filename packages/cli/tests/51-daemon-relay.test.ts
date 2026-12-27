#!/usr/bin/env npx tsx

/** Relay status and `daemon config` relay settings against a real daemon and a local relay. */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { startLocalRelayBridge } from "../../server/src/server/test-utils/local-relay.ts";
import { createE2ETestContext } from "./helpers/test-daemon.ts";

console.log("=== Daemon Relay ===\n");

type Context = Awaited<ReturnType<typeof createE2ETestContext>>;

async function ok(context: Context, args: string[]): Promise<string> {
  const result = await context.paseo(args);
  assert.equal(result.exitCode, 0, `paseo ${args.join(" ")}\n${result.stdout}${result.stderr}`);
  return result.stdout;
}

async function config(context: Context, args: string[]) {
  return JSON.parse(await ok(context, ["daemon", "config", ...args, "--json"]));
}

async function refused(context: Context, args: string[]) {
  const before = await readConfig(context);
  const result = await context.paseo(["daemon", "config", ...args, "--json"]);
  assert.equal(result.exitCode, 1, result.stdout);
  assert.deepEqual(await readConfig(context), before, "a refused edit must not be saved");
  return JSON.parse(result.stderr).error;
}

async function readConfig(context: Context) {
  return JSON.parse(await readFile(join(context.paseoHome, "config.json"), "utf8"));
}

/**
 * The `relay:` line of human `daemon status` output and the indented lines under it.
 * A new daemon can miss the status deadline while it first looks for providers, so ask again.
 */
async function relayBlock(
  context: Context,
  { target = [], state }: { target?: string[]; state?: string } = {},
): Promise<string[]> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const lines = (await ok(context, ["daemon", "status", ...target])).split("\n");
    const start = lines.findIndex((line) => line.startsWith("relay:"));
    if (start !== -1 && (!state || lines[start] === `relay: ${state}`)) {
      const end = lines.findIndex((line, index) => index > start && !line.startsWith("  "));
      return lines.slice(start, end === -1 ? undefined : end);
    }
    assert.ok(Date.now() < deadline, `relay never reported ${state ?? ""}:\n${lines.join("\n")}`);
  }
}

async function testLiveSettings() {
  const relay = await startLocalRelayBridge();
  // An empty variable lifts the relay lock that test daemons start with.
  const context = await createE2ETestContext({ env: { PASEO_RELAY_ENABLED: "" } });
  const endpoint = `127.0.0.1:${relay.port}`;
  let relayClosed = false;
  try {
    console.log("Test 1: status reports a relay that is off");
    assert.deepEqual(await relayBlock(context), ["relay: off"]);

    console.log("Test 2: a URL is saved as host:port and applied without a restart");
    const saved = await config(context, [
      "set",
      "daemon.relay.endpoint",
      `http://${endpoint.toUpperCase()}/ws`,
    ]);
    assert.ok(saved.appliedPaths.includes("daemon.relay.endpoint"), JSON.stringify(saved));
    assert.deepEqual(saved.restartRequiredPaths, []);
    assert.deepEqual((await readConfig(context)).daemon.relay, {
      enabled: false,
      endpoint,
      useTls: false,
    });

    console.log("Test 3: status follows the connection to the custom relay");
    await config(context, ["set", "daemon.relay.enabled", "true"]);
    assert.deepEqual(await relayBlock(context, { state: "connected" }), [
      "relay: connected",
      `  endpoint: ws://${endpoint}`,
    ]);
    const json = JSON.parse(await ok(context, ["daemon", "status", "--json"]));
    assert.equal(json.relay.state, "connected");
    assert.equal(json.relay.endpoint, endpoint);

    console.log("Test 4: status counts the clients connected over the relay");
    const offer = JSON.parse(await ok(context, ["daemon", "pair", "--json"])).url;
    assert.deepEqual(await relayBlock(context, { target: ["--host", offer] }), [
      "relay: connected",
      `  endpoint: ws://${endpoint}`,
      "  connected clients: 1",
    ]);

    console.log("Test 5: a separate public address is saved and shown");
    await config(context, ["set", "daemon.relay.publicEndpoint", "wss://relay.example.test"]);
    assert.equal((await readConfig(context)).daemon.relay.publicEndpoint, "relay.example.test:443");
    assert.equal((await readConfig(context)).daemon.relay.publicUseTls, true);
    assert.deepEqual(await relayBlock(context), [
      "relay: connected",
      `  endpoint: ws://${endpoint}`,
      "  public endpoint: wss://relay.example.test:443",
    ]);

    console.log("Test 6: an unusable address is refused");
    const invalid = await refused(context, [
      "set",
      "daemon.relay.endpoint",
      "relay.example.test:99999",
    ]);
    assert.equal(invalid.code, "INVALID_RELAY_ENDPOINT");
    assert.equal(
      invalid.message,
      'Invalid daemon.relay.endpoint "relay.example.test:99999". Port must be between 1 and 65535.',
    );

    console.log("Test 7: status reports why the relay cannot be reached");
    await relay.close();
    relayClosed = true;
    const failed = await relayBlock(context, { state: "error" });
    assert.match(failed[1]!, /^ {2}error: .*ECONNREFUSED/);

    console.log("Test 8: unset returns to the hosted relay and drops the public address");
    // Off first, so the test never dials the hosted relay.
    await config(context, ["set", "daemon.relay.enabled", "false"]);
    const reset = await config(context, ["unset", "daemon.relay.endpoint"]);
    assert.deepEqual(reset.restartRequiredPaths, []);
    assert.deepEqual((await readConfig(context)).daemon.relay, { enabled: false });
    assert.deepEqual(await relayBlock(context), ["relay: off"]);
    const hosted = JSON.parse(await ok(context, ["daemon", "status", "--json"])).relay;
    assert.equal(hosted.endpoint, "relay.paseo.sh:443");
    assert.equal(hosted.publicEndpoint, "relay.paseo.sh:443");
    assert.equal(hosted.useTls, true);
  } finally {
    await context.stop();
    if (!relayClosed) await relay.close();
  }
}

async function testLaunchLocks() {
  // Test daemons start with PASEO_RELAY_ENABLED=false.
  const context = await createE2ETestContext({ env: { PASEO_RELAY_ENDPOINT: "127.0.0.1:9" } });
  try {
    console.log("Test 9: status names what locks each relay setting");
    assert.deepEqual(await relayBlock(context), [
      "relay: off (Set by PASEO_RELAY_ENABLED)",
      "  endpoint: ws://127.0.0.1:9 (Set by PASEO_RELAY_ENDPOINT)",
    ]);

    console.log("Test 10: config refuses a locked setting and names the variable");
    for (const [args, subject, source] of [
      [["set", "daemon.relay.enabled", "true"], "Relay", "PASEO_RELAY_ENABLED"],
      [
        ["set", "daemon.relay.endpoint", "wss://relay.example.test"],
        "The relay address",
        "PASEO_RELAY_ENDPOINT",
      ],
      // TLS belongs to the address, so overriding the address locks it.
      [["set", "daemon.relay.useTls", "true"], "The relay address", "PASEO_RELAY_ENDPOINT"],
      [["unset", "daemon.relay.endpoint"], "The relay address", "PASEO_RELAY_ENDPOINT"],
    ] as const) {
      const error = await refused(context, [...args]);
      assert.equal(error.code, "CONFIG_LOCKED_BY_LAUNCH");
      assert.equal(
        error.message,
        `${subject} is set by ${source}. Remove it and restart the daemon to change it here. Nothing was saved.`,
      );
    }
    await config(context, ["set", "daemon.relay.publicEndpoint", "relay.example.test"]);
  } finally {
    await context.stop();
  }
}

await testLiveSettings();
await testLaunchLocks();

console.log("\n=== Daemon Relay Tests Passed ===");
