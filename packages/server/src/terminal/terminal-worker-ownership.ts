import type {
  ManagedProcessInspection,
  ManagedProcessTable,
} from "../server/managed-processes/managed-processes.js";
import {
  connectTerminalWorker,
  probeTerminalWorkerSocket,
  type TerminalWorkerSocketProbe,
} from "./terminal-worker-client.js";
import { TERMINAL_WORKER_MARKER_ARG, type TerminalWorkerRecord } from "./terminal-worker-record.js";

// Who a pid named in a terminal worker record belongs to, before anything signals it.
//
// This is deliberately not `processIdentityMatches` from managed-processes.ts: that matcher
// falls back to command text when a birth time is missing, and requires the original argv when
// it is present. A terminal program is often a shell that ran `exec`, which keeps its pid and
// birth time but changes its command line; and a reused pid can run the same command line.
// Here birth time alone identifies a terminal program, and nothing without one is ever owned.

export type ProcessOwnership =
  | { status: "gone" }
  | { status: "unrelated"; reason: string }
  | { status: "owned" }
  | { status: "unknown"; reason: string };

/**
 * Ownership of a terminal worker record's pid:
 * - `owned`: live worker whose socket is accepting connections.
 * - `stranded`: live worker proven by process inspection whose socket is refused and will never
 *   accept connections again.
 * - `unrelated`: live pid proven to belong to another process.
 * - `unverified`: live pid with a refused socket whose ownership could not be proven (e.g.
 *   process inspection failed or command line was unreadable); never signaled, retired with a
 *   warning so broken inspection does not block updates or the worker limit.
 * - `unknown`: socket probe itself was inconclusive or legacy socket authentication failed;
 *   never signaled and kept unresolved for retry.
 * - `gone`: process does not exist (`ESRCH` or `not-found`).
 */
export type WorkerOwnership =
  | { status: "gone" }
  | { status: "unrelated"; reason: string }
  | { status: "owned" }
  | { status: "stranded" }
  | { status: "unverified"; reason: string }
  | { status: "unknown"; reason: string };

export type PidLiveness = "alive" | "gone" | "eperm";

export interface IdentifyTerminalWorkerOptions {
  inspector: Pick<ManagedProcessTable, "inspect">;
  probeSocket?: (socketPath: string) => Promise<TerminalWorkerSocketProbe>;
  checkPid?: (pid: number) => PidLiveness;
  platform?: NodeJS.Platform;
}

const EXACT_UTC_BIRTH_MARGIN_MS = 5_000;
const LOCAL_BIRTH_MARGIN_MS = 2 * 60 * 60 * 1000;

function defaultCheckPid(pid: number): PidLiveness {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "gone";
    if (code === "EPERM") return "eperm";
    return "alive";
  }
}

/**
 * Identifies a worker record's pid. An accepting record-specific socket proves a live worker
 * without spawning a process query. A refused socket on a live pid is never treated as gone:
 * we inspect the process to distinguish a `stranded` live worker from a reused pid or an
 * `unverified` process.
 */
export async function identifyTerminalWorker(
  record: Pick<TerminalWorkerRecord, "pid" | "socketPath" | "recordId" | "createdAt" | "identity">,
  options: IdentifyTerminalWorkerOptions,
): Promise<WorkerOwnership> {
  const platform = options.platform ?? process.platform;
  const checkPid = options.checkPid ?? defaultCheckPid;
  const liveness = checkPid(record.pid);
  if (liveness === "gone") return { status: "gone" };
  // On POSIX, terminal workers run under the home owner's UID, so EPERM proves another user owns the pid.
  if (liveness === "eperm" && platform !== "win32") {
    return { status: "unrelated", reason: "pid belongs to another user" };
  }
  const probeSocket = options.probeSocket ?? probeTerminalWorkerSocket;
  const socket = await probeSocket(record.socketPath);
  if (socket === "accepting") return { status: "owned" };
  if (socket === "unknown") {
    return { status: "unknown", reason: "worker socket probe inconclusive" };
  }
  return classifyRefusedSocketWorker(record, await options.inspector.inspect(record.pid));
}

