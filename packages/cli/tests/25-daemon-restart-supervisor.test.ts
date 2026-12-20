#!/usr/bin/env npx tsx

/**
 * Regressions on one supervised daemon:
 * - app-style restart requests must trigger supervised worker restart
 *   (worker PID changes) while keeping the daemon healthy
 * - a worker must exit when its supervisor IPC channel closes, instead of
 *   becoming an orphaned daemon
 */

import assert from "node:assert";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import {
  DaemonClient,
  DaemonConnectionError,
  type WebSocketLike,
} from "@getpaseo/client/internal/daemon-client";
import { readDaemonInstance, isSameDaemonInstance } from "@getpaseo/server/daemon-control";
import { runLocalPaseo } from "./helpers/local-cli.ts";
import { getAvailablePort } from "./helpers/network.ts";
import { isProcessRunning, waitUntil } from "./helpers/process.ts";
import { startDevSupervisor } from "./helpers/supervisor.ts";

const daemonReadyTimeoutMs = 120_000;

console.log("=== Daemon Restart and Supervisor Loss (supervisor regressions) ===\n");

const paseoHome = await mkdtemp(join(tmpdir(), "paseo-restart-supervisor-"));
// Fixed, unlike the helper's default: the client reconnects to this address after the restart.
const host = `127.0.0.1:${await getAvailablePort()}`;

let supervisorProcess: ReturnType<typeof startDevSupervisor> | undefined;
let client: DaemonClient | undefined;
let workerPid: number | undefined;
const availabilityLog = join(paseoHome, "availability.log");

try {
  if (process.platform !== "win32") {
    const provider = join(paseoHome, "slow-provider");
    await writeFile(
      provider,
      `#!${process.execPath}
import('node:fs').then(({appendFileSync}) => {
  appendFileSync(${JSON.stringify(availabilityLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
  setTimeout(() => console.log('provider 1.0.0'), 1800);
});
`,
      { mode: 0o700 },
    );
    await writeFile(
      join(paseoHome, "config.json"),
      JSON.stringify({
        version: 1,
        agents: { providers: { claude: { command: { mode: "replace", argv: [provider] } } } },
      }),
    );
  }
  console.log("Test 1: start supervisor-entrypoint in dev mode with isolated PASEO_HOME");

  supervisorProcess = startDevSupervisor({ paseoHome, listen: host });

  let supervisor = await readDaemonInstance(paseoHome);
  await waitUntil(
    async () => {
      supervisor = await readDaemonInstance(paseoHome);
      return supervisor?.pid === supervisorProcess?.pid && Boolean(supervisor?.listen);
    },
    "daemon did not publish its bound endpoint in time",
    daemonReadyTimeoutMs,
  );
  assert(supervisor?.listen, "owned supervisor should publish its bound endpoint");
  const supervisorPid = supervisor.pid;
  assert.strictEqual(supervisorPid, supervisorProcess.pid, "PID lock should identify this launch");
  assert(isProcessRunning(supervisorPid), "supervisor process should be running");

  client = new DaemonClient({
    url: `ws://${supervisor.listen}/ws`,
    clientId: "supervisor-restart-test",
    connectTimeoutMs: 5000,
    webSocketFactory: (url) => new WebSocket(url) as unknown as WebSocketLike,
  });
  await client.connect();
  // The app reads worker identity through the full RPC, not the bounded CLI observation.
  const statusBeforeRestart = await client.getDaemonStatus();
  const workerPidBeforeRestart = statusBeforeRestart.pid;
  assert(
    isProcessRunning(workerPidBeforeRestart),
    "worker process should be running before restart",
  );
  if (process.platform !== "win32") {
    assert.match(
      await readFile(availabilityLog, "utf8"),
      /\["--version"\]/,
      "the configured slow provider was actually probed",
    );
  }
  console.log(
    `✓ daemon running with supervisor ${supervisorPid} and worker ${workerPidBeforeRestart}\n`,
  );

  console.log("Test 2: app-style restart request should restart worker and keep daemon healthy");
  const restartAck = await client.restartServer("settings_update");
  assert.strictEqual(
    restartAck.status,
    "restart_requested",
    "restart request should be acknowledged",
  );

  // A restart includes worker startup and client reconnection, as initial readiness does.
  const deadline = Date.now() + daemonReadyTimeoutMs;
  let statusAfterRestart = statusBeforeRestart;
  await waitUntil(
    async () => {
      try {
        const observed = await client!.getDaemonStatus({
          timeout: Math.max(1, deadline - Date.now()),
        });
        if (observed.pid === workerPidBeforeRestart || !isProcessRunning(observed.pid))
          return false;
        statusAfterRestart = observed;
        return true;
      } catch (error) {
        if (error instanceof DaemonConnectionError) return false;
        throw error;
      }
    },
    "worker pid did not change after restart request",
    daemonReadyTimeoutMs,
  );
  assert.notStrictEqual(
    statusAfterRestart.pid,
    workerPidBeforeRestart,
    "worker pid should change after restart",
  );
  assert(isProcessRunning(statusAfterRestart.pid), "replacement worker should remain running");
  const current = await readDaemonInstance(paseoHome);
  assert(current?.listen, "daemon should remain bound after restart");
  assert.strictEqual(
    current.pid,
    supervisorPid,
    "supervisor pid should remain stable across restart",
  );
  assert(
    isSameDaemonInstance(supervisor, current),
    "supervisor start time should remain stable across restart",
  );
  const capturedSupervisorLogs = await supervisorProcess.logs();
  assert(
    capturedSupervisorLogs.includes('"msg":"Worker requested restart"') &&
      capturedSupervisorLogs.includes('"reason":"settings_update"'),
    `restart should log lifecycle restart reason from daemon worker, logs:\n${capturedSupervisorLogs}`,
  );
  assert(
    capturedSupervisorLogs.includes('"msg":"Supervisor requesting graceful worker shutdown"'),
    `restart should log the graceful worker shutdown request, logs:\n${capturedSupervisorLogs}`,
  );
  assert(
    capturedSupervisorLogs.includes("Server closed"),
    `restart should run daemon cleanup before replacing the worker, logs:\n${capturedSupervisorLogs}`,
  );
  console.log("✓ app-style restart keeps daemon healthy and restarts worker\n");

  console.log("Test 3: killing supervisor should make worker exit via IPC disconnect");
  workerPid = statusAfterRestart.pid;
  assert.notStrictEqual(workerPid, supervisorPid, "the worker is a separate process");
  await client.close();
  supervisorProcess.kill("SIGKILL");
  await waitUntil(supervisorProcess.hasExited, "supervisor remained running after SIGKILL", 15_000);
  await waitUntil(
    () => !isProcessRunning(workerPid),
    "worker remained running after supervisor IPC disconnect",
    15_000,
  );
  console.log("✓ worker exited after supervisor disconnect\n");
} finally {
  await client?.close();
  await supervisorProcess?.dispose();
  if (workerPid && isProcessRunning(workerPid)) process.kill(workerPid, "SIGKILL");

  await runLocalPaseo(["daemon", "stop", "--home", paseoHome, "--force"]);
  await rm(paseoHome, { recursive: true, force: true });
}

console.log("=== Supervisor restart and loss regression tests passed ===");
