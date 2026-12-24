import { fork, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { readDaemonInstance, startDaemonInstance, stopDaemonInstance } from "./daemon-instance.js";
import { acquirePidLock, getPidLockInfo, isLocked, type PidLockInfo } from "./pid-lock.js";
import { sourceLoaderExecArgv } from "./source-loader.js";
import { publishWorkerOwnerEndpoint } from "./worker-owner-endpoint.js";

// A process cannot have started before the machine booted, so a lock stamped
// before this boot names a PID that some unrelated process now holds.
function bootedAt(): number {
  return Date.now() - uptime() * 1000;
}

async function writeLock(paseoHome: string, lock: PidLockInfo): Promise<void> {
  await writeFile(join(paseoHome, "paseo.pid"), JSON.stringify(lock));
}

function lockFor(pid: number, startedAt: Date): PidLockInfo {
  return {
    pid,
    startedAt: startedAt.toISOString(),
    hostname: "old-host",
    uid: process.getuid?.() ?? 0,
    listen: "127.0.0.1:6767",
    desktopManaged: true,
    heartbeat: true,
  };
}

test("surfaces an actionable startup failure from the worker through the supervisor", async () => {
  const home = await mkdtemp(join(tmpdir(), "paseo-startup-failure-"));
  const worker = join(home, "worker.cjs");
  const runner = join(home, "runner.mjs");
  const supervisor = new URL("../../scripts/supervisor.ts", import.meta.url).href;
  const message = "Choose a port outside Windows excluded TCP range 6691–6790.";
  try {
    await writeFile(
      worker,
      `process.send({ type: "paseo:startup-error", message: ${JSON.stringify(message)} }, () => process.exit(1));`,
    );
    await writeFile(
      runner,
      `import { runSupervisor } from ${JSON.stringify(supervisor)};
      runSupervisor({
        name: "StartupFailureTest",
        startupMessage: "starting",
        resolveWorkerEntry: () => ${JSON.stringify(worker)},
        workerArgs: [],
        workerExecArgv: [],
      });`,
    );
    await expect(
      startDaemonInstance({
        home,
        command: process.execPath,
        args: [...sourceLoaderExecArgv(supervisor), runner],
        env: process.env,
        mode: "managed",
        timeoutMs: 30_000,
      }),
    ).rejects.toMatchObject({
      code: "DAEMON_START_FAILED",
      message: `${message} Logs: ${join(home, "daemon.log")}`,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 60_000);

test("omits startupError from the fatal log line on non-excluded listen failures", async () => {
  const home = await mkdtemp(join(tmpdir(), "paseo-worker-eaddrinuse-"));
  const blocker = createServer();
  let worker: ChildProcess | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", () => resolve());
    });
    const address = blocker.address();
    if (!address || typeof address === "string") throw new Error("Failed to bind ephemeral port");

    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_")),
    );
    worker = fork(
      fileURLToPath(new URL("./daemon-worker.ts", import.meta.url)),
      ["--no-relay", "--no-web-ui", "--no-mcp"],
      {
        execArgv: ["--import", "tsx"],
        silent: true,
        env: {
          ...env,
          HOME: home,
          USERPROFILE: home,
          PASEO_HOME: home,
          PASEO_LISTEN: `127.0.0.1:${address.port}`,
          PASEO_RELAY_ENABLED: "false",
          PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: "0",
        },
      },
    );
    let stdout = "";
    const ipcMessages: unknown[] = [];
    worker.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    worker.stderr?.resume();
    worker.on("message", (msg) => {
      ipcMessages.push(msg);
    });
    const [exitCode] = (await once(worker, "close")) as [number | null, NodeJS.Signals | null];
    expect(exitCode).toBe(1);
    expect(ipcMessages).toEqual([]);

    const fatalLine = stdout
      .split(/\r?\n/)
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.msg === "Daemon failed to start listening");

    expect(fatalLine).toBeDefined();
    expect(fatalLine).toMatchObject({ err: { code: "EADDRINUSE" } });
    expect("startupError" in (fatalLine ?? {})).toBe(false);
  } finally {
    if (worker && worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    await rm(home, { recursive: true, force: true });
  }
}, 60_000);

describe("daemon instance identity across a reboot", () => {
  let paseoHome: string;
  let bystander: ChildProcess | undefined;

  beforeEach(async () => {
    paseoHome = await mkdtemp(join(tmpdir(), "paseo-daemon-instance-"));
  });

  afterEach(async () => {
    bystander?.kill("SIGKILL");
    bystander = undefined;
    await rm(paseoHome, { recursive: true, force: true });
  });

  test("a lock stamped before this boot has no running owner", async () => {
    await writeLock(paseoHome, lockFor(process.pid, new Date(bootedAt() - 60 * 60_000)));

    expect(await readDaemonInstance(paseoHome)).toBeNull();
    expect(await isLocked(paseoHome)).toMatchObject({ locked: false });
  });

  test("a supervisor started during this boot still holds the lock", async () => {
    await writeLock(paseoHome, lockFor(process.pid, new Date()));

    expect(await readDaemonInstance(paseoHome)).toMatchObject({ pid: process.pid });
    expect(await isLocked(paseoHome)).toMatchObject({ locked: true });
  });

  test("a new supervisor takes over a lock stamped before this boot", async () => {
    await writeLock(paseoHome, lockFor(process.pid, new Date(bootedAt() - 60 * 60_000)));

    await acquirePidLock(paseoHome, null, { ownerPid: process.pid + 10_000 });

    expect(await getPidLockInfo(paseoHome)).toMatchObject({ pid: process.pid + 10_000 });
  });

  test("stopping a lock stamped before this boot leaves the process holding that pid alone", async () => {
    // Records delivery rather than dying of it, so a signal cannot be missed by arriving late.
    const signalMarker = join(paseoHome, "bystander-signalled");
    bystander = spawn(
      process.execPath,
      [
        "-e",
        `process.on("SIGTERM", () => require("node:fs").writeFileSync(${JSON.stringify(signalMarker)}, "SIGTERM"));` +
          `setTimeout(() => {}, 120_000);`,
      ],
      { stdio: "ignore" },
    );
    const bystanderPid = bystander.pid;
    if (bystanderPid === undefined) throw new Error("bystander process did not start");
    let exited = false;
    bystander.once("exit", () => {
      exited = true;
    });

    await writeLock(paseoHome, lockFor(bystanderPid, new Date(bootedAt() - 60 * 60_000)));

    expect(await stopDaemonInstance(paseoHome)).toMatchObject({ action: "not_running" });

    expect(existsSync(signalMarker)).toBe(false);
    expect(exited).toBe(false);
    await expect(readFile(join(paseoHome, "paseo.pid"), "utf-8")).rejects.toThrow(/ENOENT/);
  });
});

// COMPAT(legacySupervisorOwnerEndpoint): added in v0.22.0, remove after 2027-06-15.
describe("stopping a worker whose supervisor does not publish ownerEndpoint", () => {
  let paseoHome: string;
  let supervisor: ChildProcess | undefined;

  beforeEach(async () => {
    paseoHome = await mkdtemp(join(tmpdir(), "paseo-daemon-instance-"));
  });

  afterEach(async () => {
    supervisor?.kill("SIGKILL");
    supervisor = undefined;
    await rm(paseoHome, { recursive: true, force: true });
  });

  test("asks for shutdown over the owner endpoint the worker published", async () => {
    supervisor = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120_000)"], {
      stdio: "ignore",
    });
    const supervisorPid = supervisor.pid!;
    await writeLock(paseoHome, { ...lockFor(supervisorPid, new Date()), serverId: "srv_a" });
    const ownerEndpoint = "/run/user/1000/paseo/owner-0123456789abcdef.sock";
    await publishWorkerOwnerEndpoint(paseoHome, {
      ownerEndpoint,
      serverId: "srv_a",
      supervisorPid,
    });

    let requested: string | undefined;
    await stopDaemonInstance(paseoHome, {
      keepTerminals: true,
      requestShutdown: async (instance) => {
        requested = instance.ownerEndpoint ?? instance.listen;
        supervisor?.kill("SIGKILL");
      },
    });

    expect(requested).toBe(ownerEndpoint);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "an unreadable worker record does not block a signal stop",
    async () => {
      supervisor = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120_000)"], {
        stdio: "ignore",
      });
      const supervisorPid = supervisor.pid!;
      await writeLock(paseoHome, { ...lockFor(supervisorPid, new Date()), serverId: "srv_a" });
      const recordPath = join(paseoHome, "worker-owner-endpoint.json");
      await writeFile(recordPath, "{}");
      chmodSync(recordPath, 0o000);

      await expect(stopDaemonInstance(paseoHome, { force: true })).resolves.toMatchObject({
        action: "stopped",
        pid: supervisorPid,
      });
    },
  );
});

