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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveLogPathFromConfigText(home: string, text: string): string {
  const raw = parseConfigText(text);
  if (!isRecord(raw) || (raw.version !== undefined && raw.version !== 1)) {
    return path.join(home, "daemon.log");
  }
  const log = isRecord(raw.log) ? raw.log : undefined;
  const file = log && isRecord(log.file) ? log.file : undefined;
  const configured = file?.path;
  if (typeof configured === "string" && configured.length > 0) {
    return path.resolve(home, configured);
  }
  return path.join(home, "daemon.log");
}

export async function readDaemonConfiguredListen(home: string): Promise<string> {
  const configPath = path.join(home, "config.json");
  let rawText: string;
  try {
    rawText = await readFile(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return DEFAULT_DAEMON_LISTEN;
    }
    throw error;
  }

  let raw: unknown;
  try {
    raw = parseConfigText(rawText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`[Config] Invalid JSON in ${configPath}: ${message}`, { cause: error });
  }

  if (!isRecord(raw) || (raw.version !== undefined && raw.version !== 1)) {
    throw new Error(`[Config] Invalid config in ${configPath}: expected a v1 config object`);
  }
  if (raw.daemon !== undefined && !isRecord(raw.daemon)) {
    throw new Error(`[Config] Invalid config in ${configPath}: daemon must be an object`);
  }
  const listen = isRecord(raw.daemon) ? raw.daemon.listen : undefined;
  if (listen !== undefined && typeof listen !== "string") {
    throw new Error(`[Config] Invalid config in ${configPath}: daemon.listen must be a string`);
  }
  return typeof listen === "string" ? getMainListenAddress(listen) : DEFAULT_DAEMON_LISTEN;
}

export async function readDaemonLogPath(home: string): Promise<string> {
  try {
    return resolveLogPathFromConfigText(
      home,
      await readFile(path.join(home, "config.json"), "utf8"),
    );
  } catch {
    // Missing or unreadable config falls back to the default daemon log path.
  }
  return path.join(home, "daemon.log");
}

export async function createDaemonNotReadyError(
  home: string,
  instance: PidLockInfo,
): Promise<DaemonInstanceError> {
  const logPath = await readDaemonLogPath(home);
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
