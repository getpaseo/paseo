#!/usr/bin/env npx tsx

/** Relay status and `daemon config` relay settings against a real daemon. */

import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { createE2ETestContext } from "./helpers/test-daemon.ts";

console.log("=== Daemon Relay ===\n");

type Context = Awaited<ReturnType<typeof createE2ETestContext>>;

/**
 * Enough of a relay to accept the daemon's control connection, which is all `daemon status` reports.
 * Client traffic over a relay is the server suite's to prove.
 */
async function startControlRelay() {
  const relay = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/ws" });
  relay.on("connection", (socket) =>
    socket.send(JSON.stringify({ type: "sync", connectionIds: [] })),
  );
  await once(relay, "listening");
  return {
    port: (relay.address() as AddressInfo).port,
    async close() {
      for (const socket of relay.clients) socket.terminate();
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    },
  };
}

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
async function relayBlock(context: Context, state?: string): Promise<string[]> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const lines = (await ok(context, ["daemon", "status"])).split("\n");
    const start = lines.findIndex((line) => line.startsWith("relay:"));
    if (start !== -1 && (!state || lines[start] === `relay: ${state}`)) {
      const end = lines.findIndex((line, index) => index > start && !line.startsWith("  "));
      return lines.slice(start, end === -1 ? undefined : end);
    }
    assert.ok(Date.now() < deadline, `relay never reported ${state ?? ""}:\n${lines.join("\n")}`);
  }
}

async function testLiveSettings() {
  const relay = await startControlRelay();
  try {
    await testSettingsAgainst(relay);
  } finally {
    await relay.close();
  }
}

async function testSettingsAgainst(relay: Awaited<ReturnType<typeof startControlRelay>>) {
  // An empty variable lifts the relay lock that test daemons start with.
  const context = await createE2ETestContext({ env: { PASEO_RELAY_ENABLED: "" } });
  const endpoint = `127.0.0.1:${relay.port}`;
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
    assert.deepEqual(await relayBlock(context, "connected"), [
      "relay: connected",
      `  endpoint: ws://${endpoint}`,
    ]);
    const json = JSON.parse(await ok(context, ["daemon", "status", "--json"]));
    assert.equal(json.relay.state, "connected");
    assert.equal(json.relay.endpoint, endpoint);

    console.log("Test 4: a separate public address is saved and shown");
    await config(context, ["set", "daemon.relay.publicEndpoint", "wss://relay.example.test"]);
    assert.equal((await readConfig(context)).daemon.relay.publicEndpoint, "relay.example.test:443");
    assert.equal((await readConfig(context)).daemon.relay.publicUseTls, true);
    assert.deepEqual(await relayBlock(context), [
      "relay: connected",
      `  endpoint: ws://${endpoint}`,
      "  public endpoint: wss://relay.example.test:443",
    ]);

    console.log("Test 5: an unusable address is refused");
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

    console.log("Test 6: status reports why the relay cannot be reached");
    await relay.close();
    const failed = await relayBlock(context, "error");
    assert.match(failed[1]!, /^ {2}error: .*ECONNREFUSED/);

    console.log("Test 7: unset returns to the hosted relay and drops the public address");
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

    console.log("Test 8: an address edit leaves relay off in a home that has no config yet");
    const home = await mkdtemp(join(tmpdir(), "paseo-relay-new-home-"));
    try {
      await config(context, ["unset", "daemon.relay.endpoint", "--home", home]);
      const written = JSON.parse(await readFile(join(home, "config.json"), "utf8"));
      assert.equal(written.daemon.relay.enabled, false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }

    console.log(
      "Test 9: a relay edit is not saved while the running daemon cannot say what is locked",
    );
    const { workerPid } = JSON.parse(await ok(context, ["daemon", "status", "--json"]));
    process.kill(workerPid, "SIGSTOP");
    try {
      const error = await refused(context, ["set", "daemon.relay.useTls", "false"]);
      assert.equal(error.code, "CONFIG_LOCKS_UNKNOWN");
    } finally {
      process.kill(workerPid, "SIGCONT");
    }
  } finally {
    await context.stop();
  }
}

async function testLaunchLocks() {
  // Test daemons start with PASEO_RELAY_ENABLED=false.
  const context = await createE2ETestContext({ env: { PASEO_RELAY_ENDPOINT: "127.0.0.1:9" } });
  try {
    console.log("Test 10: status names what locks each relay setting");
    assert.deepEqual(await relayBlock(context), [
      "relay: off (Set by PASEO_RELAY_ENABLED)",
      "  endpoint: ws://127.0.0.1:9 (Set by PASEO_RELAY_ENDPOINT)",
    ]);

    console.log("Test 11: config refuses a locked setting and names the variable");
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
      // Editing a whole section changes the settings inside it.
      [["set", "daemon.relay", '{"enabled":true}'], "Relay", "PASEO_RELAY_ENABLED"],
      [["unset", "daemon.relay"], "Relay", "PASEO_RELAY_ENABLED"],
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