// Linux keeps a boot's id while a VM is paused for a host sleep, though the VM's wall clock
// runs ahead of its uptime once it resumes. A sleep longer than the time between boot and
// the supervisor's start puts the wall-clock boot instant after the lock's startedAt.
describe.runIf(process.platform === "linux")("daemon instance identity on Linux", () => {
  let paseoHome: string;

  beforeEach(async () => {
    paseoHome = await mkdtemp(join(tmpdir(), "paseo-daemon-instance-linux-"));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(paseoHome, { recursive: true, force: true });
  });

  test("a supervisor still holds the lock after its paused VM resumes", async () => {
    await acquirePidLock(paseoHome, null, { ownerPid: process.pid });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + uptime() * 1000 + 12 * 60 * 60_000);

    expect(await readDaemonInstance(paseoHome)).toMatchObject({ pid: process.pid });
    expect(await isLocked(paseoHome)).toMatchObject({ locked: true });
    await expect(
      acquirePidLock(paseoHome, null, { ownerPid: process.pid + 10_000 }),
    ).rejects.toThrow("Another Paseo daemon is already running");
  });

  test("a lock written during another boot has no running owner", async () => {
    await writeLock(paseoHome, {
      ...lockFor(process.pid, new Date()),
      bootId: "00000000-0000-0000-0000-000000000000",
    });

    expect(await readDaemonInstance(paseoHome)).toBeNull();
    expect(await isLocked(paseoHome)).toMatchObject({ locked: false });
  });
});

