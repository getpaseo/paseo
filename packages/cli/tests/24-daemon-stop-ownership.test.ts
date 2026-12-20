#!/usr/bin/env npx tsx

/**
 * Regressions: `paseo daemon stop` acts on the selected home's ownership record,
 * and on nothing else.
 *
 * - no record: a daemon-like process is not discovered by `ps` heuristics
 * - a lock left behind by a reboot: the process that inherited the PID is not signalled
 * - a dead owner: a reachable worker the home does not own is left running
 * - a live owner, forced: its whole tree dies, including detached process groups
 *
 * Each case has its own PASEO_HOME.
 */

import assert from "node:assert";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { connectToDaemon } from "../src/utils/client.js";
import { runLocalPaseo } from "./helpers/local-cli.ts";
import { getAvailablePort } from "./helpers/network.ts";
import { isProcessRunning, waitUntil } from "./helpers/process.ts";

const daemonEnv = {
  PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: "0",
  PASEO_DICTATION_ENABLED: "0",
  PASEO_VOICE_MODE_ENABLED: "0",
};

async function withHome(name: string, run: (home: string) => Promise<void>): Promise<void> {
  console.log(`Case: ${name}`);
  const home = await mkdtemp(join(tmpdir(), "paseo-stop-ownership-"));
  try {
    await run(home);
    console.log(`✓ ${name}\n`);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function paseo(home: string, args: string[]) {
  const result = await runLocalPaseo([...args, "--home", home, "--json"], {
    ...daemonEnv,
    PASEO_HOME: home,
  });
  assert.strictEqual(
    result.exitCode,
    0,
    `paseo ${args.join(" ")} failed:\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return JSON.parse(result.stdout);
}

async function writeLock(home: string, lock: Record<string, unknown>): Promise<void> {
  await writeFile(
    join(home, "paseo.pid"),
    JSON.stringify({
      startedAt: new Date().toISOString(),
      hostname: "fixture",
      uid: process.getuid?.() ?? 0,
      listen: "127.0.0.1:1",
      ...lock,
    }),
  );
}

// A process stop must leave alone. It records a SIGTERM rather than dying of it, so a late
// delivery cannot slip past the assertion.
function spawnBystander(home: string, args: string[] = []) {
  const signalMarker = join(home, "bystander-signalled");
  const child = spawn(
    process.execPath,
    [
      "-e",
      `process.on("SIGTERM", () => require("node:fs").writeFileSync(${JSON.stringify(signalMarker)}, "SIGTERM"));` +
        `setTimeout(() => {}, 120_000);`,
      ...args,
    ],
    { env: { ...process.env, PASEO_HOME: home }, stdio: "ignore" },
  );
  const { pid } = child;
  assert(pid, "bystander process should have a pid");
  return {
    pid,
    assertUntouched() {
      assert.strictEqual(existsSync(signalMarker), false, "stop must not signal the bystander");
      assert(isProcessRunning(pid), "the bystander should survive stop");
      assert.strictEqual(child.exitCode, null);
      assert.strictEqual(child.signalCode, null);
    },
    kill: () => void child.kill("SIGKILL"),
  };
}

console.log("=== Daemon Stop Ownership Regressions ===\n");

await withHome("a daemon-like process without an ownership record is left alone", async (home) => {
  const decoy = spawnBystander(home, ["supervisor-entrypoint.ts"]);
  try {
    assert.strictEqual((await paseo(home, ["daemon", "stop"])).action, "not_running");
    decoy.assertUntouched();
  } finally {
    decoy.kill();
  }
});

await withHome("a lock left behind by a reboot reads as stopped", async (home) => {
  // Stands in for the process that inherits the supervisor's PID after a reboot.
  const bystander = spawnBystander(home);
  try {
    await writeLock(home, {
      pid: bystander.pid,
      startedAt: new Date(Date.now() - uptime() * 1000 - 60 * 60_000).toISOString(),
      desktopManaged: true,
      heartbeat: true,
    });
    const status = await paseo(home, ["daemon", "status"]);
    assert.strictEqual(status.localDaemon, "stopped");
    assert.strictEqual(status.pid, null, "status should not report the reused pid as the daemon");
    await paseo(home, ["daemon", "stop"]);
    bystander.assertUntouched();
  } finally {
    bystander.kill();
  }
});

await withHome("a dead owner's reachable worker is left running", async (home) => {
  const host = `127.0.0.1:${await getAvailablePort()}`;
  let stalePid = 999_999;
  while (isProcessRunning(stalePid)) stalePid--;
  await writeLock(home, { pid: stalePid, listen: host });

  const worker = spawn(
    process.execPath,
    ["--import", "tsx", "../server/src/server/daemon-worker.ts"],
    {
      cwd: join(import.meta.dirname, ".."),
      env: {
        ...process.env,
        ...daemonEnv,
        PASEO_HOME: home,
        PASEO_LISTEN: host,
        PASEO_RELAY_ENABLED: "false",
        CI: "true",
      },
      stdio: "ignore",
    },
  );
  const exited = new Promise((resolve) => worker.once("exit", resolve));
  try {
    await waitUntil(
      async () => {
        try {
          const client = await connectToDaemon({
            target: { kind: "endpoint", host },
            timeout: 500,
          });
          await client.close();
          return true;
        } catch {
          return false;
        }
      },
      "unowned worker did not become reachable in time",
      120_000,
    );
    const status = await paseo(home, ["daemon", "status"]);
    assert.strictEqual(status.pid, null, "status should not claim a dead owner is running");

    const stop = await paseo(home, ["daemon", "stop"]);
    assert.strictEqual(stop.action, "not_running");
    assert.strictEqual(stop.pid, stalePid);
    assert(isProcessRunning(worker.pid), "stop must not contact the stale endpoint");
    assert.strictEqual(existsSync(join(home, "paseo.pid")), false, "stale pid file is removed");
  } finally {
    worker.kill("SIGTERM");
    const forceKill = setTimeout(() => worker.kill("SIGKILL"), 5_000);
    await exited;
    clearTimeout(forceKill);
  }
});

// Windows has no separate process groups to escape a group kill.
if (process.platform !== "win32") {
  await withHome("forced stop kills the owner and its detached descendant", async (home) => {
    const childPidPath = join(home, "descendant.pid");
    // Both ignore SIGTERM. The child leaves the owner's process group but keeps its PPID.
    const descendant = `
      process.on("SIGTERM", () => {});
      require("node:fs").writeFileSync(${JSON.stringify(childPidPath)}, String(process.pid));
      setInterval(() => {}, 1000);
    `;
    const owner = spawn(
      process.execPath,
      [
        "-e",
        `
          const { spawn } = require("node:child_process");
          process.on("SIGTERM", () => {});
          spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], {
            detached: true,
            stdio: "ignore",
          }).unref();
          setInterval(() => {}, 1000);
        `,
      ],
      { stdio: "ignore" },
    );
    let descendantPid: number | null = null;
    try {
      assert(owner.pid, "owner pid should exist");
      await writeLock(home, { pid: owner.pid });
      await waitUntil(
        async () => {
          descendantPid = Number(await readFile(childPidPath, "utf-8").catch(() => "")) || null;
          return isProcessRunning(descendantPid);
        },
        "owner descendant did not become running in time",
        5_000,
      );

      const stop = await paseo(home, [
        "daemon",
        "stop",
        "--timeout",
        "1",
        "--force",
        "--kill-timeout",
        "2",
      ]);
      assert.deepStrictEqual(
        { action: stop.action, forced: stop.forced, usedLifecycleRpc: stop.usedLifecycleRpc },
        { action: "stopped", forced: true, usedLifecycleRpc: false },
      );
      await waitUntil(
        () => !isProcessRunning(owner.pid) && !isProcessRunning(descendantPid),
        `owner (${owner.pid}) or descendant (${descendantPid}) survived forced stop`,
        5_000,
      );
    } finally {
      for (const pid of [owner.pid, descendantPid]) {
        if (pid && isProcessRunning(pid)) process.kill(pid, "SIGKILL");
      }
    }
  });
}

console.log("=== Daemon stop ownership regression tests passed ===");
