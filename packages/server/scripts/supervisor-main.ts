import type { ForkOptions, fork as nodeFork } from "node:child_process";
import { fileURLToPath } from "url";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
  acquirePidLock,
  PidLockError,
  releasePidLock,
  startPidLockHeartbeat,
  updatePidLock,
} from "../src/server/pid-lock.js";
import { resolvePaseoHome } from "../src/server/paseo-home.js";
import { flushCompileCacheAfterReady } from "../src/server/compile-cache.js";
import { daemonLogPath } from "../src/server/daemon-instance.js";
import { withDefaultThreadpoolSize } from "../src/server/daemon-threadpool.js";
import { spawnInternalIpcWorker } from "../src/server/internal-process/index.js";
import { PRIVATE_FILE_MODE } from "../src/server/private-files.js";
import { loadPersistedConfig } from "../src/server/persisted-config.js";
import { reapTerminalWorkers } from "../src/terminal/terminal-worker-reaper.js";
import { runSupervisor } from "./supervisor.js";
import { resolveSupervisorLogFile } from "./supervisor-log-config.js";

process.title = "Paseo Supervisor";

interface DaemonRunnerConfig {
  devMode: boolean;
  workerArgs: string[];
}

function parseConfig(argv: string[]): DaemonRunnerConfig {
  let devMode = false;
  const workerArgs: string[] = [];

  for (const arg of argv) {
    if (arg === "--dev") {
      devMode = true;
      continue;
    }
    if (arg === "--reclaim-stale-pid-lock") {
      throw new Error(
        "--reclaim-stale-pid-lock was removed: stop the existing supervisor before starting another.",
      );
    }
    workerArgs.push(arg);
  }

  return { devMode, workerArgs };
}

function resolveWorkerEntry(): string {
  const candidates = [
    fileURLToPath(new URL("../server/server/daemon-worker.js", import.meta.url)),
    fileURLToPath(new URL("../dist/server/server/daemon-worker.js", import.meta.url)),
    fileURLToPath(new URL("../src/server/daemon-worker.ts", import.meta.url)),
    fileURLToPath(new URL("../../src/server/daemon-worker.ts", import.meta.url)),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return candidates[0];
}

function resolveDevWorkerEntry(): string {
  const candidate = fileURLToPath(new URL("../src/server/daemon-worker.ts", import.meta.url));
  if (!existsSync(candidate)) {
    throw new Error(`Dev worker entry not found: ${candidate}`);
  }
  return candidate;
}

function resolveDevWorkerExecArgv(): string[] {
  const devArgs = [
    "--heapsnapshot-near-heap-limit=3",
    "--max-old-space-size=3072",
    "--report-on-fatalerror",
    "--report-directory=/tmp/paseo-reports",
  ];
  const inspectArg = process.env.PASEO_NODE_INSPECT ?? "--inspect";
  if (inspectArg !== "0" && inspectArg !== "false" && inspectArg !== "off") {
    devArgs.push(inspectArg);
  }
  return devArgs;
}

function resolveForkEntryPath(entry: Parameters<typeof nodeFork>[0]): string {
  if (typeof entry === "string") {
    return entry;
  }
  if (entry instanceof URL) {
    return fileURLToPath(entry);
  }
  return entry.toString();
}

function isStringArray(
  value: readonly string[] | ForkOptions | undefined,
): value is readonly string[] {
  return Array.isArray(value);
}

async function main(): Promise<void> {
  const config = parseConfig(process.argv.slice(2));
  const workerEntry = config.devMode ? resolveDevWorkerEntry() : resolveWorkerEntry();
  const devExecArgv = config.devMode ? resolveDevWorkerExecArgv() : [];
  const workerEnv = withDefaultThreadpoolSize({ env: process.env });

  const paseoHome = resolvePaseoHome(workerEnv);
  const persistedConfig = loadPersistedConfig(paseoHome);
  const supervisorLogFile = resolveSupervisorLogFile(paseoHome, persistedConfig, workerEnv);

  try {
    await acquirePidLock(paseoHome, null, {
      ownerPid: process.pid,
    });
  } catch (error) {
    if (error instanceof PidLockError) {
      return await failStartup(error.message, error.message);
    }
    throw error;
  }

  let lockReleased = false;
  let requestSupervisorShutdown: ((reason: string) => void) | null = null;
  const stopLockHeartbeat = startPidLockHeartbeat(paseoHome, {
    ownerPid: process.pid,
    onError: (error) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`PID lock heartbeat failed: ${message}\n`);
      if (error instanceof PidLockError) {
        requestSupervisorShutdown?.("pid_lock_ownership_lost");
      }
    },
  });
  const releaseLock = async (): Promise<void> => {
    if (lockReleased) {
      return;
    }
    lockReleased = true;
    stopLockHeartbeat();
    await releasePidLock(paseoHome, {
      ownerPid: process.pid,
    });
  };

  const forkDaemonWorker: typeof nodeFork = (
    entry,
    argsOrOptions?: readonly string[] | ForkOptions,
    maybeOptions?: ForkOptions,
  ) => {
    const args = isStringArray(argsOrOptions) ? argsOrOptions : [];
    const options = isStringArray(argsOrOptions) ? maybeOptions : argsOrOptions;
    return spawnInternalIpcWorker({
      role: "daemon-worker",
      scriptPath: resolveForkEntryPath(entry),
      args,
      extraExecArgv: devExecArgv,
      env: options?.env,
      stdio: options?.stdio ?? ["ignore", "pipe", "pipe", "ipc"],
      detached: options?.detached,
      windowsHide: options?.windowsHide,
    });
  };

  const supervisor = runSupervisor({
    name: "DaemonRunner",
    startupMessage: "Starting daemon worker (IPC restart and crash restart enabled)",
    resolveWorkerEntry: () => workerEntry,
    workerArgs: config.workerArgs,
    workerEnv,
    fork: forkDaemonWorker,
    restartOnCrash: true,
    logFile: supervisorLogFile,
    onWorkerReady: async ({ listen, serverId, ownerEndpoint }) => {
      await updatePidLock(
        paseoHome,
        { listen, serverId, ...(ownerEndpoint ? { ownerEndpoint } : {}) },
        { ownerPid: process.pid },
      );
      flushCompileCacheAfterReady();
    },
    onWorkerExit: () =>
      updatePidLock(
        paseoHome,
        { listen: null, serverId: null, ownerEndpoint: undefined },
        { ownerPid: process.pid },
      ),
    onSupervisorExit: releaseLock,
    cleanupTerminals: async (log) => {
      const result = await reapTerminalWorkers({ paseoHome, log });
      log("Terminal worker cleanup result", { ...result });
    },
  });
  requestSupervisorShutdown = supervisor.requestShutdown;
}

// The supervisor opens its log only after config and the PID lock succeed. A background
// launch discards stderr, so earlier failures also go to the log the launcher points at.
async function failStartup(detail: string, summary: string): Promise<never> {
  process.stderr.write(`${detail}\n`);
  try {
    const logPath = await daemonLogPath(resolvePaseoHome(process.env));
    mkdirSync(path.dirname(logPath), { recursive: true });
    appendFileSync(
      logPath,
      `${JSON.stringify({
        level: "fatal",
        time: new Date().toISOString(),
        pid: process.pid,
        name: "DaemonRunner",
        msg: summary,
      })}\n`,
      { mode: PRIVATE_FILE_MODE },
    );
  } catch {
    // stderr already carries the failure.
  }
  process.exit(1);
}

void main().catch(async (error) => {
  if (error instanceof Error) await failStartup(error.stack ?? error.message, error.message);
  await failStartup(String(error), String(error));
});
