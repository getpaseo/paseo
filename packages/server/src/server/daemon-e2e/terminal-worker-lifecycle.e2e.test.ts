import { afterEach, describe, expect, test } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { readDaemonInstance, stopDaemonInstance } from "../daemon-instance.js";
import { currentBootId } from "../pid-lock.js";
import { findFreePort } from "../workspace-service-port-allocator.js";
import { resolveTerminalWorkerSocketPath } from "../../terminal/terminal-worker-socket-path.js";
import { connectTerminalWorker } from "../../terminal/terminal-worker-client.js";
import { identifyTerminalWorker } from "../../terminal/terminal-worker-ownership.js";
import { createTerminalWorkerProcessInspector } from "../../terminal/terminal-worker-processes.js";
import { reapTerminalWorkers } from "../../terminal/terminal-worker-reaper.js";
import { launchTerminalWorker } from "../../terminal/terminal-worker-launch.js";
import { prepareTerminalWorkerRuntime } from "../../terminal/terminal-worker-runtime.js";
import { createWorkerTerminalManager } from "../../terminal/worker-terminal-manager.js";
import {
  listTerminalWorkerRecords,
  writeTerminalWorkerRecord,
  type TerminalWorkerRecord,
} from "../../terminal/terminal-worker-record.js";
import { waitForProcessExit } from "../../test-utils/process-probe.js";
import {
  buildAtomicPublishSnippet,
  buildTcpTestProgramScript,
  probeTcpPort,
} from "../../test-utils/tcp-test-program.js";
import { createTempDirSync, removeTempDir } from "../../test-utils/temp-dir.js";

// Real supervisors started through scripts/supervisor-entrypoint.ts, driven by DaemonClient the
// way the app drives them. Every daemon, worker and program here lives in a throwaway home and
// is killed in afterEach; nothing touches another daemon.

const SERVER_ROOT = path.resolve(import.meta.dirname, "../../..");
const SUPERVISOR_ENTRY = path.join(SERVER_ROOT, "scripts/supervisor-entrypoint.ts");
const READY_TIMEOUT_MS = 90_000;
const POSIX = process.platform !== "win32";
const inspector = createTerminalWorkerProcessInspector();

interface Harness {
  home: string;
  workDir: string;
  supervisor: ChildProcess;
  output: () => string;
}

const harnesses: Harness[] = [];
const extraChildren: ChildProcess[] = [];
const extraProcesses: Array<{ pid: number; startedAt: string }> = [];
const extraWorkerHomes: string[] = [];
const extraDirs: string[] = [];

async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  // A function is read at failure time, for output that arrives during the wait.
  message: string | (() => string),
  timeoutMs = READY_TIMEOUT_MS,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  }
  const detail = typeof message === "function" ? message() : message;
  throw new Error(`${detail}${lastError ? ` (last error: ${String(lastError)})` : ""}`);
}

async function readSupervisorListen(harness: Harness): Promise<string | null> {
  const instance = await readDaemonInstance(harness.home);
  return instance && instance.pid === harness.supervisor.pid ? instance.listen : null;
}