/** Rechecks the live worker immediately before a forced termination. */
export async function authorizeTerminalWorkerTermination(
  record: TerminalWorkerRecord,
  options: IdentifyTerminalWorkerOptions,
): Promise<WorkerOwnership> {
  const ownership = await identifyTerminalWorker(record, options);
  // A stranded worker was already verified by `--paseo-terminal-worker <recordId>` (and any
  // legacy birth time), so a refused legacy socket needs no socket authentication.
  if (ownership.status !== "owned") return ownership;
  // COMPAT(terminal-worker-legacy-socket): added after v0.15.1, remove after 2027-02-06.
  // Legacy names contain only home + pid. A stale record can reach a newer worker, so an
  // accepting legacy socket requires proof of its secret before cleanup may signal it.
  if (
    record.socketPath.endsWith(`-${record.recordId}.sock`) ||
    record.socketPath.endsWith(`-${record.recordId}`)
  )
    return ownership;
  try {
    const connection = await connectTerminalWorker({
      socketPath: record.socketPath,
      secret: record.secret,
      protocolVersion: record.protocolVersion,
      timeoutMs: 1000,
    });
    const matches = connection.workerPid === record.pid;
    connection.disconnect();
    return matches
      ? ownership
      : { status: "unknown", reason: "legacy socket authenticated another pid" };
  } catch {
    return { status: "unknown", reason: "legacy socket ownership could not be authenticated" };
  }
}

function classifyRefusedSocketWorker(
  record: Pick<TerminalWorkerRecord, "recordId" | "createdAt" | "identity">,
  inspection: ManagedProcessInspection,
): WorkerOwnership {
  if (inspection.status === "not-found") return { status: "gone" };
  if (inspection.status === "error") {
    const message =
      inspection.error instanceof Error ? inspection.error.message : String(inspection.error);
    return { status: "unverified", reason: `inspection failed: ${message}` };
  }
  const { startedAt, commandLine } = inspection.snapshot;
  const recordedStartedAt = record.identity?.startedAt;
  if (recordedStartedAt && startedAt && startedAt !== recordedStartedAt) {
    return { status: "unrelated", reason: "pid reused by a process with another birth time" };
  }
  if (startedAt && startedAfterRecordCreation(startedAt, record.createdAt)) {
    return { status: "unrelated", reason: "process started after worker record was created" };
  }
  if (!commandLine) {
    return { status: "unverified", reason: "command line unavailable" };
  }
  if (!hasWorkerMarker(commandLine, record.recordId)) {
    return { status: "unrelated", reason: "command line lacks the worker marker" };
  }
  if (recordedStartedAt && !startedAt) {
    return { status: "unverified", reason: "birth time unavailable" };
  }
  return { status: "stranded" };
}

function parseProcessBirthTime(startedAt: string): { ms: number; exactUtc: boolean } | null {
  const dotNetDate = startedAt.match(/^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/);
  if (dotNetDate) {
    return { ms: Number(dotNetDate[1]), exactUtc: true };
  }
  if (/[Zz]$|[+-]\d{2}:?\d{2}$/.test(startedAt)) {
    const ms = Date.parse(startedAt);
    return Number.isNaN(ms) ? null : { ms, exactUtc: true };
  }
  const ms = Date.parse(startedAt);
  return Number.isNaN(ms) ? null : { ms, exactUtc: false };
}

function startedAfterRecordCreation(startedAt: string, recordCreatedAt: string): boolean {
  const createdMs = Date.parse(recordCreatedAt);
  if (Number.isNaN(createdMs)) return false;
  const birth = parseProcessBirthTime(startedAt);
  if (!birth) return false;
  const marginMs = birth.exactUtc ? EXACT_UTC_BIRTH_MARGIN_MS : LOCAL_BIRTH_MARGIN_MS;
  return birth.ms > createdMs + marginMs;
}

function stripSurroundingQuotes(token: string): string {
  if (token.length >= 2 && token.startsWith('"') && token.endsWith('"')) {
    return token.slice(1, -1);
  }
  return token;
}

function hasWorkerMarker(commandLine: string, recordId: string): boolean {
  const tokens = commandLine.split(/\s+/).map(stripSurroundingQuotes);
  for (let index = 0; index < tokens.length - 1; index += 1) {
    if (tokens[index] === TERMINAL_WORKER_MARKER_ARG && tokens[index + 1] === recordId) {
      return true;
    }
  }
  return false;
}

export function classifyTerminalProgramProcess(
  entry: { startedAt: string | null },
  inspection: ManagedProcessInspection,
): ProcessOwnership {
  return classifyBirth(entry.startedAt, inspection);
}

function classifyBirth(
  recordedStartedAt: string | null,
  inspection: ManagedProcessInspection,
): ProcessOwnership {
  if (inspection.status === "not-found") return { status: "gone" };
  if (inspection.status === "error") {
    const message =
      inspection.error instanceof Error ? inspection.error.message : String(inspection.error);
    return { status: "unknown", reason: `inspection failed: ${message}` };
  }
  const startedAt = inspection.snapshot.startedAt;
  if (!recordedStartedAt || !startedAt) {
    return { status: "unknown", reason: "birth time unavailable" };
  }
  if (startedAt !== recordedStartedAt) {
    return { status: "unrelated", reason: "pid reused by a process with another birth time" };
  }
  return { status: "owned" };
}
