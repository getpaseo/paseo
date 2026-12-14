import type {
  ManagedProcessInspection,
  ManagedProcessTable,
} from "../server/managed-processes/managed-processes.js";
import {
  connectTerminalWorker,
  probeTerminalWorkerSocket,
  type TerminalWorkerSocketProbe,
} from "./terminal-worker-client.js";
import { createTerminalWorkerProcessInspector } from "./terminal-worker-processes.js";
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

export type WorkerOwnershipProof = "socket" | "process";

export type WorkerOwnership =
  | { status: "gone" }
  | { status: "unrelated"; reason: string }
  | { status: "owned"; proof: WorkerOwnershipProof }
  | { status: "unknown"; reason: string };

export interface IdentifyTerminalWorkerOptions {
  inspector?: Pick<ManagedProcessTable, "inspect">;
  probeSocket?: (socketPath: string) => Promise<TerminalWorkerSocketProbe>;
}

/**
 * Identifies a worker record's pid. An accepting record-specific socket proves a live worker
 * without spawning a process query. A refused socket on a live pid is never treated as gone:
 * we inspect the process to distinguish a live worker whose socket closed from a reused pid
 * or an unprovable process.
 */
export async function identifyTerminalWorker(
  record: Pick<TerminalWorkerRecord, "pid" | "socketPath" | "recordId" | "identity">,
  options?: IdentifyTerminalWorkerOptions,
): Promise<WorkerOwnership> {
  try {
    process.kill(record.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return { status: "gone" };
  }
  const probeSocket = options?.probeSocket ?? probeTerminalWorkerSocket;
  const socket = await probeSocket(record.socketPath);
  if (socket === "accepting") return { status: "owned", proof: "socket" };
  if (socket === "unknown") {
    return { status: "unknown", reason: "worker socket probe inconclusive" };
  }
  const inspector = options?.inspector ?? createTerminalWorkerProcessInspector();
  return classifyTerminalWorkerInspection(record, await inspector.inspect(record.pid));
}

/** Rechecks the live worker immediately before a forced termination. */
export async function authorizeTerminalWorkerTermination(
  record: TerminalWorkerRecord,
  options?: IdentifyTerminalWorkerOptions,
): Promise<WorkerOwnership> {
  const ownership = await identifyTerminalWorker(record, options);
  if (ownership.status !== "owned") return ownership;
  // Process inspection already verified the unique `--paseo-terminal-worker <recordId>` marker
  // (and any legacy birth time), so a refused legacy socket needs no socket authentication.
  if (ownership.proof === "process") return ownership;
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

function classifyTerminalWorkerInspection(
  record: Pick<TerminalWorkerRecord, "recordId" | "identity">,
  inspection: ManagedProcessInspection,
): WorkerOwnership {
  if (inspection.status === "not-found") return { status: "gone" };
  if (inspection.status === "error") {
    const message =
      inspection.error instanceof Error ? inspection.error.message : String(inspection.error);
    return { status: "unknown", reason: `inspection failed: ${message}` };
  }
  const { startedAt, commandLine } = inspection.snapshot;
  const recordedStartedAt = record.identity?.startedAt;
  if (recordedStartedAt && startedAt && startedAt !== recordedStartedAt) {
    return { status: "unrelated", reason: "pid reused by a process with another birth time" };
  }
  if (!record.recordId) {
    return { status: "unknown", reason: "worker record id unavailable" };
  }
  if (!commandLine) {
    return { status: "unknown", reason: "command line unavailable" };
  }
  if (!hasWorkerMarker(commandLine, record.recordId)) {
    return { status: "unrelated", reason: "command line lacks the worker marker" };
  }
  if (recordedStartedAt && !startedAt) {
    return { status: "unknown", reason: "birth time unavailable" };
  }
  return { status: "owned", proof: "process" };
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
