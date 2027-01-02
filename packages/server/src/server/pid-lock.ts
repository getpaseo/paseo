import { readFileSync } from "node:fs";
import { open, readFile, stat, unlink, utimes } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { ensurePrivateDirectory } from "./private-files.js";
import { join } from "node:path";
import { uptime } from "node:os";
import { getHostName } from "./host-name.js";

export interface PidLockInfo {
  pid: number;
  startedAt: string;
  hostname: string;
  uid: number;
  listen: string | null;
  ownerEndpoint?: string;
  serverId?: string | null;
  desktopManaged?: boolean;
  heartbeat?: true;
  bootId?: string;
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isOptionalNullableString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === "string";
}

function parseOptionalPidLockFields(
  record: Record<string, unknown>,
): Pick<
  PidLockInfo,
  "ownerEndpoint" | "serverId" | "desktopManaged" | "heartbeat" | "bootId"
> | null {
  if (!isOptionalNullableString(record.serverId)) return null;
  if (record.desktopManaged !== undefined && typeof record.desktopManaged !== "boolean") {
    return null;
  }
  if (record.heartbeat !== undefined && record.heartbeat !== true) return null;
  if (!isOptionalString(record.ownerEndpoint)) return null;
  if (!isOptionalString(record.bootId)) return null;

  return {
    ...(record.serverId !== undefined ? { serverId: record.serverId } : {}),
    ...(record.desktopManaged !== undefined ? { desktopManaged: record.desktopManaged } : {}),
    ...(record.heartbeat !== undefined ? { heartbeat: record.heartbeat } : {}),
    ...(record.ownerEndpoint ? { ownerEndpoint: record.ownerEndpoint } : {}),
    ...(record.bootId !== undefined ? { bootId: record.bootId } : {}),
  };
}

function parsePidLockInfo(raw: unknown): PidLockInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid <= 0) {
    return null;
  }
  if (typeof record.startedAt !== "string" || typeof record.hostname !== "string") return null;
  if (typeof record.uid !== "number" || !Number.isFinite(record.uid)) return null;
  if (record.listen !== null && typeof record.listen !== "string") return null;

  const optional = parseOptionalPidLockFields(record);
  if (!optional) return null;

  return {
    pid: record.pid,
    startedAt: record.startedAt,
    hostname: record.hostname,
    uid: record.uid,
    listen: record.listen,
    ...optional,
  };
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

// The field is assigned explicitly rather than declared as a constructor parameter property:
// the terminal worker loads this module under --experimental-strip-types, which cannot emit
// the assignment a parameter property implies.
export class PidLockError extends Error {
  readonly existingLock?: PidLockInfo;

  constructor(message: string, existingLock?: PidLockInfo) {
    super(message);
    this.name = "PidLockError";
    this.existingLock = existingLock;
  }
}

const PID_LOCK_HEARTBEAT_INTERVAL_MS = 30_000;
const PID_LOCK_READ_RETRY_ATTEMPTS = 10;
const PID_LOCK_READ_RETRY_DELAY_MS = 50;

function isPidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrnoException(error) && error.code === "EPERM";
  }
}

// `uptime()` reports whole seconds on some platforms, so the derived boot instant carries
// about a second of error. This covers that resolution and nothing more: every extra second
// is a window in which a lock written just before a reboot still reads as current.
const BOOT_INSTANT_TOLERANCE_MS = 5_000;

function precedesThisBoot(startedAt: string): boolean {
  const stamped = Date.parse(startedAt);
  if (Number.isNaN(stamped)) return false;
  return stamped < Date.now() - uptime() * 1000 - BOOT_INSTANT_TOLERANCE_MS;
}

let cachedBootId: string | null | undefined;

// Linux names each boot. The wall-clock boot instant is not enough there: a VM paused while
// its host sleeps keeps its uptime, so after it resumes the instant lands after locks its
// running supervisor wrote.
export function currentBootId(): string | null {
  if (cachedBootId === undefined) {
    try {
      cachedBootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf-8").trim() || null;
    } catch {
      cachedBootId = null;
    }
  }
  return cachedBootId;
}

