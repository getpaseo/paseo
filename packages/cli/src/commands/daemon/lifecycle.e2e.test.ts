import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hashDaemonPassword } from "@getpaseo/server/auth";
import { startDaemonInstance, readDaemonInstance } from "@getpaseo/server/daemon-control";
import { describe, expect, test } from "vitest";
import { removeDaemonHome } from "../../../tests/helpers/daemon-env.js";
import { connectToDaemon } from "../../utils/client.js";

const repo = fileURLToPath(new URL("../../../../..", import.meta.url));
const cli = path.join(repo, "packages/cli/dist/index.js");

// Reserved ports come from below every OS's ephemeral range (Linux starts at
// 32768, macOS and Windows at 49152). A port from port 0 is ephemeral, and the
// OS may give it to another process between the reservation and the daemon's
// listen. A port from this range is never handed out that way.
const reservedPorts = { first: 20_000, count: 12_000 };
const claimedPorts = new Set<number>();

async function port() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = reservedPorts.first + Math.floor(Math.random() * reservedPorts.count);
    if (claimedPorts.has(value)) continue;
    claimedPorts.add(value);
    if (await isFree(value)) return value;
  }
  throw new Error("No free test port");
}

function isFree(value: number) {
  return new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(value, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

// Vitest's global `expect.poll` loses track of the active test inside `describe.concurrent`.
async function pollUntil<T>(
  read: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  timeoutMs: number,
  description: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastValue: T | undefined;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      lastValue = await read();
      lastError = undefined;
      if (predicate(lastValue)) return lastValue;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (lastError) throw lastError;
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${description} (last value: ${JSON.stringify(lastValue)})`,
  );
}

// Port zero lets the daemon bind its own port, with no gap for another
// process to take a reserved one. Use it when the test needs no fixed port.
const ownPort = "127.0.0.1:0";

async function fixture({ commandTimeoutMs = 45_000 } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "paseo lifecycle "));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_"))),
    HOME: root,
    USERPROFILE: root,
  };
  const homes = [path.join(root, "a"), path.join(root, "b")];
  const owned = new Map<string, { pid: number; startedAt: string }>();
  async function run(args: string[], overrides: NodeJS.ProcessEnv = {}) {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: root,
      env: { ...env, ...overrides },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (data) => {
      stdout += data;
    });
    child.stderr.on("data", (data) => {
      stderr += data;
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new Error(`CLI timed out: ${args.join(" ")}\n${stderr}`));
      }, commandTimeoutMs);
      child.once("error", reject);
      child.once("close", (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
    for (const home of homes) {
      try {
        const lock = JSON.parse(await readFile(path.join(home, "paseo.pid"), "utf8"));
        owned.set(home, lock);
      } catch {
        /* No acquired launch. */
      }
    }
    return { code, stdout, stderr, json: () => JSON.parse(stdout) };
  }
  async function ok(args: string[], overrides?: NodeJS.ProcessEnv) {
    const result = await run(["--json", ...args], overrides);
    expect(result.code, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`).toBe(0);
    return result.json();
  }
  async function liveStatus(home: string, overrides?: NodeJS.ProcessEnv) {
    // A connected socket can outlive a status RPC timeout without reporting the worker.
    return pollUntil(
      () => ok(["status", "--home", home], overrides),
      (status) => status?.connectedDaemon === "reachable" && typeof status?.workerPid === "number",
      30_000,
      "reachable daemon worker status",
    );
  }
  async function configure(home: string, listen: string) {
    for (const [field, value] of [
      ["daemon.listen", listen],
      ["daemon.relay.enabled", "false"],
      ["features.webUi.enabled", "false"],
      ["features.dictation.enabled", "false"],
      ["features.voiceMode.enabled", "false"],
    ]) {
      await ok(["daemon", "config", "set", field!, value!, "--home", home]);
    }
  }
  // A supervisor launched outside the CLI is owned from the moment it takes the lock.
  function adopt(home: string, lock: { pid: number; startedAt: string }) {
    owned.set(home, lock);
  }
  async function close() {
    for (const [home, captured] of owned) {
      try {
        const lock = JSON.parse(await readFile(path.join(home, "paseo.pid"), "utf8"));
        if (lock.pid === captured.pid && lock.startedAt === captured.startedAt) {
          await run(["daemon", "stop", "--home", home, "--force", "--timeout", "2"]);
        }
      } catch {
        /* Already exited. */
      }
    }
    await removeDaemonHome(root);
  }
  return { root, homes, env, run, ok, liveStatus, configure, adopt, close };
}

