import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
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

/** Default local daemon listen address when config.json omits `daemon.listen`. */
export const DEFAULT_DAEMON_LISTEN = "127.0.0.1:6767";

/** Editors such as Windows Notepad save UTF-8 with a byte order mark, which JSON.parse rejects. */
export function parseConfigText(raw: string): unknown {
  return JSON.parse(raw.replace(/^\uFEFF/, ""));
}

function getConfigPath(home: string): string {
  return path.join(home, "config.json");
}

async function readExistingConfigText(home: string): Promise<{
  configPath: string;
  rawText: string;
} | null> {
  const configPath = getConfigPath(home);
  try {
    return { configPath, rawText: await readFile(configPath, "utf8") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export async function readDaemonConfiguredListen(home: string): Promise<string> {
  const existing = await readExistingConfigText(home);
  if (!existing) {
    return DEFAULT_DAEMON_LISTEN;
  }
  const { parsePersistedConfigFile } = await import("./persisted-config.js");
  const config = parsePersistedConfigFile(existing.configPath, existing.rawText);
  const listen = config.daemon?.listen;
  return listen !== undefined ? getMainListenAddress(listen) : DEFAULT_DAEMON_LISTEN;
}

export async function daemonLogPath(home: string): Promise<string> {
  try {
    const existing = await readExistingConfigText(home);
    if (existing) {
      const { parsePersistedConfigFile } = await import("./persisted-config.js");
      const config = parsePersistedConfigFile(existing.configPath, existing.rawText);
      const configured = config.log?.file?.path;
      if (typeof configured === "string" && configured.length > 0) {
        return path.resolve(home, configured);
      }
    }
  } catch {
    // Missing, unreadable, or invalid config falls back to the default daemon log path.
  }
  return path.join(home, "daemon.log");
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