/**
 * Whether a record stamped with `startedAt` (and, on Linux, `bootId`) was written during the
 * current boot. Daemon locks and terminal worker records share this rule. Throws when the system
 * hides its boot time: this gates cleanup that kills processes, so the answer is never guessed.
 */
export function writtenDuringThisBoot(stamp: {
  startedAt: string;
  bootId?: string | null;
}): boolean {
  const thisBoot = currentBootId();
  if (stamp.bootId && thisBoot) return stamp.bootId === thisBoot;
  return !precedesThisBoot(stamp.startedAt);
}

/**
 * Which boot a record was written during. "unknown" where the system hides its boot time from this
 * process: Codex's macOS sandbox refuses it, and `uptime()` then throws.
 */
function bootOf(stamp: {
  startedAt: string;
  bootId?: string | null;
}): "current" | "earlier" | "unknown" {
  try {
    return writtenDuringThisBoot(stamp) ? "current" : "earlier";
  } catch (error) {
    if ((error as { info?: { code?: string } } | null)?.info?.code === "EPERM") return "unknown";
    throw error;
  }
}

export type StampedProcessState = "running" | "unverified" | "absent";

/**
 * Ownership state of a PID lock.
 *
 * A PID alone does not identify the supervisor: the operating system hands the number to
 * something else once the supervisor is gone, and a reboot reassigns it freely. A process
 * cannot predate the boot it runs under, so a lock written during another boot is absent
 * however alive its PID looks.
 */
export function getPidLockOwnerState(lock: PidLockInfo): StampedProcessState {
  return getStampedProcessState(lock);
}

/**
 * Whether the process that stamped a record with its PID is still running.
 *
 * - `"running"`: written during the current boot and the PID is alive.
 * - `"unverified"`: the PID is alive, but the system hides its boot time so ownership cannot be
 *   confirmed against a reboot. Safe for discovery or refusing to overwrite a lock, never for
 *   signaling or adopting it.
 * - `"absent"`: written during an earlier boot or the PID is gone.
 */
export function getStampedProcessState(stamp: {
  pid: number;
  startedAt: string;
  bootId?: string | null;
}): StampedProcessState {
  const boot = bootOf(stamp);
  if (boot === "earlier") return "absent";
  if (!isPidRunning(stamp.pid)) return "absent";
  return boot === "current" ? "running" : "unverified";
}

function getPidFilePath(paseoHome: string): string {
  return join(paseoHome, "paseo.pid");
}

async function touchPidLockFile(pidPath: string): Promise<void> {
  const now = new Date();
  await utimes(pidPath, now, now);
}

async function readPidLock(pidPath: string): Promise<PidLockInfo | null> {
  let lastError: unknown;
  let empty = false;
  for (let attempt = 0; attempt < PID_LOCK_READ_RETRY_ATTEMPTS; attempt++) {
    try {
      const content = await readFile(pidPath, "utf-8");
      empty = content === "";
      if (!empty) {
        const lock = parsePidLockInfo(JSON.parse(content));
        if (lock) return lock;
        lastError = new Error("Invalid lock shape");
      }
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") return null;
      empty = false;
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, PID_LOCK_READ_RETRY_DELAY_MS));
  }
  // A supervisor writes its lock right after creating the file, so a file still empty
  // after the retries was abandoned in between and names no owner.
  if (empty) return null;
  throw Object.assign(
    new PidLockError(`Cannot read daemon state at ${pidPath}: ${String(lastError)}`),
    { code: "DAEMON_STATE_READ_FAILED" },
  );
}

function resolveOwnerPid(ownerPid?: number): number {
  if (typeof ownerPid === "number" && Number.isInteger(ownerPid) && ownerPid > 0) {
    return ownerPid;
  }
  return process.pid;
}

interface AcquirePidLockOptions {
  ownerPid?: number;
}

export function isSamePidLock(left: PidLockInfo, right: PidLockInfo): boolean {
  return left.pid === right.pid && left.startedAt === right.startedAt;
}

function createLockHeldError(lock: PidLockInfo): PidLockError {
  return new PidLockError(
    `Another Paseo daemon is already running (PID ${lock.pid}, started ${lock.startedAt})`,
    lock,
  );
}

