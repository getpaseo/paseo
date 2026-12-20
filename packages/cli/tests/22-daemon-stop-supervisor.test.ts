#!/usr/bin/env npx tsx

/**
 * Regression: `paseo daemon stop` must stop supervised dev daemons
 * without allowing the supervisor entrypoint to respawn a new worker process.
 */

import assert from "node:assert";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalPaseo } from "./helpers/local-cli.ts";
import { getAvailablePort } from "./helpers/network.ts";
import { isProcessRunning, waitUntil } from "./helpers/process.ts";
import { startDevSupervisor } from "./helpers/supervisor.ts";

console.log("=== Daemon Stop (supervisor regression) ===\n");

const paseoHome = await mkdtemp(join(tmpdir(), "paseo-stop-supervisor-"));
const supervisor = startDevSupervisor({
  paseoHome,
  listen: `127.0.0.1:${await getAvailablePort()}`,
});

async function readDaemonStatus(): Promise<{ localDaemon?: string; pid?: number | null }> {
  const result = await runLocalPaseo(["daemon", "status", "--home", paseoHome, "--json"]);
  return result.exitCode === 0 ? JSON.parse(result.stdout) : {};
}

async function readLockPid(): Promise<number | null> {
  try {
    return JSON.parse(await readFile(join(paseoHome, "paseo.pid"), "utf-8")).pid;
  } catch {
    return null;
  }
}

try {
  console.log("Test 1: start supervisor-entrypoint in dev mode with isolated PASEO_HOME");
  await waitUntil(
    async () => (await readDaemonStatus()).localDaemon === "running",
    "daemon did not become running in time",
    120_000,
  );
  assert(isProcessRunning(supervisor.pid), "supervisor process should be running");
  assert.strictEqual((await readDaemonStatus()).pid, supervisor.pid);
  assert.strictEqual(
    await readLockPid(),
    supervisor.pid,
    "pid lock pid should be the supervisor-entrypoint process",
  );
  console.log(`✓ dev daemon started with daemon pid ${supervisor.pid}\n`);

  console.log("Test 2: `paseo daemon stop` should stop without respawn");
  const stopResult = await runLocalPaseo(["daemon", "stop", "--home", paseoHome, "--json"]);
  assert.strictEqual(stopResult.exitCode, 0, `stop should succeed: ${stopResult.stderr}`);
  assert.strictEqual(JSON.parse(stopResult.stdout).action, "stopped");

  // Only the supervisor can respawn a worker, so its exit settles the question.
  await waitUntil(
    supervisor.hasExited,
    "supervisor-entrypoint process remained running after stop",
    15_000,
  );
  assert.strictEqual((await readDaemonStatus()).localDaemon, "stopped");
  const lockPid = await readLockPid();
  assert(!isProcessRunning(lockPid), `daemon respawned after stop (pid: ${lockPid})`);

  const logs = await supervisor.logs();
  assert(
    process.platform === "win32"
      ? logs.includes('"reason":"client_shutdown_rpc"')
      : logs.includes("supervisor_received_SIGTERM"),
    `stop should log lifecycle shutdown reason from daemon worker, logs:\n${logs}`,
  );
  assert(
    logs.includes('"msg":"Supervisor requesting graceful worker shutdown"'),
    `stop should log the graceful worker shutdown request, logs:\n${logs}`,
  );
  assert(
    logs.includes("Server closed"),
    `stop should run daemon cleanup before the worker exits, logs:\n${logs}`,
  );
  assert(
    !logs.includes("cli_shutdown"),
    `supervisor logs should not route shutdown by reason string:\n${logs}`,
  );
  console.log("✓ stop leaves supervised daemon stopped (no respawn)\n");
} finally {
  await supervisor.dispose();
  await runLocalPaseo(["daemon", "stop", "--home", paseoHome, "--force"]);
  await rm(paseoHome, { recursive: true, force: true });
}

console.log("=== Supervisor stop regression test passed ===");