describe.concurrent("daemon lifecycle", () => {
  test("managed two-home restart retains its supervisor and never routes ordinary commands or stop to the other home", async () => {
    const f = await fixture();
    const [a, b] = f.homes as [string, string];
    const portA = await port(),
      portB = await port(),
      movedPort = await port();
    try {
      await f.configure(a, `127.0.0.1:${portA}`);
      await f.configure(b, `127.0.0.1:${portB}`);
      const launchA = await f.ok(["start", "--home", a, "--timeout", "30"]);
      const poisoned = {
        PASEO_HOME: a,
        PASEO_HOST: `127.0.0.1:${portA}`,
        PASEO_LISTEN: `127.0.0.1:${portA}`,
        PORT: String(portA),
        PASEO_WEB_UI_ENABLED: "true",
        PASEO_RELAY_ENABLED: "true",
      };
      const launchB = await f.ok(["daemon", "start", "--home", b, "--timeout", "30"], poisoned);
      expect(launchA.listen).toBe(`127.0.0.1:${portA}`);
      expect(launchB.listen).toBe(`127.0.0.1:${portB}`);
      const beforeA = await f.liveStatus(a);
      const beforeB = await f.liveStatus(b, poisoned);
      if (process.platform !== "win32") {
        for (const home of [a, b]) expect((await stat(home)).mode & 0o777).toBe(0o700);
        expect(existsSync(path.join(f.root, ".paseo"))).toBe(false);
      }

      const repoB = path.join(f.root, "project-b");
      await mkdir(repoB);
      await f.ok(["project", "create", repoB, "--home", b], poisoned);
      expect(await f.ok(["project", "ls", "--home", a])).toEqual([]);
      expect((await f.ok(["project", "ls", "--home", b], poisoned)).length).toBe(1);
      const stream = await f.run(["logs", "missing-agent", "--follow", "--home", b], poisoned);
      expect(stream.stderr).toContain("No agent found matching: missing-agent");
      const restart = await f.ok(["restart", "--home", b, "--timeout", "30"], poisoned);
      expect(restart.supervisorPid).toBe(launchB.pid);
      expect(restart.workerPid).not.toBe(beforeB.workerPid);
      const saved = await f.ok(
        ["daemon", "config", "set", "daemon.listen", `127.0.0.1:${movedPort}`, "--home", b],
        poisoned,
      );
      expect(saved.restartRequiredPaths).toContain("daemon.listen");
      await f.ok(["daemon", "restart", "--home", b, "--timeout", "30"], poisoned);
      const moved = await f.liveStatus(b);
      expect(moved.listen).toBe(`127.0.0.1:${movedPort}`);
      expect(moved.pid).toBe(launchB.pid);
      await f.ok(["daemon", "stop", "--home", b], poisoned);
      const stoppedQuery = await f.run(["--json", "project", "ls", "--home", b], poisoned);
      expect(stoppedQuery.code).toBe(1);
      expect(stoppedQuery.stderr).toContain("DAEMON_NOT_RUNNING");
      const afterA = await f.liveStatus(a);
      expect(afterA.workerPid).toBe(beforeA.workerPid);
      expect(afterA.pid).toBe(beforeA.pid);
      expect(await f.ok(["project", "ls", "--home", a])).toEqual([]);
    } finally {
      await f.close();
    }
  }, 120_000);

  test("removed flags and ambiguous targets fail before side effects; observation does not create a home", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    try {
      await f.ok(["status", "--home", home]);
      await f.ok(["daemon", "config", "get", "--home", home]);
      expect(existsSync(home)).toBe(false);
      for (const args of [
        ["start", "--port", "12345"],
        ["start", "--foreground"],
        ["daemon", "restart", "--no-relay"],
      ]) {
        const result = await f.run(["--json", ...args, "--home", home]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("REMOVED_LAUNCH_OPTION");
        expect(existsSync(home)).toBe(false);
      }
      const ambiguous = await f.run(["--home", home, "project", "ls", "--host", "unused:12345"]);
      expect(ambiguous.stderr).toContain("Choose either --home or --host");
      expect(existsSync(home)).toBe(false);
    } finally {
      await f.close();
    }
  }, 30_000);

  test("local status and restart use IPC while explicit loopback requires the password", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    try {
      await f.configure(home, ownPort);
      const configPath = path.join(home, "config.json");
      const config = JSON.parse(await readFile(configPath, "utf8"));
      config.daemon.auth = { password: await hashDaemonPassword("secret") };
      await writeFile(configPath, JSON.stringify(config));
      await f.ok(["start", "--home", home, "--timeout", "30"]);
      const local = await f.liveStatus(home);
      const args = ["daemon", "status", "--host", local.listen];
      const denied = await f.run(["--json", ...args], { PASEO_HOME: home });
      expect(denied.code).toBe(1);
      expect(denied.stderr).toContain("AUTH_REQUIRED");
      const authenticated = await f.ok(args, { PASEO_PASSWORD: "secret" });
      expect(authenticated.serverId).toBe(local.serverId);
      const restarted = await f.ok(["restart", "--home", home, "--timeout", "30"]);
      expect(restarted.previousWorkerPid).toBe(local.workerPid);
      expect(restarted.workerPid).not.toBe(local.workerPid);
      expect(await f.ok(["daemon", "status", "--home", home])).toMatchObject({
        connectedDaemon: "reachable",
        serverId: authenticated.serverId,
      });
      const lock = JSON.parse(await readFile(path.join(home, "paseo.pid"), "utf8"));
      expect(lock.ownerEndpoint).toEqual(expect.any(String));
      await f.ok(["daemon", "stop", "--home", home, "--timeout", "15"]);
      expect(existsSync(path.join(home, "worker-owner-endpoint.json"))).toBe(false);
    } finally {
      await f.close();
    }
  }, 60_000);

  test("restart refuses the calling agent only when the selected daemon owns it", async () => {
    const f = await fixture({ commandTimeoutMs: 90_000 });
    const [home, otherHome] = f.homes as [string, string];
    try {
      const password = "restart-test";
      await mkdir(path.join(home, "agents"), { recursive: true });
      await writeFile(
        path.join(home, "config.json"),
        JSON.stringify({
          version: 1,
          pluginsEnabled: false,
          daemon: {
            listen: ownPort,
            relay: { enabled: false },
            auth: { password: await hashDaemonPassword(password) },
          },
          features: {
            webUi: { enabled: false },
            dictation: { enabled: false },
            voiceMode: { enabled: false },
          },
        }),
      );
      const agentId = "4de8b157-7614-4c38-b189-e50e57fb9498";
      const now = new Date().toISOString();
      await writeFile(
        path.join(home, "agents", `${agentId}.json`),
        JSON.stringify({
          id: agentId,
          provider: "codex",
          cwd: f.root,
          title: "Restart caller",
          createdAt: now,
          updatedAt: now,
          lastStatus: "closed",
          persistence: null,
        }),
      );
      await f.ok(["start", "--home", home, "--timeout", "75"]);
      const before = await f.liveStatus(home);

      for (const args of [
        ["daemon", "restart"],
        ["restart", "--host", before.listen],
      ]) {
        const result = await f.run(["--json", ...args, "--timeout", "30"], {
          PASEO_HOME: home,
          PASEO_AGENT_ID: agentId,
          PASEO_PASSWORD: password,
        });
        expect(result.code, result.stdout || result.stderr).toBe(1);
        expect(JSON.parse(result.stderr)).toMatchObject({
          error: { code: "SELF_RESTART", message: expect.stringContaining("separate terminal") },
        });
      }
      expect(await f.liveStatus(home)).toMatchObject({
        pid: before.pid,
        workerPid: before.workerPid,
      });

      const restarted = await f.ok(["daemon", "restart", "--home", home, "--timeout", "75"], {
        PASEO_HOME: otherHome,
        PASEO_AGENT_ID: "3800a38a-c557-4ef5-b79e-1cbc5ce4f6a1",
      });
      expect(restarted.supervisorPid).toBe(before.pid);
      expect(restarted.previousWorkerPid).toBe(before.workerPid);
      expect(restarted.workerPid).not.toBe(before.workerPid);
    } finally {
      await f.close();
    }
  }, 180_000);

  test("an occupied initial or replacement address fails without false readiness or killing its owner", async () => {
    const f = await fixture();
    const [a, b] = f.homes as [string, string];
    const portA = await port(),
      portB = await port();
    try {
      await f.configure(a, `127.0.0.1:${portA}`);
      await f.configure(b, `127.0.0.1:${portA}`);
      await f.ok(["start", "--home", a, "--timeout", "30"]);
      const before = await f.liveStatus(a);
      const failed = await f.run(["--json", "start", "--home", b, "--timeout", "30"]);
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain("DAEMON_START_FAILED");
      await f.ok(["daemon", "config", "set", "daemon.listen", `127.0.0.1:${portB}`, "--home", b]);
      await f.ok(["start", "--home", b, "--timeout", "30"]);
      await f.ok(["daemon", "config", "set", "daemon.listen", `127.0.0.1:${portA}`, "--home", b]);
      const restart = await f.run(["--json", "restart", "--home", b, "--timeout", "30"]);
      expect(restart.code).toBe(1);
      expect(restart.stderr).toContain("RESTART_NOT_CONFIRMED");
      await f.ok(["daemon", "stop", "--home", b]);
      expect((await f.liveStatus(a)).workerPid).toBe(before.workerPid);
    } finally {
      await f.close();
    }
  }, 120_000);

  test("a slow worker outlives the caller's readiness deadline and remains stoppable", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    try {
      await f.configure(home, `127.0.0.1:${await port()}`);
      const preload = path.join(f.root, "slow-worker.mjs");
      await writeFile(
        preload,
        'if (process.argv[1]?.endsWith("daemon-worker.js")) await new Promise(resolve => setTimeout(resolve, 5000));',
      );
      const launch = await f.run(["--json", "start", "--home", home, "--timeout", "1"], {
        NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      });
      expect(launch.code).toBe(1);
      expect(launch.stderr).toContain("DAEMON_NOT_READY");
      expect(launch.stderr).toContain("remains running");
      expect(launch.stderr).toContain("Logs:");
      expect(launch.stderr).toContain("Status:");
      expect(launch.stderr).toContain("Stop:");
      const pending = await f.ok(["status", "--home", home]);
      expect(pending.localDaemon).toBe("not_ready");
      expect(pending.listen).toBeNull();
      process.kill(pending.pid, 0);
      const already = await f.ok(["start", "--home", home]);
      expect(already.action).toBe("already_running");
      expect(already.pid).toBe(pending.pid);
      // The slow worker becomes ready on its own schedule, not within the CLI's connect wait.
      await f.liveStatus(home);
      await f.ok(["project", "ls", "--home", home]);
      expect((await f.ok(["status", "--home", home])).pid).toBe(pending.pid);
      await f.ok(["daemon", "stop", "--home", home]);
    } finally {
      await f.close();
    }
  }, 60_000);

  test("worker restart preserves an already-running legacy supervisor's launch flags", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    const filePort = await port(),
      launchPort = await port();
    try {
      await f.configure(home, `127.0.0.1:${filePort}`);
      const launch = await startDaemonInstance({
        home,
        command: process.execPath,
        args: [
          path.join(repo, "packages/server/dist/scripts/supervisor-entrypoint.js"),
          "--no-relay",
          "--no-web-ui",
        ],
        // The legacy CLI translated --port into PASEO_LISTEN before spawning.
        env: { ...f.env, PASEO_LISTEN: `127.0.0.1:${launchPort}` },
        mode: "deployment",
        timeoutMs: 30_000,
        onAcquired: (lock) => f.adopt(home, lock),
      });
      const before = await f.liveStatus(home);
      expect(before.listen).toBe(`127.0.0.1:${launchPort}`);
      const restarted = await f.ok(["restart", "--home", home, "--timeout", "30"], {
        PASEO_LISTEN: `127.0.0.1:${filePort}`,
      });
      expect(restarted.supervisorPid).toBe(launch.instance.pid);
      expect(restarted.workerPid).not.toBe(before.workerPid);
      expect((await f.ok(["status", "--home", home])).listen).toBe(before.listen);
    } finally {
      await f.close();
    }
  }, 60_000);

  test("a password-protected worker under a supervisor that drops ownerEndpoint still serves local commands over IPC", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    const serverDist = path.join(repo, "packages/server/dist");
    // Supervisors up to v0.21.6 stay running across an in-place upgrade and publish only the
    // listen address and server ID that the new worker reports.
    const legacySupervisor = path.join(f.root, "legacy-supervisor.mjs");
    await writeFile(
      legacySupervisor,
      `
import { acquirePidLock, releasePidLock, updatePidLock } from ${JSON.stringify(pathToFileURL(path.join(serverDist, "server/server/pid-lock.js")).href)};
import { runSupervisor } from ${JSON.stringify(pathToFileURL(path.join(serverDist, "scripts/supervisor.js")).href)};
const home = process.env.PASEO_HOME;
const ownerPid = process.pid;
await acquirePidLock(home, null, { ownerPid });
runSupervisor({
  name: "LegacySupervisor",
  startupMessage: "Starting daemon worker",
  resolveWorkerEntry: () => ${JSON.stringify(path.join(serverDist, "server/server/daemon-worker.js"))},
  workerArgs: process.argv.slice(2),
  workerEnv: { ...process.env },
  workerExecArgv: [],
  restartOnCrash: true,
  onWorkerReady: ({ listen, serverId }) => updatePidLock(home, { listen, serverId }, { ownerPid }),
  onWorkerExit: () => updatePidLock(home, { listen: null, serverId: null }, { ownerPid }),
  onSupervisorExit: () => releasePidLock(home, { ownerPid }),
});
`,
    );
    try {
      await f.configure(home, ownPort);
      const configPath = path.join(home, "config.json");
      const config = JSON.parse(await readFile(configPath, "utf8"));
      config.daemon.auth = { password: await hashDaemonPassword("secret") };
      await writeFile(configPath, JSON.stringify(config));
      const launch = await startDaemonInstance({
        home,
        command: process.execPath,
        args: [legacySupervisor, "--no-relay", "--no-web-ui"],
        env: f.env,
        mode: "deployment",
        timeoutMs: 30_000,
        onAcquired: (lock) => f.adopt(home, lock),
      });
      const lock = JSON.parse(await readFile(path.join(home, "paseo.pid"), "utf8"));
      expect(lock.listen).toEqual(expect.any(String));
      expect(lock.ownerEndpoint).toBeUndefined();

      const before = await f.liveStatus(home);
      expect(before.pid).toBe(launch.instance.pid);
      expect(await f.ok(["ls", "--home", home])).toEqual([]);

      const denied = await f.run(["--json", "daemon", "status", "--host", before.listen], {
        PASEO_HOME: home,
      });
      expect(denied.code).toBe(1);
      expect(denied.stderr).toContain("AUTH_REQUIRED");

      const restarted = await f.ok(["restart", "--home", home, "--timeout", "30"]);
      expect(restarted.supervisorPid).toBe(launch.instance.pid);
      expect(restarted.workerPid).not.toBe(before.workerPid);
      expect((await f.liveStatus(home)).workerPid).toBe(restarted.workerPid);
      const record = JSON.parse(
        await readFile(path.join(home, "worker-owner-endpoint.json"), "utf8"),
      );
      expect(record.pid).toBe(restarted.workerPid);
      expect(await f.ok(["ls", "--home", home])).toEqual([]);

      await f.ok(["daemon", "stop", "--home", home, "--timeout", "15"]);
      expect(existsSync(path.join(home, "worker-owner-endpoint.json"))).toBe(false);
    } finally {
      await f.close();
    }
  }, 90_000);

  test.skipIf(process.platform === "win32")(
    "POSIX stop ignores a wrong endpoint even with copied identities; supported live identity overrides still restart",
    async () => {
      const f = await fixture();
      const [a, b] = f.homes as [string, string];
      try {
        await f.configure(a, `127.0.0.1:${await port()}`);
        await f.configure(b, `127.0.0.1:${await port()}`);
        await writeFile(path.join(b, "server-id"), "saved-b");
        await f.ok(["start", "--home", a, "--timeout", "30"]);
        await f.ok(["start", "--home", b, "--timeout", "30"], { PASEO_SERVER_ID: "live-b" });
        const beforeA = await f.liveStatus(a);
        expect((await f.liveStatus(b)).serverId).toBe("live-b");
        await f.ok(["restart", "--home", b, "--timeout", "30"]);
        const bLock = JSON.parse(await readFile(path.join(b, "paseo.pid"), "utf8"));
        await writeFile(
          path.join(b, "paseo.pid"),
          JSON.stringify({ ...bLock, listen: beforeA.listen }),
        );
        await writeFile(path.join(b, "server-id"), beforeA.serverId);
        await f.ok(["daemon", "stop", "--home", b]);
        expect((await f.liveStatus(a)).workerPid).toBe(beforeA.workerPid);
      } finally {
        await f.close();
      }
    },
    60_000,
  );

  test.skipIf(process.platform === "win32").each([["start"], ["daemon", "run"]])(
    "explicit cancellation before readiness cleans up only this launch: %j",
    async (...launchArgs) => {
      const f = await fixture();
      const home = f.homes[0]!;
      let child: ReturnType<typeof spawn> | undefined;
      try {
        await f.configure(home, `127.0.0.1:${await port()}`);
        const preload = path.join(f.root, "slow-worker.mjs");
        await writeFile(
          preload,
          'if (process.argv[1]?.endsWith("daemon-worker.js")) await new Promise(resolve => setTimeout(resolve, 30000));',
        );
        child = spawn(process.execPath, [cli, ...launchArgs, "--home", home], {
          cwd: repo,
          env: { ...f.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
          stdio: "ignore",
        });
        const exited = new Promise((resolve) => child!.once("exit", resolve));
        // The lock file exists before its contents identify the supervisor.
        const supervisorPid = await pollUntil(
          async () => (await readDaemonInstance(home))?.pid,
          (pid): pid is number => typeof pid === "number",
          10_000,
          "supervisor pid",
        );
        await f.ok(["status", "--home", home]);
        child.kill("SIGINT");
        await exited;
        expect(() => process.kill(supervisorPid!, 0)).toThrow();
        expect((await f.ok(["status", "--home", home])).localDaemon).toBe("stopped");
      } finally {
        child?.kill("SIGTERM");
        await f.close();
      }
    },
    60_000,
  );

  test.runIf(process.platform === "win32")(
    "Windows unbound stop requires explicit force",
    async () => {
      const f = await fixture();
      const home = f.homes[0]!;
      try {
        await f.configure(home, `127.0.0.1:${await port()}`);
        const preload = path.join(f.root, "slow-worker.mjs");
        await writeFile(
          preload,
          'if (process.argv[1]?.endsWith("daemon-worker.js")) await new Promise(resolve => setTimeout(resolve, 30000));',
        );
        const pending = await f.run(["--json", "start", "--home", home, "--timeout", "1"], {
          NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
        });
        expect(pending.stderr).toContain("DAEMON_NOT_READY");
        const refused = await f.run(["--json", "daemon", "stop", "--home", home]);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("STOP_NO_GRACEFUL_CHANNEL");
        const stopped = await f.ok(["daemon", "stop", "--home", home, "--force"]);
        expect(stopped.forced).toBe(true);
        expect(stopped.usedLifecycleRpc).toBe(false);
      } finally {
        await f.close();
      }
    },
    60_000,
  );

  test("empty explicit selectors never select the ambient daemon or create local state", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    try {
      await f.configure(home, ownPort);
      await f.ok(["start", "--home", home]);
      const before = await f.liveStatus(home);
      for (const args of [
        ["daemon", "stop", "--home", ""],
        ["daemon", "stop", "--host", ""],
        ["start", "--home", ""],
        ["daemon", "config", "set", "daemon.relay.enabled", "true", "--home", ""],
      ]) {
        const refused = await f.run(["--json", ...args], { PASEO_HOME: home });
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("TARGET_INVALID");
        expect((await f.liveStatus(home)).workerPid).toBe(before.workerPid);
        expect(existsSync(path.join(f.root, "paseo.pid"))).toBe(false);
        expect(existsSync(path.join(f.root, "config.json"))).toBe(false);
      }
    } finally {
      await f.close();
    }
  }, 60_000);

  test.skipIf(process.platform === "win32")(
    "restart confirms the replacement worker when a provider probe is slow",
    async () => {
      const f = await fixture();
      const home = f.homes[0]!;
      try {
        await f.configure(home, `127.0.0.1:${await port()}`);
        const provider = path.join(f.root, "slow-provider");
        await writeFile(
          provider,
          `#!${process.execPath}\nsetTimeout(() => console.log("provider 1.0.0"), 1800);\n`,
          { mode: 0o700 },
        );
        const configPath = path.join(home, "config.json");
        const config = JSON.parse(await readFile(configPath, "utf8"));
        config.agents = {
          ...config.agents,
          providers: { claude: { command: { mode: "replace", argv: [provider] } } },
        };
        await writeFile(configPath, JSON.stringify(config));
        const launch = await f.ok(["start", "--home", home, "--timeout", "30"]);
        const restarted = await f.ok(["restart", "--home", home, "--timeout", "30"]);
        expect(restarted.supervisorPid).toBe(launch.pid);
        expect(restarted.workerPid).not.toBe(restarted.previousWorkerPid);
      } finally {
        await f.close();
      }
    },
    60_000,
  );

  test("IPv6 publication supports home-selected query and worker restart", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    const endpoint = `[::1]:${await port()}`;
    try {
      await f.configure(home, endpoint);
      const launch = await f.ok(["start", "--home", home, "--timeout", "30"]);
      expect(launch.listen).toBe(endpoint);
      expect(await f.ok(["project", "ls", "--home", home])).toEqual([]);
      const restarted = await f.ok(["restart", "--home", home, "--timeout", "30"]);
      expect(restarted.supervisorPid).toBe(launch.pid);
      expect(restarted.workerPid).not.toBe(restarted.previousWorkerPid);
    } finally {
      await f.close();
    }
  }, 60_000);

  test("raw log following subscribes to a stored agent that exists only in B", async () => {
    const f = await fixture();
    const [a, b] = f.homes as [string, string];
    let follower: ReturnType<typeof spawn> | undefined;
    try {
      await f.configure(a, ownPort);
      await f.configure(b, ownPort);
      const agentId = "4de8b157-7614-4c38-b189-e50e57fb9498";
      const now = new Date().toISOString();
      await mkdir(path.join(b, "agents"));
      await writeFile(
        path.join(b, "agents", `${agentId}.json`),
        JSON.stringify({
          id: agentId,
          provider: "codex",
          cwd: f.root,
          title: "B-only stored agent",
          createdAt: now,
          updatedAt: now,
          lastStatus: "closed",
          persistence: null,
        }),
      );
      const launchA = await f.ok(["start", "--home", a]);
      await f.ok(["start", "--home", b]);
      const absent = await f.run(["logs", agentId, "--home", a]);
      expect(absent.stderr).toContain(`No agent found matching: ${agentId}`);
      follower = spawn(
        process.execPath,
        [cli, "logs", agentId, "--follow", "--tail", "0", "--home", b],
        {
          cwd: f.root,
          env: { ...f.env, PASEO_HOME: a, PASEO_HOST: launchA.listen },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let output = "",
        errors = "";
      follower.stdout!.on("data", (data) => {
        output += data;
      });
      follower.stderr!.on("data", (data) => {
        errors += data;
      });
      await pollUntil(
        () => output,
        (text) => text.includes("Following logs (no history;"),
        15_000,
        "log follow banner",
      );
      expect(errors).not.toContain("No agent found matching");
    } finally {
      if (follower && follower.exitCode === null) {
        const exited = new Promise((resolve) => follower!.once("exit", resolve));
        follower.kill("SIGINT");
        await exited;
      }
      await f.close();
    }
  }, 60_000);

  test("a connection pinned to an earlier supervisor refuses its replacement", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    try {
      await f.configure(home, `127.0.0.1:${await port()}`);
      await f.ok(["start", "--home", home]);
      const captured = (await readDaemonInstance(home))!;
      await f.ok(["daemon", "stop", "--home", home]);
      await f.ok(["start", "--home", home]);
      const before = await f.liveStatus(home);
      await expect(
        connectToDaemon({ target: { kind: "instance", home }, instance: captured, timeout: 1000 }),
      ).rejects.toMatchObject({ code: "DAEMON_REPLACED" });
      expect((await f.liveStatus(home)).workerPid).toBe(before.workerPid);
    } finally {
      await f.close();
    }
  }, 60_000);

  test("foreground deployment retains environment until its owner ends the launch; endpoint stop reports acknowledgment", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    const fileEndpoint = `127.0.0.1:${await port()}`,
      deploymentEndpoint = `127.0.0.1:${await port()}`,
      changedEndpoint = `127.0.0.1:${await port()}`;
    let deployment: ReturnType<typeof spawn> | undefined;
    try {
      await f.configure(home, fileEndpoint);
      deployment = spawn(process.execPath, [cli, "daemon", "run", "--home", home], {
        cwd: f.root,
        env: { ...f.env, PASEO_LISTEN: deploymentEndpoint, PASEO_RELAY_ENABLED: "false" },
        stdio: "ignore",
      });
      await pollUntil(
        async () => (await readDaemonInstance(home))?.listen,
        (listen) => listen === deploymentEndpoint,
        30_000,
        `deployment listener ${deploymentEndpoint}`,
      );
      const before = await f.liveStatus(home);
      expect(before.configuredListen).toBe(fileEndpoint);
      expect(await f.ok(["daemon", "run", "--home", home])).toMatchObject({
        action: "already_running",
        pid: before.pid,
      });
      expect((await f.liveStatus(home)).workerPid).toBe(before.workerPid);
      const changed = await f.ok([
        "daemon",
        "config",
        "set",
        "daemon.listen",
        changedEndpoint,
        "--home",
        home,
      ]);
      expect(changed.overrideControlledPaths).toContain("daemon.listen");
      const restarted = await f.ok(["restart", "--home", home], { PASEO_LISTEN: fileEndpoint });
      expect(restarted.supervisorPid).toBe(before.pid);
      expect((await f.ok(["status", "--home", home])).listen).toBe(deploymentEndpoint);
      const exited = new Promise((resolve) => deployment!.once("exit", resolve));
      const remote = await f.ok(["daemon", "stop", "--host", deploymentEndpoint]);
      expect(remote.action).toBe("shutdown_requested");
      await exited;
      const managed = await f.ok(["start", "--home", home]);
      expect(managed.listen).toBe(changedEndpoint);
      expect(managed.pid).not.toBe(before.pid);
    } finally {
      if (deployment?.exitCode === null) deployment.kill("SIGTERM");
      await f.close();
    }
  }, 90_000);

  test("malformed configuration cannot turn a readiness timeout into launch cancellation", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    let starter: ReturnType<typeof spawn> | undefined;
    try {
      await f.configure(home, `127.0.0.1:${await port()}`);
      const configPath = path.join(home, "config.json");
      const saved = await readFile(configPath, "utf8");
      const preload = path.join(f.root, "slow-worker.mjs");
      await writeFile(
        preload,
        'if (process.argv[1]?.endsWith("daemon-worker.js")) await new Promise(resolve => setTimeout(resolve, 30000));',
      );
      starter = spawn(
        process.execPath,
        [cli, "--json", "start", "--home", home, "--timeout", "2"],
        {
          cwd: f.root,
          env: { ...f.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let errors = "";
      starter.stderr!.on("data", (data) => {
        errors += data;
      });
      const exited = new Promise((resolve) => starter!.once("exit", resolve));
      await pollUntil(
        async () => (await readDaemonInstance(home))?.pid,
        (pid) => Boolean(pid),
        10_000,
        "daemon instance pid",
      );
      const captured = (await readDaemonInstance(home))!;
      await f.ok(["status", "--home", home]);
      await writeFile(configPath, "{");
      await exited;
      expect(errors).toContain("DAEMON_NOT_READY");
      expect(errors).toContain(path.join(home, "daemon.log"));
      process.kill(captured.pid, 0);
      await writeFile(configPath, saved);
      await f.ok(["status", "--home", home]);
    } finally {
      if (starter?.exitCode === null) starter.kill("SIGTERM");
      await f.close();
    }
  }, 60_000);

  test("a background start that fails before the supervisor logs names the cause in a log that exists", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    const configPath = path.join(home, "config.json");
    try {
      await mkdir(home, { recursive: true });
      await writeFile(configPath, '{"version":1,');
      const failed = await f.run(["daemon", "start", "--home", home, "--timeout", "30"]);
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain(`Logs: ${path.join(home, "daemon.log")}`);
      expect(failed.stderr).toContain(`Invalid JSON in ${configPath}`);
      expect(await readFile(path.join(home, "daemon.log"), "utf8")).toContain(
        `Invalid JSON in ${configPath}`,
      );
    } finally {
      await f.close();
    }
  }, 60_000);

  test("onboarding preserves an existing MCP choice unless explicitly supplied", async () => {
    const f = await fixture();
    const home = f.homes[0]!;
    try {
      await f.configure(home, `127.0.0.1:${await port()}`);
      await f.ok(["daemon", "config", "set", "daemon.mcp.enabled", "false", "--home", home]);
      for (const flags of [[], ["--no-mcp"]]) {
        const onboard = await f.run(["onboard", "--home", home, "--voice", "disable", ...flags]);
        expect(onboard.code, onboard.stderr).toBe(0);
        expect(
          (await f.ok(["daemon", "config", "get", "daemon.mcp.enabled", "--home", home])).value,
        ).toBe(false);
      }
    } finally {
      await f.close();
    }
  }, 60_000);
});