async function startSupervisor(options: { pathPrefix?: string } = {}): Promise<Harness> {
  const home = createTempDirSync("tw-life-", { cleanup: "manual" });
  const workDir = path.join(home, "work");
  mkdirSync(workDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_"))),
    HOME: home,
    USERPROFILE: home,
    PASEO_HOME: home,
    PASEO_LISTEN: "127.0.0.1:0",
    PASEO_RELAY_ENABLED: "false",
    PASEO_NODE_INSPECT: "0",
    PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: "0",
    PASEO_DICTATION_ENABLED: "0",
    PASEO_VOICE_MODE_ENABLED: "0",
    CI: "true",
  };
  if (options.pathPrefix) {
    env.PATH = `${options.pathPrefix}${path.delimiter}${env.PATH ?? ""}`;
  }
  let output = "";
  const supervisor = spawn(
    process.execPath,
    ["--import", "tsx", SUPERVISOR_ENTRY, "--dev", "--no-relay"],
    { cwd: SERVER_ROOT, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  supervisor.stdout?.on("data", (chunk) => (output = (output + String(chunk)).slice(-20_000)));
  supervisor.stderr?.on("data", (chunk) => (output = (output + String(chunk)).slice(-20_000)));
  const harness: Harness = { home, workDir, supervisor, output: () => output };
  harnesses.push(harness);
  await waitFor(
    () => readSupervisorListen(harness),
    () => {
      const logPath = path.join(home, "daemon.log");
      const log = existsSync(logPath) ? readFileSync(logPath, "utf8").slice(-20_000) : "";
      return `supervisor did not become ready (exit code ${supervisor.exitCode}):\n${output}\ndaemon.log:\n${log}`;
    },
  );
  return harness;
}

async function connect(harness: Harness): Promise<DaemonClient> {
  return waitFor(async () => {
    const listen = await readSupervisorListen(harness);
    if (!listen) return null;
    const client = new DaemonClient({
      url: `ws://${listen}/ws`,
      connectTimeoutMs: 5_000,
      reconnect: { enabled: false },
    });
    try {
      await client.connect();
      return client;
    } catch (error) {
      await client.close().catch(() => undefined);
      throw error;
    }
  }, "cannot connect to the daemon");
}

// A plain `paseo daemon stop`: SIGTERM on POSIX, the shutdown RPC where there is no signal
// for it (Windows refuses a graceful stop without one).
async function stopDaemon(harness: Harness): Promise<void> {
  await stopDaemonInstance(harness.home, {
    requestShutdown: async () => {
      const client = await connect(harness);
      try {
        await client.shutdownServer();
      } finally {
        await client.close();
      }
    },
  });
}

async function daemonWorkerPid(client: DaemonClient): Promise<number> {
  return (await client.getDaemonStatus()).pid;
}

async function waitForReplacement(harness: Harness, previousPid: number): Promise<DaemonClient> {
  return waitFor(async () => {
    const client = await connect(harness);
    const pid = await daemonWorkerPid(client).catch(() => previousPid);
    if (pid !== previousPid) return client;
    await client.close();
    return null;
  }, "the daemon worker was not replaced");
}

async function createWorkspace(client: DaemonClient, harness: Harness): Promise<string> {
  const result = await client.createWorkspace({
    source: { kind: "directory", path: harness.workDir },
    title: "lifecycle",
  });
  if (!result.workspace) throw new Error(result.error ?? "workspace creation failed");
  return result.workspace.id;
}

interface MarkedTerminal {
  id: string;
  programPid: number;
  port: number;
}

// A terminal whose program listens on loopback TCP, writes its pid + port, prints a marker and echoes each input line.
async function createMarkedTerminal(
  client: DaemonClient,
  harness: Harness,
  workspaceId: string,
  marker: string,
): Promise<MarkedTerminal> {
  const infoFile = path.join(harness.workDir, `${marker}.json`);
  const created = await client.createTerminal(harness.workDir, marker, undefined, {
    workspaceId,
    command: process.execPath,
    args: [
      "-e",
      `const fs = require("node:fs");
       const net = require("node:net");
       const server = net.createServer((socket) => {
         socket.on("error", () => {});
       });
       server.listen(0, "127.0.0.1", () => {
         ${buildAtomicPublishSnippet(
           JSON.stringify(infoFile),
           "JSON.stringify({ pid: process.pid, port: server.address().port })",
         )};
         console.log(${JSON.stringify(marker)});
       });
       process.stdin.on("data", (data) => console.log("ECHO:" + data.toString().trim()));`,
    ],
  });
  if (!created.terminal) throw new Error(created.error ?? "terminal creation failed");
  const info = await waitFor(
    () =>
      existsSync(infoFile)
        ? (JSON.parse(readFileSync(infoFile, "utf8")) as { pid: number; port: number })
        : null,
    "terminal program did not start",
    10_000,
  );
  await waitForScreen(client, created.terminal.id, marker);
  return { id: created.terminal.id, programPid: info.pid, port: info.port };
}

// A shell program that ignores SIGHUP. With `exec`, the shell becomes `sleep`: same pid and
// birth time, another command line. Without it, `sleep` runs as the shell's child.
async function createHupResistantTerminal(
  client: DaemonClient,
  harness: Harness,
  workspaceId: string,
  name: string,
  mode: "exec" | "child",
): Promise<{
  id: string;
  shellPid: number;
  shellStartedAt: string;
  sleepPid: number;
  sleepStartedAt: string;
}> {
  const shellPidFile = path.join(harness.workDir, `${name}.shell.pid`);
  const sleepPidFile = path.join(harness.workDir, `${name}.sleep.pid`);
  const script =
    mode === "exec"
      ? `trap '' HUP; echo $$ > '${shellPidFile}'; echo $$ > '${sleepPidFile}'; exec sleep 100000`
      : `trap '' HUP; echo $$ > '${shellPidFile}'; sleep 100000 & echo $! > '${sleepPidFile}'; wait`;
  const created = await client.createTerminal(harness.workDir, name, undefined, {
    workspaceId,
    command: "/bin/sh",
    args: ["-c", script],
  });
  if (!created.terminal) throw new Error(created.error ?? "terminal creation failed");
  const read = (file: string) =>
    existsSync(file) && readFileSync(file, "utf8").trim()
      ? Number(readFileSync(file, "utf8").trim())
      : null;
  const shellPid = await waitFor(() => read(shellPidFile), "shell did not start", 10_000);
  const sleepPid = await waitFor(() => read(sleepPidFile), "sleep did not start", 10_000);
  const shellStartedAt = await waitFor(
    async () => {
      const inspection = await inspector.inspect(shellPid);
      return inspection.status === "alive" ? inspection.snapshot.startedAt : null;
    },
    "shell birth time unavailable",
    10_000,
  );
  // `exec` replaces the shell; wait until the process really is `sleep`.
  const sleepStartedAt = await waitFor(
    async () => {
      const inspection = await inspector.inspect(sleepPid);
      return inspection.status === "alive" && inspection.snapshot.commandLine?.startsWith("sleep")
        ? inspection.snapshot.startedAt
        : null;
    },
    "sleep did not start",
    10_000,
  );
  extraProcesses.push(
    { pid: shellPid, startedAt: shellStartedAt },
    { pid: sleepPid, startedAt: sleepStartedAt },
  );
  return { id: created.terminal.id, shellPid, shellStartedAt, sleepPid, sleepStartedAt };
}

async function screen(client: DaemonClient, terminalId: string): Promise<string> {
  return (await client.captureTerminal(terminalId, { stripAnsi: true })).lines.join("\n");
}

async function waitForScreen(client: DaemonClient, terminalId: string, text: string) {
  await waitFor(
    async () => (await screen(client, terminalId)).includes(text),
    `terminal ${terminalId} never showed ${text}`,
    15_000,
  );
}

async function expectKept(
  client: DaemonClient,
  terminal: MarkedTerminal,
  marker: string,
  trigger: string,
) {
  const listed = await client.listTerminals(undefined, undefined, {});
  expect(listed.terminals.map((entry) => entry.id)).toContain(terminal.id);
  expect(await probeTcpPort(terminal.port)).toBe("alive");
  expect(await screen(client, terminal.id)).toContain(marker);
  client.sendTerminalInput(terminal.id, { type: "input", data: `after-${trigger}\r` });
  await waitForScreen(client, terminal.id, `ECHO:after-${trigger}`);
}

async function liveRecords(home: string): Promise<TerminalWorkerRecord[]> {
  return (await listTerminalWorkerRecords(home)).flatMap((file) =>
    "record" in file ? [file.record] : [],
  );
}

async function currentWorkerRecord(home: string): Promise<TerminalWorkerRecord> {
  const records = await liveRecords(home);
  if (records.length !== 1) throw new Error(`expected one worker record, found ${records.length}`);
  return records[0]!;
}

async function spawnUnrelated(
  workDir: string,
  name: string,
): Promise<{ child: ChildProcess; port: number }> {
  const portFile = path.join(workDir, `${name}.port`);
  const child = spawn(process.execPath, ["-e", buildTcpTestProgramScript(portFile)], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  extraChildren.push(child);
  const port = await waitFor(
    () => (existsSync(portFile) ? Number(readFileSync(portFile, "utf8")) : null),
    `unrelated process ${name} did not bind loopback port`,
    10_000,
  );
  return { child, port };
}

async function killRunningChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // gone
  }
  await waitForProcessExit({ kind: "child-process", child }, { timeoutMs: 5_000 }).catch(
    () => undefined,
  );
}

async function cleanupHarness(harness: Harness): Promise<void> {
  if (harness.supervisor.exitCode === null && harness.supervisor.signalCode === null) {
    try {
      harness.supervisor.kill("SIGCONT");
    } catch {
      // gone
    }
  }
  await stopDaemonInstance(harness.home, { force: true, timeoutMs: 15_000 }).catch(() => undefined);
  await killRunningChild(harness.supervisor);
  for (const record of await liveRecords(harness.home)) {
    const ownership = await identifyTerminalWorker(record, { inspector }).catch(() => null);
    if (ownership && (ownership.status === "owned" || ownership.status === "stranded")) {
      try {
        process.kill(record.pid, "SIGCONT");
      } catch {
        // gone
      }
    }
  }
  await reapTerminalWorkers({ paseoHome: harness.home, gracefulMs: 0 }).catch(() => undefined);
  await removeTempDir(harness.home);
}

async function cleanupExtraProcess(proc: { pid: number; startedAt: string }): Promise<void> {
  const inspection = await inspector.inspect(proc.pid).catch(() => null);
  if (inspection?.status !== "alive" || inspection.snapshot.startedAt !== proc.startedAt) {
    return;
  }
  try {
    process.kill(proc.pid, "SIGKILL");
  } catch {
    // gone
  }
}

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await cleanupHarness(harness);
  }
  for (const home of extraWorkerHomes.splice(0)) {
    await reapTerminalWorkers({ paseoHome: home, gracefulMs: 0 }).catch(() => undefined);
  }
  for (const child of extraChildren.splice(0)) {
    await killRunningChild(child);
  }
  for (const proc of extraProcesses.splice(0)) {
    await cleanupExtraProcess(proc);
  }
  for (const dir of extraDirs.splice(0)) {
    await removeTempDir(dir);
  }
});

