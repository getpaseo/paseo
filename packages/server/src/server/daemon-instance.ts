import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
  getPidLockInfo,
  getPidLockOwnerState,
  isSamePidLock,
  releasePidLock,
  type PidLockInfo,
} from "./pid-lock.js";
import {
  createDaemonNotReadyError,
  DaemonInstanceError,
  daemonLogPath,
  readDaemonInstance,
} from "./daemon-files.js";
import { daemonLaunchEnvironment } from "./config-environment.js";
import { ensurePrivateDirectory } from "./private-files.js";
import { withWorkerOwnerEndpoint } from "./worker-owner-endpoint.js";

// How often startDaemonInstance rereads paseo.pid while a daemon boots. The launch waits half of
// this on average after the daemon is ready, and a read costs far less. Polling behaves the same
// on macOS, Linux, and Windows, unlike file watching.
const START_POLL_INTERVAL_MS = 10;

async function killTree(pid: number, signal: string): Promise<void> {
  const { default: treeKill } = await import("tree-kill");
  await new Promise<void>((resolve, reject) =>
    treeKill(pid, signal, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    }),
  );
}

// Process ownership only: desktop and CLI load this entry in their own processes.
// Keep daemon bootstrap, persisted-config schemas, and terminal reaping out of its startup tree.
export {
  DaemonInstanceError,
  daemonLogPath,
  ensurePrivateDirectory,
  isSameDaemonInstance,
  readDaemonConfigSummary,
  readDaemonInstance,
  resolvePaseoHome,
  waitForDaemonReady,
  type DaemonConfigSummary,
  type DaemonInstance,
} from "./daemon-files.js";
export { daemonLaunchEnvironment } from "./config-environment.js";
export { TerminalCleanupNotConfirmedError } from "../terminal/terminal-cleanup-error.js";

export async function retryUnconfirmedTerminalCleanup(paseoHome: string): Promise<void> {
  const { retryUnconfirmedTerminalCleanup: retry } =
    await import("../terminal/terminal-worker-reaper.js");
  await retry(paseoHome);
}

function notReady(home: string, instance: PidLockInfo): Promise<DaemonInstanceError> {
  return createDaemonNotReadyError(home, instance);
}

