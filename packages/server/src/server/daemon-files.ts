import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  DEFAULT_DAEMON_LISTEN,
  getDaemonConfigPath,
  getDefaultDaemonLogPath,
} from "./daemon-config-layout.js";
import { getMainListenAddress } from "./listeners.js";
import {
  getPidLockInfo,
  isPidLockOwnerRunning,
  isSamePidLock,
  type PidLockInfo,
} from "./pid-lock.js";

// Zero-Zod local daemon file helpers for thin CLI and desktop callers.
// Keep persisted-config schemas, daemon bootstrap, and terminal-worker reaping out of this graph.
export { resolvePaseoHome } from "./paseo-home.js";
export { ensurePrivateDirectory } from "./private-files.js";
export {
  isSamePidLock as isSameDaemonInstance,
  type PidLockInfo as DaemonInstance,
} from "./pid-lock.js";

export class DaemonInstanceError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function readDaemonInstance(home: string): Promise<PidLockInfo | null> {
  const lock = await getPidLockInfo(home);
  return lock && isPidLockOwnerRunning(lock) ? lock : null;
}

export interface DaemonConfigSummary {
  configuredListen: string;
  logPath: string;
}

/**
 * Validate config.json once and return both `configuredListen` and `logPath`,
 * keeping missing-config calls fast and zero-Zod.
 */
export async function readDaemonConfigSummary(home: string): Promise<DaemonConfigSummary> {
  const configPath = getDaemonConfigPath(home);
  let rawText: string;
  try {
    rawText = await readFile(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        configuredListen: DEFAULT_DAEMON_LISTEN,
        logPath: getDefaultDaemonLogPath(home),
      };
    }
    throw error;
  }

  const { parsePersistedConfigFile } = await import("./persisted-config.js");
  const config = parsePersistedConfigFile(configPath, rawText);
  const listen = config.daemon?.listen;
  const configuredLog = config.log?.file?.path;
  return {
    configuredListen: listen !== undefined ? getMainListenAddress(listen) : DEFAULT_DAEMON_LISTEN,
    logPath:
      typeof configuredLog === "string" && configuredLog.length > 0
        ? path.resolve(home, configuredLog)
        : getDefaultDaemonLogPath(home),
  };
}

export async function readDaemonConfiguredListen(home: string): Promise<string> {
  return (await readDaemonConfigSummary(home)).configuredListen;
}

export async function daemonLogPath(home: string): Promise<string> {
  try {
    return (await readDaemonConfigSummary(home)).logPath;
  } catch {
    // Missing, unreadable, or invalid config falls back to the default daemon log path.
  }
  return getDefaultDaemonLogPath(home);
}

// Keep legacy export name available on @getpaseo/server/daemon-files.
export { daemonLogPath as readDaemonLogPath };

export async function createDaemonNotReadyError(
  home: string,
  instance: PidLockInfo,
): Promise<DaemonInstanceError> {
  const logPath = await daemonLogPath(home);
  return new DaemonInstanceError(
    "DAEMON_NOT_READY",
    `Daemon PID ${instance.pid} remains running but is not ready for ${home}.\nLogs: ${logPath}\nStatus: paseo daemon status --home ${JSON.stringify(home)}\nStop: paseo daemon stop --home ${JSON.stringify(home)}`,
  );
}

export async function waitForDaemonReady(
  home: string,
  options: {
    timeoutMs?: number;
    instance?: PidLockInfo;
    signal?: AbortSignal;
  } = {},
): Promise<PidLockInfo & { listen: string }> {
  const deadline = Date.now() + (options.timeoutMs ?? 600_000);
  while (true) {
    options.signal?.throwIfAborted();
    const instance = await readDaemonInstance(home);
    if (!instance)
      throw new DaemonInstanceError(
        "DAEMON_NOT_RUNNING",
        `Daemon is not running for ${home}. Start with: paseo daemon start --home ${JSON.stringify(home)}`,
      );
    if (options.instance && !isSamePidLock(instance, options.instance)) {
      throw new DaemonInstanceError(
        "DAEMON_REPLACED",
        `Supervisor changed for ${home}; refusing to follow PID ${instance.pid}.`,
      );
    }
    if (instance.listen) return { ...instance, listen: instance.listen };
    if (Date.now() >= deadline) throw await createDaemonNotReadyError(home, instance);
    await delay(100, undefined, { signal: options.signal });
  }
}