describe("terminals across daemon restarts", { timeout: 240_000 }, () => {
  test("Settings restart keeps the terminal; Settings restart and close terminals kills it", async () => {
    const harness = await startSupervisor();
    let client = await connect(harness);
    const workspaceId = await createWorkspace(client, harness);
    const terminal = await createMarkedTerminal(client, harness, workspaceId, "MARKER-SETTINGS");
    const workerRecord = await currentWorkerRecord(harness.home);

    // Exactly what the app sends from Settings: no killTerminals.
    let daemonPid = await daemonWorkerPid(client);
    await client.restartServer("settings_update");
    await client.close();
    client = await waitForReplacement(harness, daemonPid);
    await expectKept(client, terminal, "MARKER-SETTINGS", "settings-restart");
    expect((await currentWorkerRecord(harness.home)).pid).toBe(workerRecord.pid);

    daemonPid = await daemonWorkerPid(client);
    await client.restartServer("settings_update", undefined, { killTerminals: true });
    await client.close();
    client = await waitForReplacement(harness, daemonPid);
    await waitForProcessExit({ kind: "tcp", port: terminal.port }, { timeoutMs: 15_000 });
    await waitForProcessExit(
      { kind: "terminal-worker", record: workerRecord },
      { timeoutMs: 15_000 },
    );
    expect((await client.listTerminals(undefined, undefined, {})).terminals).toEqual([]);
    expect(
      (await liveRecords(harness.home)).every((record) => record.pid !== workerRecord.pid),
    ).toBe(true);
    await client.close();
  });

  test("a keep-terminals restart preserves explicit service leases until all owners are archived", async () => {
    const harness = await startSupervisor();
    const port = await findFreePort();
    let client = await connect(harness);
    const createConfiguredWorkspace = async (
      name: string,
      config: Record<string, unknown>,
    ): Promise<string> => {
      const directory = path.join(harness.workDir, name);
      mkdirSync(directory);
      writeFileSync(path.join(directory, "paseo.json"), JSON.stringify(config));
      const result = await client.createWorkspace({
        source: { kind: "directory", path: directory },
      });
      if (!result.workspace) throw new Error(result.error ?? "workspace creation failed");
      return result.workspace.id;
    };

    try {
      const serviceConfig = {
        scripts: {
          api: {
            type: "service",
            port,
            // Keep the service alive without listening so only the lease excludes this port.
            command:
              "node -e \"console.log('Explicit service port: ' + process.env.PASEO_PORT); setInterval(() => {}, 60000)\"",
          },
        },
      };
      const startOwner = async (name: string) => {
        const workspaceId = await createConfiguredWorkspace(name, serviceConfig);
        const started = await client.startWorkspaceScriptWithStatus(workspaceId, "api");
        expect(started.error).toBeNull();
        expect(started.script).toMatchObject({ lifecycle: "running", port });
        const terminalId = started.script?.terminalId;
        if (!terminalId) throw new Error("service has no terminal");
        await waitForScreen(client, terminalId, `Explicit service port: ${port}`);
        return { workspaceId, terminalId };
      };
      const first = await startOwner("service-one");
      const second = await startOwner("service-two");
      const launchWorkspace = await createConfiguredWorkspace("launch", {
        worktree: { servicePorts: { range: `${port}-${port}`, blockSize: 1 } },
        launches: { dev: { command: 'node -e "setInterval(() => {}, 60000)"' } },
      });
      const unavailable = {
        error: `No available workspace port block in configured range ${port}-${port}`,
      };
      const startLaunch = () => client.startWorkspaceLaunch(launchWorkspace, "dev");
      await expect(startLaunch()).resolves.toMatchObject(unavailable);

      const workerPid = (await currentWorkerRecord(harness.home)).pid;
      const daemonPid = await daemonWorkerPid(client);
      await client.restartServer("settings_update");
      await client.close();
      client = await waitForReplacement(harness, daemonPid);
      expect((await currentWorkerRecord(harness.home)).pid).toBe(workerPid);
      await expect(startLaunch()).resolves.toMatchObject(unavailable);

      for (const { workspaceId, terminalId } of [first, second]) {
        await expect(client.listWorkspaceScripts(workspaceId)).resolves.toMatchObject({
          error: null,
          scripts: [{ scriptName: "api", lifecycle: "running", terminalId, port }],
        });
      }
      await expect(
        client.startWorkspaceScriptWithStatus(first.workspaceId, "api"),
      ).resolves.toMatchObject({
        error: "Script 'api' is already running",
      });
      await expect(client.archiveWorkspace(first.workspaceId)).resolves.toMatchObject({
        error: null,
      });
      await expect(
        client.listTerminals(undefined, undefined, { workspaceId: first.workspaceId }),
      ).resolves.toMatchObject({
        terminals: [],
      });
      await expect(startLaunch()).resolves.toMatchObject(unavailable);
      await expect(client.archiveWorkspace(second.workspaceId)).resolves.toMatchObject({
        error: null,
      });
      await expect(
        client.listTerminals(undefined, undefined, { workspaceId: second.workspaceId }),
      ).resolves.toMatchObject({
        terminals: [],
      });
      await expect(startLaunch()).resolves.toMatchObject({
        error: null,
        launch: { lifecycle: "running", portBase: port, portEnd: port },
      });
    } finally {
      await client.close();
    }
  });

  test("a daemon crash keeps the terminal; the restarted daemon lists it", async () => {
    const harness = await startSupervisor();
    let client = await connect(harness);
    const workspaceId = await createWorkspace(client, harness);
    const terminal = await createMarkedTerminal(client, harness, workspaceId, "MARKER-CRASH");
    const daemonPid = await daemonWorkerPid(client);
    const supervisorPid = harness.supervisor.pid!;
    const occupied = createServer((socket) => socket.destroy());
    const listen = await readSupervisorListen(harness);
    expect(listen).toMatch(/^127\.0\.0\.1:[1-9]\d*$/);
    const port = Number(new URL(`ws://${listen}`).port);
    try {
      if (POSIX) process.kill(supervisorPid, "SIGSTOP");
      try {
        process.kill(daemonPid, "SIGKILL");
        await client.close();
        if (POSIX) {
          // Hold the old endpoint before the supervisor can launch the next worker.
          await waitFor(
            async () => {
              occupied.listen(port, "127.0.0.1");
              await once(occupied, "listening");
              return true;
            },
            "could not occupy the old daemon endpoint",
            5_000,
          );
        }
      } finally {
        if (POSIX) process.kill(supervisorPid, "SIGCONT");
      }
      client = await waitForReplacement(harness, daemonPid);
      await expectKept(client, terminal, "MARKER-CRASH", "crash");
      await client.close();
    } finally {
      occupied.close();
    }
  });

  test("daemon.update.request restarts the daemon and keeps the terminal", async () => {
    // Fake npm only: `ls` reports this checkout as the global install at the daemon's
    // version, `install -g` does nothing, and anything else fails so real npm never runs.
    const fakeBin = createTempDirSync("tw-npm-", { cleanup: "manual" });
    extraDirs.push(fakeBin);
    const listing = JSON.stringify({
      path: path.join(fakeBin, "global"),
      dependencies: {
        "@getpaseo/cli": {
          version: resolveDaemonVersion(import.meta.url),
          path: SERVER_ROOT,
        },
      },
    });
    const fakeNpm = path.join(fakeBin, "fake-npm.cjs");
    writeFileSync(
      fakeNpm,
      `const args = process.argv.slice(2);
const has = (...tokens) => tokens.every((token) => args.includes(token));
if (has("-g", "ls", "@getpaseo/cli", "--json", "--depth=0", "--long")) {
  process.stdout.write(${JSON.stringify(listing)} + "\\n");
} else if (args[0] === "install" && has("-g", "@getpaseo/cli@latest")) {
  // The installed version is already the running one: nothing to do.
} else {
  process.stderr.write("unexpected npm call: " + args.join(" ") + "\\n");
  process.exit(1);
}
`,
    );
    const npmScript = path.join(fakeBin, "npm");
    writeFileSync(npmScript, `#!/bin/sh\nexec "${process.execPath}" "${fakeNpm}" "$@"\n`);
    chmodSync(npmScript, 0o755);
    writeFileSync(path.join(fakeBin, "npm.cmd"), `@"${process.execPath}" "${fakeNpm}" %*\r\n`);
    const harness = await startSupervisor({ pathPrefix: fakeBin });
    let client = await connect(harness);
    const workspaceId = await createWorkspace(client, harness);
    const terminal = await createMarkedTerminal(client, harness, workspaceId, "MARKER-UPDATE");
    const daemonPid = await daemonWorkerPid(client);

    const update = await client.updateDaemon();
    expect(update).toMatchObject({ success: true });
    await client.close();
    client = await waitForReplacement(harness, daemonPid);
    await expectKept(client, terminal, "MARKER-UPDATE", "update");
    await client.close();
  });

  test.skipIf(!POSIX)(
    "POSIX: a kill restart whose shutdown hangs closes terminals before the respawn",
    async () => {
      const harness = await startSupervisor();
      let client = await connect(harness);
      const workspaceId = await createWorkspace(client, harness);
      const terminal = await createMarkedTerminal(client, harness, workspaceId, "MARKER-HUNG");
      const daemonPid = await daemonWorkerPid(client);
      const supervisorPid = harness.supervisor.pid!;
      const logPath = path.join(harness.home, "daemon.log");

      // Barrier: the supervisor is paused, so the restart intent waits in its IPC channel.
      // The daemon's own log line marks the intent dispatched; then the daemon is paused, so
      // its graceful shutdown can never run and the supervisor's force path must.
      process.kill(supervisorPid, "SIGSTOP");
      await client.restartServer("settings_update", undefined, { killTerminals: true });
      await waitFor(
        () => readFileSync(logPath, "utf8").includes("Lifecycle intent dispatched"),
        "the daemon never dispatched the restart intent",
        15_000,
      );
      process.kill(daemonPid, "SIGSTOP");
      expect(await probeTcpPort(terminal.port)).toBe("alive");
      process.kill(supervisorPid, "SIGCONT");
      await client.close();

      client = await waitForReplacement(harness, daemonPid);
      const log = readFileSync(logPath, "utf8");
      const forced = log.indexOf("forcing process tree kill");
      const cleaned = log.indexOf('"msg":"Terminal cleanup finished","when":"before_respawn"');
      const respawned = log.indexOf('"msg":"Spawning worker"', forced);
      expect(forced).toBeGreaterThan(-1);
      expect(cleaned).toBeGreaterThan(forced);
      expect(respawned).toBeGreaterThan(cleaned);
      await waitForProcessExit({ kind: "tcp", port: terminal.port }, { timeoutMs: 5_000 });
      expect((await client.listTerminals(undefined, undefined, {})).terminals).toEqual([]);
      await client.close();
    },
  );
});