async function clearExistingPidLock(
  pidPath: string,
  existingLock: PidLockInfo,
  lockOwnerPid: number,
): Promise<"already_owned" | "cleared"> {
  const ownerState = getPidLockOwnerState(existingLock);
  // An older lock can name this PID by coincidence. Only a confirmed current-boot owner can be
  // adopted; an unverified live PID must neither be adopted nor evicted.
  if (existingLock.pid === lockOwnerPid && ownerState === "running") {
    await touchPidLockFile(pidPath);
    return "already_owned";
  }

  if (ownerState !== "absent") {
    if (existingLock.pid === lockOwnerPid) {
      throw new PidLockError(
        `Cannot confirm that PID ${existingLock.pid} still owns the daemon lock: the system boot time is hidden from this process.`,
        existingLock,
      );
    }
    throw createLockHeldError(existingLock);
  }
  const confirmedLock = await readPidLock(pidPath);
  if (
    !confirmedLock ||
    !isSamePidLock(existingLock, confirmedLock) ||
    getPidLockOwnerState(confirmedLock) !== "absent"
  ) {
    throw new PidLockError("PID lock changed while checking whether it was abandoned");
  }

  await unlink(pidPath).catch(() => {});
  return "cleared";
}

async function removeEmptyPidLock(pidPath: string): Promise<void> {
  try {
    if ((await stat(pidPath)).size === 0) await unlink(pidPath);
  } catch (error) {
    if (!isErrnoException(error) || error.code !== "ENOENT") throw error;
  }
}

async function writeNewPidLock(pidPath: string, lockInfo: PidLockInfo): Promise<void> {
  let fd;
  try {
    fd = await open(pidPath, "wx");
    await fd.write(JSON.stringify(lockInfo));
  } catch (error) {
    if (!isErrnoException(error) || error.code !== "EEXIST") {
      throw error;
    }

    const raceLock = await readPidLock(pidPath);
    if (raceLock) {
      throw new PidLockError(
        `Another Paseo daemon is already running (PID ${raceLock.pid})`,
        raceLock,
      );
    }
    throw new PidLockError("Failed to acquire PID lock due to race condition");
  } finally {
    await fd?.close();
  }
}

export async function acquirePidLock(
  paseoHome: string,
  listen: string | null,
  options?: AcquirePidLockOptions,
): Promise<void> {
  const pidPath = getPidFilePath(paseoHome);

  ensurePrivateDirectory(paseoHome);

  // Try to read existing lock
  const existingLock = await readPidLock(pidPath);

  // Check if existing lock is stale
  const lockOwnerPid = resolveOwnerPid(options?.ownerPid);
  if (existingLock) {
    const result = await clearExistingPidLock(pidPath, existingLock, lockOwnerPid);
    if (result === "already_owned") {
      return;
    }
  } else {
    await removeEmptyPidLock(pidPath);
  }

  // Create new lock with exclusive flag
  const bootId = currentBootId();
  const lockInfo: PidLockInfo = {
    pid: lockOwnerPid,
    startedAt: new Date().toISOString(),
    hostname: getHostName(),
    uid: process.getuid?.() ?? 0,
    listen,
    heartbeat: true,
    ...(bootId ? { bootId } : {}),
    ...(process.env.PASEO_DESKTOP_MANAGED === "1" ? { desktopManaged: true } : {}),
  };

  await writeNewPidLock(pidPath, lockInfo);
}

export async function refreshPidLock(
  paseoHome: string,
  options?: { ownerPid?: number },
): Promise<void> {
  const pidPath = getPidFilePath(paseoHome);
  const lockOwnerPid = resolveOwnerPid(options?.ownerPid);
  let fd;
  try {
    fd = await open(pidPath, "r+");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      throw new PidLockError("Cannot refresh PID lock: lock file is missing");
    }
    throw error;
  }

  try {
    const lock = await readPidLockFromHandleWithRetry(fd);
    if (!lock) {
      throw new PidLockError("Cannot refresh PID lock: invalid lock file");
    }
    if (lock.pid !== lockOwnerPid) {
      throw new PidLockError(`Cannot refresh PID lock owned by PID ${lock.pid}`, lock);
    }
    const now = new Date();
    await fd.utimes(now, now);
  } finally {
    await fd.close();
  }
}