describe("background daemon working directory", () => {
  let paseoHome: string;
  let callerCwd: string;
  const originalCwd = process.cwd();

  beforeEach(async () => {
    paseoHome = await mkdtemp(join(tmpdir(), "paseo-daemon-cwd-"));
    callerCwd = await mkdtemp(join(tmpdir(), "paseo-daemon-caller-"));
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await rm(paseoHome, { recursive: true, force: true });
    await rm(callerCwd, { recursive: true, force: true });
  });

  test("a background daemon starts in the Paseo home, not in the directory it was launched from", async () => {
    const reportPath = join(paseoHome, "daemon-cwd.txt");
    const reportCwd = `
      const { writeFileSync } = require("node:fs");
      let cwd;
      try { cwd = require("node:fs").realpathSync.native(process.cwd()); } catch (error) { cwd = "ERROR " + error.code; }
      writeFileSync(${JSON.stringify(reportPath)}, cwd);
    `;
    process.chdir(callerCwd);

    await expect(
      startDaemonInstance({
        home: paseoHome,
        command: process.execPath,
        args: ["-e", reportCwd],
        env: process.env,
        mode: "managed",
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: "DAEMON_START_FAILED" });

    const daemonCwd = await readFile(reportPath, "utf8");
    expect(daemonCwd).not.toBe(realpathSync.native(callerCwd));
    expect(daemonCwd).toBe(realpathSync.native(paseoHome));
  });
});