describe("terminals when the daemon stops", { timeout: 240_000 }, () => {
  test.skipIf(!POSIX)(
    "POSIX: stop closes a terminal whose program ignores HUP, child process included",
    async () => {
      const harness = await startSupervisor();
      const client = await connect(harness);
      const workspaceId = await createWorkspace(client, harness);
      const terminal = await createHupResistantTerminal(
        client,
        harness,
        workspaceId,
        "hup",
        "child",
      );
      const workerRecord = await currentWorkerRecord(harness.home);
      await client.close();
      await stopDaemon(harness);
      await waitForProcessExit(
        { kind: "process-identity", pid: terminal.shellPid, startedAt: terminal.shellStartedAt },
        { timeoutMs: 15_000 },
      );
      await waitForProcessExit(
        { kind: "process-identity", pid: terminal.sleepPid, startedAt: terminal.sleepStartedAt },
        { timeoutMs: 15_000 },
      );
      await waitForProcessExit(
        { kind: "terminal-worker", record: workerRecord },
        { timeoutMs: 15_000 },
      );
      expect(await liveRecords(harness.home)).toEqual([]);
    },
  );

  for (const force of [false, true]) {
    test.skipIf(!POSIX)(
      `POSIX: worker death reaps an exec'd HUP-resistant program and ${force ? "stop --force" : "stop"} closes its replacement`,
      async () => {
        const harness = await startSupervisor();
        const client = await connect(harness);
        const workspaceId = await createWorkspace(client, harness);
        const terminal = await createHupResistantTerminal(
          client,
          harness,
          workspaceId,
          "orphan",
          "exec",
        );
        const workerRecord = await currentWorkerRecord(harness.home);
        const daemonPid = await daemonWorkerPid(client);
        process.kill(workerRecord.pid, "SIGKILL");
        await waitForProcessExit(
          { kind: "terminal-worker", record: workerRecord },
          { timeoutMs: 15_000 },
        );
        await waitForProcessExit(
          {
            kind: "process-identity",
            pid: terminal.sleepPid,
            startedAt: terminal.sleepStartedAt,
          },
          { timeoutMs: 15_000 },
        );
        await waitFor(
          async () => (await client.listTerminals(undefined, undefined, {})).terminals.length === 0,
          "dead terminal was not removed",
        );
        expect(await daemonWorkerPid(client)).toBe(daemonPid);
        const replacement = await createMarkedTerminal(client, harness, workspaceId, "RECOVERED");
        await expectKept(client, replacement, "RECOVERED", "worker-death");
        await client.close();
        await stopDaemonInstance(harness.home, { force });
        await waitForProcessExit(
          {
            kind: "process-identity",
            pid: terminal.sleepPid,
            startedAt: terminal.sleepStartedAt,
          },
          { timeoutMs: 15_000 },
        );
        await waitForProcessExit({ kind: "tcp", port: replacement.port }, { timeoutMs: 15_000 });
        expect(await liveRecords(harness.home)).toEqual([]);
      },
    );
  }

  test.skipIf(!POSIX)(
    "POSIX: stop --force kills a stopped (SIGSTOP) worker and its terminal",
    async () => {
      const harness = await startSupervisor();
      const client = await connect(harness);
      const workspaceId = await createWorkspace(client, harness);
      const terminal = await createMarkedTerminal(client, harness, workspaceId, "MARKER-STOPPED");
      const workerRecord = await currentWorkerRecord(harness.home);
      await client.close();
      process.kill(workerRecord.pid, "SIGSTOP");
      await stopDaemonInstance(harness.home, { force: true });
      await waitForProcessExit(
        { kind: "terminal-worker", record: workerRecord },
        { timeoutMs: 15_000 },
      );
      await waitForProcessExit({ kind: "tcp", port: terminal.port }, { timeoutMs: 15_000 });
      expect(await liveRecords(harness.home)).toEqual([]);
    },
  );

  test("the worker socket rejects a wrong secret and leaves its terminals alone", async () => {
    const harness = await startSupervisor();
    const client = await connect(harness);
    const workspaceId = await createWorkspace(client, harness);
    const terminal = await createMarkedTerminal(client, harness, workspaceId, "MARKER-AUTH");
    const record = await currentWorkerRecord(harness.home);
    await expect(
      connectTerminalWorker({ socketPath: record.socketPath, secret: "not-the-secret" }),
    ).rejects.toThrow();
    await expectKept(client, terminal, "MARKER-AUTH", "auth");
    await client.close();
  });

  test("stop and stop --force never signal processes a stale or earlier-boot record names", async () => {
    const harness = await startSupervisor();
    const client = await connect(harness);
    await client.close();
    const reused = await spawnUnrelated(harness.workDir, "reused");
    const earlierBoot = await spawnUnrelated(harness.workDir, "earlier-boot");
    const base = await currentWorkerRecord(harness.home);
    // A reused pid with its old record-specific socket gone must never be signaled.
    writeTerminalWorkerRecord(harness.home, {
      ...base,
      recordId: "stale-record",
      pid: reused.child.pid!,
      socketPath: resolveTerminalWorkerSocketPath({
        paseoHome: harness.home,
        workerPid: reused.child.pid!,
        recordId: "stale-record",
      }),
      terminals: [{ id: "t-stale", pid: reused.child.pid!, startedAt: "Thu Jan  1 00:00:00 1970" }],
    });
    // Records from an earlier boot are retired before checking any process.
    writeTerminalWorkerRecord(harness.home, {
      ...base,
      recordId: "earlier-boot-record",
      pid: earlierBoot.child.pid!,
      bootId: currentBootId() ? "another-boot" : null,
      createdAt: "2000-01-01T00:00:00.000Z",
      terminals: [{ id: "t-boot", pid: earlierBoot.child.pid!, startedAt: null }],
    });

    await stopDaemon(harness);
    expect(reused.child.exitCode).toBeNull();
    expect(await probeTcpPort(reused.port)).toBe("alive");
    expect(earlierBoot.child.exitCode).toBeNull();
    expect(await probeTcpPort(earlierBoot.port)).toBe("alive");
    expect(await liveRecords(harness.home)).toEqual([]);

    // A second round through --force, with the stale record put back.
    writeTerminalWorkerRecord(harness.home, {
      ...base,
      recordId: "stale-record",
      pid: reused.child.pid!,
      socketPath: resolveTerminalWorkerSocketPath({
        paseoHome: harness.home,
        workerPid: reused.child.pid!,
        recordId: "stale-record",
      }),
      terminals: [{ id: "t-stale", pid: reused.child.pid!, startedAt: "Thu Jan  1 00:00:00 1970" }],
    });
    await stopDaemonInstance(harness.home, { force: true });
    expect(reused.child.exitCode).toBeNull();
    expect(await probeTcpPort(reused.port)).toBe("alive");
    expect(await liveRecords(harness.home)).toEqual([]);
  });
});