async function requestInstanceStop(
  home: string,
  instance: PidLockInfo,
  ownerState: "running" | "unverified",
  options: {
    force?: boolean;
    keepTerminals?: boolean;
    requestShutdown?: (instance: PidLockInfo & { listen: string }) => Promise<void>;
  },
) {
  let forced = false;
  let usedLifecycleRpc = false;
  const requestShutdown = async (
    shutdown: (ready: PidLockInfo & { listen: string }) => Promise<void>,
    listen: string,
  ) => {
    // COMPAT(legacySupervisorOwnerEndpoint): added in v0.22.0, remove after 2027-06-15.
    // Resolved only for the RPC, so an unreadable worker record cannot block a signal stop.
    const ready = await withWorkerOwnerEndpoint(home, instance);
    await shutdown({ ...ready, listen });
  };
  if (options.keepTerminals) {
    // SIGTERM means "stop and close terminals"; keeping them always goes over the RPC.
    if (!instance.listen || !options.requestShutdown) {
      throw new DaemonInstanceError(
        "STOP_NO_GRACEFUL_CHANNEL",
        `PID ${instance.pid} for ${home} has no listen address, so it cannot be asked to keep its terminals.`,
      );
    }
    await requestShutdown(options.requestShutdown, instance.listen);
    return { forced, usedLifecycleRpc: true };
  }
  // From here on the PID itself may be signaled, and a reboot hidden from this process may have
  // handed it to an unrelated one.
  if (ownerState !== "running") {
    throw new DaemonInstanceError(
      "STOP_OWNER_UNVERIFIED",
      `Cannot confirm that PID ${instance.pid} still belongs to the daemon for ${home}: the system boot time is hidden from this process. Run the command outside the sandbox.`,
    );
  }
  if (process.platform === "win32") {
    if (instance.listen && options.requestShutdown) {
      try {
        await requestShutdown(options.requestShutdown, instance.listen);
        usedLifecycleRpc = true;
      } catch (error) {
        if (!options.force) throw error;
        const current = await getPidLockInfo(home);
        if (current && !isSamePidLock(instance, current))
          throw new DaemonInstanceError(
            "DAEMON_REPLACED",
            `Supervisor changed for ${home}; refusing forced cleanup.`,
          );
        await killTree(instance.pid, "SIGKILL");
        forced = true;
      }
    } else if (!options.force) {
      throw new DaemonInstanceError(
        "STOP_NO_GRACEFUL_CHANNEL",
        `PID ${instance.pid} for ${home} has no graceful shutdown channel. Use --force explicitly to terminate it.`,
      );
    } else {
      await killTree(instance.pid, "SIGKILL");
      forced = true;
    }
  } else {
    try {
      process.kill(instance.pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  return { forced, usedLifecycleRpc };
}

async function waitForInstanceExit(
  home: string,
  instance: PidLockInfo,
  waitMs: number,
): Promise<boolean> {
  const exitDeadline = Date.now() + waitMs;
  while (getPidLockOwnerState(instance) !== "absent") {
    const current = await getPidLockInfo(home);
    if (current && !isSamePidLock(instance, current))
      throw new DaemonInstanceError(
        "DAEMON_REPLACED",
        `Supervisor changed for ${home}; stop of PID ${instance.pid} was not confirmed.`,
      );
    if (Date.now() >= exitDeadline) return false;
    await delay(100);
  }
  return true;
}

async function resolveStopTarget(
  home: string,
  expectedInstance?: PidLockInfo,
): Promise<
  | { status: "live"; instance: PidLockInfo; ownerState: "running" | "unverified" }
  | { status: "absent"; instance: PidLockInfo | null }
> {
  const instance = await getPidLockInfo(home);
  if (expectedInstance && instance && !isSamePidLock(instance, expectedInstance)) {
    throw new DaemonInstanceError(
      "DAEMON_REPLACED",
      `Supervisor changed for ${home}; refusing to stop PID ${instance.pid}.`,
    );
  }
  const ownerState = instance ? getPidLockOwnerState(instance) : "absent";
  if (!instance || ownerState === "absent") {
    return { status: "absent", instance };
  }
  return { status: "live", instance, ownerState };
}

export async function stopDaemonInstance(
  home: string,
  options: {
    instance?: PidLockInfo;
    force?: boolean;
    // Leave the terminal worker running so the next daemon adopts it. Not valid with force.
    keepTerminals?: boolean;
    timeoutMs?: number;
    killTimeoutMs?: number;
    requestShutdown?: (instance: PidLockInfo & { listen: string }) => Promise<void>;
  } = {},
): Promise<{
  action: "stopped" | "not_running";
  pid: number | null;
  forced: boolean;
  usedLifecycleRpc: boolean;
}> {
  // The supervisor can spend 10s stopping the daemon worker before it starts terminal
  // cleanup. A stalled terminal worker can then take 5s to answer, 5s to exit and 3s
  // to confirm termination. Leave room for process checks and the final lock release.
  const { timeoutMs = options.keepTerminals ? 15_000 : 30_000, killTimeoutMs = 3_000 } = options;
  assertStopOptions(options);
  const deadline = Date.now() + timeoutMs;
  const target = await resolveStopTarget(home, options.instance);
  if (target.status === "absent") {
    if (target.instance) {
      await releasePidLock(home, {
        ownerPid: target.instance.pid,
        startedAt: target.instance.startedAt,
      });
    }
    // Terminals a `stop --keep-terminals` left behind belong to no daemon now; a plain stop
    // closes them.
    await closeLeftoverTerminals(home, { keepTerminals: options.keepTerminals, forced: false });
    return {
      action: "not_running",
      pid: target.instance?.pid ?? null,
      forced: false,
      usedLifecycleRpc: false,
    };
  }
  const { instance, ownerState } = target;
  if (instance.pid <= 1 || instance.pid === process.pid)
    throw new Error("Refusing to stop invalid supervisor PID");
  let { forced, usedLifecycleRpc } = await requestInstanceStop(home, instance, ownerState, options);
  let stopped = await waitForInstanceExit(
    home,
    instance,
    forced ? killTimeoutMs : Math.max(0, deadline - Date.now()),
  );
  if (!stopped && options.force && !forced) {
    await killTree(instance.pid, "SIGKILL");
    forced = true;
    stopped = await waitForInstanceExit(home, instance, killTimeoutMs);
  }
  if (!stopped)
    throw new DaemonInstanceError(
      "STOP_NOT_CONFIRMED",
      `Timed out waiting for supervisor PID ${instance.pid} in ${home} to exit${options.force ? "" : "; use --force to permit forced cleanup"}.`,
    );
  await releasePidLock(home, { ownerPid: instance.pid, startedAt: instance.startedAt });
  // The supervisor already closed the terminals unless it was killed; this confirms it, and
  // after --force (no graceful shutdown happened) does it at once.
  await closeLeftoverTerminals(home, { keepTerminals: options.keepTerminals, forced });
  return { action: "stopped", pid: instance.pid, forced, usedLifecycleRpc };
}

function assertStopOptions(options: { force?: boolean; keepTerminals?: boolean }): void {
  if (options.force && options.keepTerminals) {
    throw new DaemonInstanceError(
      "INVALID_STOP_OPTIONS",
      "--force kills terminals; it cannot be combined with --keep-terminals.",
    );
  }
}

async function closeLeftoverTerminals(
  home: string,
  options: { keepTerminals?: boolean; forced: boolean },
): Promise<void> {
  if (options.keepTerminals) return;
  const { reapTerminalWorkers } = await import("../terminal/terminal-worker-reaper.js");
  await reapTerminalWorkers({ paseoHome: home, gracefulMs: options.forced ? 0 : undefined });
}

export async function startDaemonInstance(input: {
  home: string;
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  mode: "managed" | "deployment";
  desktopManaged?: boolean;
  foreground?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  onAcquired?: (instance: PidLockInfo) => void;
  onReady?: (instance: PidLockInfo & { listen: string }) => void;
}): Promise<{ instance: PidLockInfo; spawned: boolean; exitCode?: number }> {
  input.signal?.throwIfAborted();
  const existing = await readDaemonInstance(input.home);
  if (existing) return { instance: existing, spawned: false };
  const {
    foreground = false,
    timeoutMs = 600_000,
    signal,
    onAcquired = () => {},
    onReady = () => {},
  } = input;
  // A background daemon outlives its caller. It starts in the Paseo home, a directory that
  // always exists, so deleting the caller's directory later cannot leave the daemon, its
  // supervisor, and every process they spawn holding a directory that no longer exists.
  if (!foreground) ensurePrivateDirectory(input.home);
  const child = spawn(input.command, input.args, {
    cwd: foreground ? undefined : input.home,
    env: daemonLaunchEnvironment(input),
    detached: !foreground,
    stdio: foreground ? "inherit" : "ignore",
    windowsHide: true,
  });
  let exit: { code: number; error?: Error } | undefined;
  const exited = new Promise<number>((resolve) => {
    child.once("error", (error) => {
      exit = { code: 1, error };
      resolve(1);
    });
    child.once("exit", (code) => {
      exit = { code: code ?? 1 };
      resolve(code ?? 1);
    });
  });
  let treeKilled: Promise<void> | undefined;
  const cancel = () => {
    if (!child.pid || exit) return;
    child.ref();
    if (process.platform !== "win32") {
      child.kill("SIGTERM");
      return;
    }
    // Windows has no SIGTERM: a kill ends the supervisor before it can stop its worker, and the
    // worker would keep the install folder locked. End both.
    treeKilled ??= killTree(child.pid, "SIGKILL").catch(() => {
      child.kill();
    });
  };
  signal?.addEventListener("abort", cancel, { once: true });
  if (!foreground) child.unref();
  const deadline = foreground ? Infinity : Date.now() + timeoutMs;
  let acquired: PidLockInfo | undefined;
  async function waitUntilReady() {
    while (true) {
      const instance = await readDaemonInstance(input.home);
      // After the read: it can still return a ready daemon that a cancel is already killing.
      signal?.throwIfAborted();
      if (instance && instance.pid !== child.pid) return { instance, spawned: false };
      if (instance && !acquired) {
        acquired = instance;
        onAcquired(instance);
      }
      if (exit) {
        const logPath = await daemonLogPath(input.home);
        const log = await readFile(logPath, "utf8").catch(() => "");
        throw new DaemonInstanceError(
          "DAEMON_START_FAILED",
          `Daemon failed to start (${exit.error?.message ?? `exit ${exit.code}`}). Logs: ${logPath}\n${log.split("\n").slice(-30).join("\n")}`,
        );
      }
      if (instance?.listen) {
        const ready = { ...instance, listen: instance.listen };
        onReady(ready);
        return {
          instance: ready,
          spawned: true,
          ...(foreground ? { exitCode: await exited } : {}),
        };
      }
      if (Date.now() >= deadline) {
        if (acquired) throw await notReady(input.home, acquired);
        throw new DaemonInstanceError(
          "DAEMON_NOT_READY",
          `Supervisor PID ${child.pid} remains running but has not published its lock for ${input.home}. Logs: ${await daemonLogPath(input.home)}. Check paseo daemon status --home ${JSON.stringify(input.home)}. Stop with paseo daemon stop --home ${JSON.stringify(input.home)} once its lock is published, or signal this PID.`,
        );
      }
      await delay(START_POLL_INTERVAL_MS, undefined, { signal });
    }
  }
  try {
    return await waitUntilReady();
  } catch (error) {
    if (!(error instanceof DaemonInstanceError && error.code === "DAEMON_NOT_READY")) {
      cancel();
      const stopped = await Promise.race([
        exited.then(() => true),
        delay(15_000, false, { ref: false }),
      ]);
      if (!stopped && child.pid) {
        await killTree(child.pid, "SIGKILL");
        await exited;
      }
      await treeKilled;
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}
