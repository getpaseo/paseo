import { readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { currentBootId, getStampedProcessState, type PidLockInfo } from "./pid-lock.js";
import { writePrivateFileAtomic } from "./private-files.js";

// COMPAT(legacySupervisorOwnerEndpoint): added in v0.22.0, remove after 2027-06-15.
// An in-place upgrade keeps a supervisor up to v0.21.6 running while it respawns the new worker.
// That supervisor drops `ownerEndpoint` from the worker's paseo:ready message, so paseo.pid names
// only the TCP listener, which no longer accepts local credentials. The supervised worker also
// publishes its owner endpoint in this private file. Readers use it only when paseo.pid has a
// listener but no owner endpoint, and only while the publishing worker of that supervisor runs.

const RECORD_FILE_NAME = "worker-owner-endpoint.json";

interface WorkerOwnerEndpointRecord {
  pid: number;
  supervisorPid: number;
  serverId: string;
  ownerEndpoint: string;
  startedAt: string;
  bootId?: string;
}

function recordPath(paseoHome: string): string {
  return path.join(paseoHome, RECORD_FILE_NAME);
}

function parseRecord(raw: unknown): WorkerOwnerEndpointRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.pid !== "number" || typeof record.supervisorPid !== "number") return null;
  if (typeof record.serverId !== "string" || typeof record.ownerEndpoint !== "string") return null;
  if (typeof record.startedAt !== "string") return null;
  if (record.bootId !== undefined && typeof record.bootId !== "string") return null;
  return {
    pid: record.pid,
    supervisorPid: record.supervisorPid,
    serverId: record.serverId,
    ownerEndpoint: record.ownerEndpoint,
    startedAt: record.startedAt,
    ...(record.bootId !== undefined ? { bootId: record.bootId } : {}),
  };
}

async function readRecord(paseoHome: string): Promise<WorkerOwnerEndpointRecord | null> {
  let content: string;
  try {
    content = await readFile(recordPath(paseoHome), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    return parseRecord(JSON.parse(content));
  } catch {
    return null;
  }
}

/**
 * Publishes this supervised worker's owner endpoint and returns the call that withdraws it.
 * Withdrawing leaves a record published by a later worker in place.
 */
export async function publishWorkerOwnerEndpoint(
  paseoHome: string,
  input: { ownerEndpoint: string; serverId: string; supervisorPid: number },
): Promise<() => Promise<void>> {
  const bootId = currentBootId();
  const record: WorkerOwnerEndpointRecord = {
    pid: process.pid,
    supervisorPid: input.supervisorPid,
    serverId: input.serverId,
    ownerEndpoint: input.ownerEndpoint,
    startedAt: new Date().toISOString(),
    ...(bootId ? { bootId } : {}),
  };
  await writePrivateFileAtomic(recordPath(paseoHome), JSON.stringify(record));
  return async () => {
    const current = await readRecord(paseoHome);
    if (current?.pid !== record.pid || current.startedAt !== record.startedAt) return;
    await unlink(recordPath(paseoHome)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  };
}

/**
 * Completes a running supervisor's lock with the owner endpoint its worker published when the
 * supervisor itself did not publish one.
 */
export async function withWorkerOwnerEndpoint(
  paseoHome: string,
  lock: PidLockInfo,
): Promise<PidLockInfo> {
  if (lock.ownerEndpoint || !lock.listen || !lock.serverId) return lock;
  const record = await readRecord(paseoHome);
  if (
    !record ||
    record.supervisorPid !== lock.pid ||
    record.serverId !== lock.serverId ||
    getStampedProcessState(record) === "absent"
  ) {
    return lock;
  }
  return { ...lock, ownerEndpoint: record.ownerEndpoint };
}