describe("a worker launched from its own copy", { timeout: 240_000 }, () => {
  // What a built daemon does: bundle the worker, copy bundle + shell integration + node-pty into
  // the home, launch from the copy. Here the copy's node-pty (ConPTY on Windows) opens a real
  // terminal; nothing is loaded from this checkout once the worker runs.
  test("opens a terminal and runs a command from the copied bundle and node-pty", async () => {
    const home = createTempDirSync("tw-copy-home-", { cleanup: "manual" });
    const bundleDirectory = createTempDirSync("tw-copy-bundle-", { cleanup: "manual" });
    extraDirs.push(home, bundleDirectory);
    extraWorkerHomes.push(home);
    const buildScript = path.join(SERVER_ROOT, "scripts/build-terminal-worker.mjs");
    const { buildTerminalWorkerBundle } = (await import(buildScript)) as {
      buildTerminalWorkerBundle(input: { outDir: string }): Promise<void>;
    };
    await buildTerminalWorkerBundle({ outDir: bundleDirectory });
    const nodePtyDirectory = path.dirname(
      createRequire(import.meta.url).resolve("node-pty/package.json"),
    );
    const entry = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "0.0.0-copy",
      bundleDirectory,
      nodePtyDirectory,
    });

    const launched = await launchTerminalWorker({
      paseoHome: home,
      paseoVersion: "0.0.0-copy",
      entry,
    });
    expect(launched.record.runtime).toBe(entry.runtime);
    const manager = createWorkerTerminalManager({
      worker: await connectTerminalWorker({
        socketPath: launched.record.socketPath,
        secret: launched.record.secret,
      }),
      closeTerminals: async () => {
        await reapTerminalWorkers({ paseoHome: home });
      },
    });
    try {
      const session = await manager.createTerminal({
        workspaceId: "ws-copy",
        cwd: home,
        command: process.execPath,
        args: ["-e", "console.log('COPY-' + 'OK'); setInterval(() => {}, 1000);"],
      });
      await waitFor(
        async () =>
          (await manager.captureTerminal(session.id, { stripAnsi: true })).lines
            .join("\n")
            .includes("COPY-OK"),
        "the terminal in the copied worker never printed its marker",
        30_000,
      );
    } finally {
      await manager.closeTerminals();
    }
    await waitForProcessExit(
      { kind: "terminal-worker", record: launched.record },
      { timeoutMs: 5_000 },
    );
    expect(existsSync(path.dirname(entry.scriptPath))).toBe(false);
  });
});