async function readPidLockFromHandle(fd: FileHandle): Promise<PidLockInfo | null> {
  try {
    const { size } = await fd.stat();
    if (size === 0) {
      return null;
    }
    const content = Buffer.alloc(size);
    const { bytesRead } = await fd.read(content, 0, size, 0);
    return parsePidLockInfo(JSON.parse(content.subarray(0, bytesRead).toString("utf-8")));
  } catch {
    return null;
  }
}

async function readPidLockFromHandleWithRetry(fd: FileHandle): Promise<PidLockInfo | null> {
  for (let attempt = 0; attempt < PID_LOCK_READ_RETRY_ATTEMPTS; attempt += 1) {
    const lock = await readPidLockFromHandle(fd);
    if (lock) {
      return lock;
    }
    if (attempt < PID_LOCK_READ_RETRY_ATTEMPTS - 1) {
      await new Promise((resolve) => setTimeout(resolve, PID_LOCK_READ_RETRY_DELAY_MS));
    }
  }
  return null;
}

export function startPidLockHeartbeat(
  paseoHome: string,
  options?: {
    ownerPid?: number;
    intervalMs?: number;
    onError?: (error: unknown) => void;
  },
): () => void {
  const intervalMs = options?.intervalMs ?? PID_LOCK_HEARTBEAT_INTERVAL_MS;
  let refreshing = false;

  const timer = setInterval(() => {
    if (refreshing) {
      return;
    }
    refreshing = true;
    refreshPidLock(paseoHome, { ownerPid: options?.ownerPid })
      .catch((error) => {
        if (options?.onError) {
          options.onError(error);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`PID lock heartbeat failed: ${message}\n`);
      })
      .finally(() => {
        refreshing = false;
      });
  }, intervalMs);
  timer.unref();

  return () => clearInterval(timer);
}

export async function updatePidLock(
  paseoHome: string,
  patch:
    | { listen: string; serverId: string; ownerEndpoint?: string }
    | { listen: null; serverId: null; ownerEndpoint?: undefined },
  options?: { ownerPid?: number },
): Promise<void> {
  const pidPath = getPidFilePath(paseoHome);
  const lockOwnerPid = resolveOwnerPid(options?.ownerPid);
  const fd = await open(pidPath, "r+");
  try {
    const existingLock = await readPidLockFromHandleWithRetry(fd);
    if (!existingLock) {
      throw new PidLockError("Cannot update PID lock: invalid lock file");
    }
    if (existingLock.pid !== lockOwnerPid) {
      throw new PidLockError(
        `Cannot update PID lock owned by PID ${existingLock.pid}`,
        existingLock,
      );
    }

    const { ownerEndpoint: _previousOwnerEndpoint, ...baseLock } = existingLock;
    const updatedLock: PidLockInfo = {
      ...baseLock,
      listen: patch.listen,
      serverId: patch.serverId,
      ...(patch.listen && patch.ownerEndpoint ? { ownerEndpoint: patch.ownerEndpoint } : {}),
    };
    await fd.truncate(0);
    await fd.writeFile(JSON.stringify(updatedLock));
  } finally {
    await fd.close();
  }
}

export async function releasePidLock(
  paseoHome: string,
  options?: { ownerPid?: number; startedAt?: string },
): Promise<void> {
  const pidPath = getPidFilePath(paseoHome);
  const lockOwnerPid = resolveOwnerPid(options?.ownerPid);
  try {
    // Only remove if it's our lock
    const content = await readFile(pidPath, "utf-8");
    const lock = parsePidLockInfo(JSON.parse(content));
    if (
      lock?.pid === lockOwnerPid &&
      (options?.startedAt === undefined || lock.startedAt === options.startedAt)
    ) {
      await unlink(pidPath);
    }
  } catch {
    // Ignore errors - lock may already be gone
  }
}

export async function getPidLockInfo(paseoHome: string): Promise<PidLockInfo | null> {
  const pidPath = getPidFilePath(paseoHome);
  return readPidLock(pidPath);
}

export async function isLocked(
  paseoHome: string,
): Promise<{ locked: boolean; info?: PidLockInfo }> {
  const info = await getPidLockInfo(paseoHome);
  if (!info) {
    return { locked: false };
  }
  if (getPidLockOwnerState(info) === "absent") {
    return { locked: false, info };
  }
  return { locked: true, info };
}
