import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import treeKill from "tree-kill";
import { writtenDuringThisBoot } from "../server/pid-lock.js";
import { connectTerminalWorker } from "./terminal-worker-client.js";
import { pruneTerminalWorkerRuntimes } from "./terminal-worker-runtime.js";
import {
  classifyTerminalProgramProcess,
  identifyTerminalWorker,
  authorizeTerminalWorkerTermination,
  type ProcessOwnership,
  type WorkerOwnership,
} from "./terminal-worker-ownership.js";
import {
  collectDescendants,
  createTerminalWorkerProcessInspector,
  getProcessTableIndex,
  type ProcessTableEntry,
  type TerminalWorkerProcessInspector,
} from "./terminal-worker-processes.js";
import {
  listTerminalWorkerRecords,
  retireTerminalWorkerRecord,
  terminalCleanupRecordPath,
  writeTerminalCleanupRecord,
  type TerminalCleanupUnresolved,
  type TerminalWorkerRecord,
  type TerminalWorkerRecordFile,
  type TerminalWorkerTerminalEntry,
} from "./terminal-worker-record.js";

// The one kill path for terminal workers outside a connected daemon, and the one the daemon
// uses for its own kill stop. Every kill intent (stop, quit, --force, a kill restart whose
// shutdown hung, a dead or stopped worker, a program that ignores HUP) ends here:
//
// 1. Classify each record's worker by its pid, socket, and (when a live pid's socket is
//    refused) process identity, and every terminal program on its own, by birth time (Windows
//    records none; its programs end with their worker's console). A record from an earlier boot
//    names only processes the reboot ended: retire it unsignaled. Descendants of owned programs
//    (and, on Linux, members of their sessions) join the candidates from one process-table
//    snapshot taken before anything is signaled. Once a program is gone, its session id can
//    belong to a later session, so a member of a gone program's session joins only when its
//    environment carries that terminal's id. When the table cannot be read, nothing in the
//    record is signaled: ending a program would reparent the children only the table can find,
//    and a retry could never reach them again.
// 2. A worker whose socket accepts (`owned`) gets an authenticated `shutdown`: it kills each
//    terminal and waits for it. A process-verified worker whose socket is already refused
//    (`stranded`) skips the unreachable shutdown request.
// 3. After `gracefulMs`, SIGKILL whatever owned/stranded worker and owned program is left,
//    re-checking authorization before each signal (skipping a duplicate process query when a
//    stranded worker with no terminal candidates was just verified). A live pid whose socket is
//    refused and whose process inspection cannot prove ownership (`unverified`) is logged and
//    retired unsignaled so broken process queries never block updates or terminal launches.
// 4. Succeed only when every candidate is settled (gone, proven unrelated, or an unverified
//    refused-socket worker retired with a warning). Otherwise keep a record of the unresolved
//    entries, marked closing, in a cleanup record no worker rewrites, and throw
//    TerminalCleanupNotConfirmedError. An unreadable record is never reported confirmed.

const DEFAULT_GRACEFUL_MS = 5_000;
const DEFAULT_CONFIRM_MS = 3_000;
const POLL_INTERVAL_MS = 100;

export interface UnresolvedTerminalProcess extends TerminalCleanupUnresolved {
  recordPath: string;
}

// What a cleanup could not confirm, as a caller reports it: read here, or from the daemon
// status of a host the caller cannot read itself.
export interface UnconfirmedTerminalProcess {
  pid: number;
  role: string;
  reason: string;
  detail: string;
}

export interface UnreadableTerminalWorkerRecord {
  path: string;
  error: string;
}

export class TerminalCleanupNotConfirmedError extends Error {
  readonly code = "TERMINAL_CLEANUP_NOT_CONFIRMED";
  readonly unresolved: UnconfirmedTerminalProcess[];
  readonly unreadableRecords: UnreadableTerminalWorkerRecord[];

  constructor(
    unresolved: UnconfirmedTerminalProcess[],
    unreadableRecords: UnreadableTerminalWorkerRecord[] = [],
  ) {
    super(
      [
        "Terminal cleanup was not confirmed.",
        ...(unresolved.length > 0
          ? [
              "These processes may still be running:",
              ...unresolved.map(
                (entry) => `  pid ${entry.pid} (${entry.role}): ${entry.reason} (${entry.detail})`,
              ),
              "Their record is kept; the next `paseo daemon stop` retries the cleanup.",
            ]
          : []),
        ...(unreadableRecords.length > 0
          ? [
              "These records cannot be read, so the processes they name cannot be checked:",
              ...unreadableRecords.map((entry) => `  ${entry.path}: ${entry.error}`),
              "Repair or remove each once you have checked its processes are gone.",
            ]
          : []),
      ].join("\n"),
    );
    this.name = "TerminalCleanupNotConfirmedError";
    this.unresolved = unresolved;
    this.unreadableRecords = unreadableRecords;
  }
}

/**
 * Retries the cleanup an earlier kill could not confirm (records marked closing), leaving any
 * live worker a daemon controls alone. Throws TerminalCleanupNotConfirmedError when processes
 * still survive, or when a record cannot be read, so a kill restart can report them.
 */
export async function retryUnconfirmedTerminalCleanup(paseoHome: string): Promise<void> {
  const files = await listTerminalWorkerRecords(paseoHome);
  const recordPaths = files.flatMap((file) =>
    ("record" in file && file.record.closing) || "error" in file ? [file.path] : [],
  );
  if (recordPaths.length === 0) return;
  await reapTerminalWorkers({ paseoHome, gracefulMs: 0, recordPaths });
}

/**
 * What the last cleanup of this home could not confirm gone, as its closing records name it.
 * Read without retrying, so a daemon can report it (daemon status) to clients that cannot read
 * this home themselves. Throws TerminalCleanupNotConfirmedError when any record cannot be read,
 * worker records included: a kill cleanup that met it could not check what it names, and a
 * failed cleanup leaves nothing else behind, so the cleanup cannot be reported finished.
 */
export async function readUnconfirmedTerminalCleanup(
  paseoHome: string,
): Promise<UnresolvedTerminalProcess[]> {
  const files = await listTerminalWorkerRecords(paseoHome);
  const unresolved = files.flatMap((file) =>
    "record" in file && file.record.closing
      ? file.record.closing.unresolved.map((entry) => ({ ...entry, recordPath: file.path }))
      : [],
  );
  const unreadable = files.flatMap((file) =>
    "error" in file ? [{ path: file.path, error: file.error.message }] : [],
  );
  if (unreadable.length > 0) {
    throw new TerminalCleanupNotConfirmedError(unresolved, unreadable);
  }
  return unresolved;
}

export interface TerminalWorkerReapResult {
  records: number;
  retired: number;
  signaled: number[];
}

export interface ReapTerminalWorkersOptions {
  paseoHome: string;
  /** Time the worker gets to close its terminals before SIGKILL. 0 skips the shutdown request. */
  gracefulMs?: number;
  confirmMs?: number;
  /** Limit cleanup to these record files. Defaults to every record in the home. */
  recordPaths?: string[];
  inspector?: TerminalWorkerProcessInspector;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

export interface TerminalCleanupCandidate {
  pid: number;
  startedAt: string | null;
  role: UnresolvedTerminalProcess["role"];
  terminalId: string;
  state: ProcessOwnership;
  // Set when this program's children could not be looked up: its cleanup is never reported
  // confirmed, even once the program itself is gone, and its entry stays for the retry.
  descendantsUnconfirmed: string | null;
}

export interface TerminalCleanupCandidateDiscovery {
  candidates: TerminalCleanupCandidate[];
  // The process table could not be read, so no process of the record may be signaled yet.
  tableError: string | null;
}

export async function reapTerminalWorkers(
  options: ReapTerminalWorkersOptions,
): Promise<TerminalWorkerReapResult> {
  const inspector = options.inspector ?? createTerminalWorkerProcessInspector();
  const gracefulMs = options.gracefulMs ?? DEFAULT_GRACEFUL_MS;
  const confirmMs = options.confirmMs ?? DEFAULT_CONFIRM_MS;
  const log = options.log ?? (() => {});
  const wanted = options.recordPaths ? new Set(options.recordPaths) : null;
  const result: TerminalWorkerReapResult = { records: 0, retired: 0, signaled: [] };
  const unresolved: UnresolvedTerminalProcess[] = [];
  const unreadable: UnreadableTerminalWorkerRecord[] = [];

  for (const file of await listTerminalWorkerRecords(options.paseoHome)) {
    if (wanted && !wanted.has(file.path)) continue;
    result.records += 1;
    if ("error" in file) {
      // Nothing in an unreadable record can identify a process, so nothing may be signaled,
      // and nothing it names can be confirmed gone.
      log("Skipping unreadable terminal worker record", {
        recordPath: file.path,
        error: file.error.message,
      });
      unreadable.push({ path: file.path, error: file.error.message });
      continue;
    }
    const outcome = await reapRecord({
      paseoHome: options.paseoHome,
      file,
      inspector,
      gracefulMs,
      confirmMs,
      log,
    });
    result.signaled.push(...outcome.signaled);
    if (outcome.unresolved.length === 0) {
      result.retired += 1;
    } else {
      unresolved.push(...outcome.unresolved);
    }
  }

  // Copies of worker files no remaining record names belong to no worker now.
  const pruned = await pruneTerminalWorkerRuntimes(options.paseoHome);
  for (const failure of pruned.failed) {
    log("Cannot remove a terminal worker copy; the next cleanup retries", failure);
  }

  if (unresolved.length > 0 || unreadable.length > 0) {
    throw new TerminalCleanupNotConfirmedError(unresolved, unreadable);
  }
  return result;
}

type ReadableRecordFile = Extract<TerminalWorkerRecordFile, { record: TerminalWorkerRecord }>;

interface ReapRecordInput {
  paseoHome: string;
  file: ReadableRecordFile;
  inspector: TerminalWorkerProcessInspector;
  gracefulMs: number;
  confirmMs: number;
  log: NonNullable<ReapTerminalWorkersOptions["log"]>;
}

async function reapRecord(
  input: ReapRecordInput,
): Promise<{ signaled: number[]; unresolved: UnresolvedTerminalProcess[] }> {
  const { file, inspector, log } = input;
  const { record } = file;
  const recordPath = file.path;
  if (!writtenDuringThisBoot({ startedAt: record.createdAt, bootId: record.bootId })) {
    await retireTerminalWorkerRecord(file);
    log("Retired terminal worker record from an earlier boot", { recordPath });
    return { signaled: [], unresolved: [] };
  }

  const worker = await identifyTerminalWorker(record, { inspector });
  const discovery = await collectTerminalCleanupCandidates(record, inspector, log);
  const tracked: TrackedProcesses = {
    record,
    inspector,
    worker,
    candidates: discovery.candidates,
  };

  if (discovery.tableError !== null) {
    return await keepUnresolved(input, tracked, [], `not signaled: ${discovery.tableError}`);
  }

  const shutdownMs = shutdownWindow(tracked.worker, input.gracefulMs);
  if (shutdownMs > 0) {
    await requestWorkerShutdown(record, shutdownMs, log);
    await waitUntilSettled(tracked, Date.now() + shutdownMs);
  }

  let signaled: number[] = [];
  if (!isSettled(tracked)) {
    const skipStrandedRecheck =
      tracked.worker.status === "stranded" && tracked.candidates.length === 0;
    signaled = await forceKillOwned(tracked, recordPath, log, { skipStrandedRecheck });
    await waitUntilSettled(tracked, Date.now() + input.confirmMs);
  }

  return await keepUnresolved(input, tracked, signaled, null);
}

// Only an accepting socket (`owned`) can receive a graceful shutdown request.
function shutdownWindow(worker: WorkerOwnership, gracefulMs: number): number {
  if (worker.status === "owned") return gracefulMs;

  return 0;
}

// Retires the record when every process it names is settled; otherwise writes the cleanup
// record, marked closing, with only the unresolved entries. A live worker keeps rewriting its
// own record, so the closing state never goes there. `notSignaled` explains open processes that
// were deliberately left alone.
async function keepUnresolved(
  input: Pick<ReapRecordInput, "paseoHome" | "file" | "log">,
  tracked: TrackedProcesses,
  signaled: number[],
  notSignaled: string | null,
): Promise<{ signaled: number[]; unresolved: UnresolvedTerminalProcess[] }> {
  const { record } = tracked;
  const { file, log } = input;
  const recordPath = terminalCleanupRecordPath(input.paseoHome, record.recordId);
  const { unresolved, remaining } = collectUnresolved(tracked, recordPath, notSignaled);
  if (unresolved.length === 0) {
    if (tracked.worker.status === "unverified") {
      log(
        "Cannot verify live terminal worker pid after refused socket; retiring record without signaling",
        {
          pid: record.pid,
          recordPath: file.path,
          reason: tracked.worker.reason,
        },
      );
    }
    await retireTerminalWorkerRecord(file);
    log("Terminal worker record cleaned up", { recordPath: file.path, signaled });
    return { signaled, unresolved };
  }
  await writeTerminalCleanupRecord(input.paseoHome, {
    ...record,
    terminals: remaining,
    closing: {
      unresolved: unresolved.map(({ pid, role, reason, detail }) => ({
        pid,
        role,
        reason,
        detail,
      })),
    },
  });
  log("Terminal worker cleanup not confirmed; record kept", {
    recordPath,
    unresolved: unresolved.map((entry) => ({ pid: entry.pid, reason: entry.reason })),
  });
  return { signaled, unresolved };
}

interface TrackedProcesses {
  record: TerminalWorkerRecord;
  inspector: TerminalWorkerProcessInspector;
  worker: WorkerOwnership;
  candidates: TerminalCleanupCandidate[];
}

function isOpen(state: ProcessOwnership | WorkerOwnership): boolean {
  return state.status === "owned" || state.status === "stranded" || state.status === "unknown";
}

function isSettled(tracked: TrackedProcesses): boolean {
  return !isOpen(tracked.worker) && tracked.candidates.every((c) => !isOpen(c.state));
}

async function refreshTracked(tracked: TrackedProcesses): Promise<void> {
  if (isOpen(tracked.worker)) {
    tracked.worker = await identifyTerminalWorker(tracked.record, {
      inspector: tracked.inspector,
    });
  }
  for (const candidate of tracked.candidates) {
    if (isOpen(candidate.state)) {
      candidate.state = classifyTerminalProgramProcess(
        candidate,
        await tracked.inspector.inspect(candidate.pid),
      );
    }
  }
}

async function waitUntilSettled(tracked: TrackedProcesses, deadline: number): Promise<void> {
  await refreshTracked(tracked);
  while (!isSettled(tracked) && Date.now() < deadline) {
    await delay(POLL_INTERVAL_MS);
    await refreshTracked(tracked);
  }
}

// SIGKILL every owned/stranded worker and owned program, re-checking authorization before
// each signal. When a stranded worker with no terminal candidates was just verified, avoid a
// back-to-back duplicate process query and check pid liveness directly before signaling.
async function forceKillOwned(
  tracked: TrackedProcesses,
  recordPath: string,
  log: NonNullable<ReapTerminalWorkersOptions["log"]>,
  options: { skipStrandedRecheck: boolean },
): Promise<number[]> {
  const { record, inspector } = tracked;
  const signaled: number[] = [];
  if (tracked.worker.status === "owned" || tracked.worker.status === "stranded") {
    if (tracked.worker.status === "owned" || !options.skipStrandedRecheck) {
      tracked.worker = await authorizeTerminalWorkerTermination(record, { inspector });
    } else if (!isPidPresent(record.pid)) {
      tracked.worker = { status: "gone" };
    }
    if (tracked.worker.status === "owned" || tracked.worker.status === "stranded") {
      await forceKillWorker(record.pid);
      signaled.push(record.pid);
      log("Force-killed terminal worker", { pid: record.pid, recordPath });
    }
  }
  for (const candidate of tracked.candidates) {
    if (candidate.state.status !== "owned") continue;
    candidate.state = classifyTerminalProgramProcess(
      candidate,
      await inspector.inspect(candidate.pid),
    );
    if (candidate.state.status !== "owned") continue;
    forceKillProgram(candidate.pid);
    signaled.push(candidate.pid);
    log("Force-killed terminal program", {
      pid: candidate.pid,
      terminalId: candidate.terminalId,
      recordPath,
    });
  }
  return signaled;
}

function collectUnresolved(
  tracked: TrackedProcesses,
  recordPath: string,
  notSignaled: string | null,
): { unresolved: UnresolvedTerminalProcess[]; remaining: TerminalWorkerTerminalEntry[] } {
  const unresolved: UnresolvedTerminalProcess[] = [];
  if (isOpen(tracked.worker)) {
    unresolved.push(
      describeUnresolved({
        pid: tracked.record.pid,
        role: "worker",
        state: tracked.worker,
        recordPath,
        notSignaled,
      }),
    );
  }
  const remaining: TerminalWorkerTerminalEntry[] = [];
  for (const candidate of tracked.candidates) {
    const stillOpen = isOpen(candidate.state);
    if (!stillOpen && candidate.descendantsUnconfirmed === null) continue;
    unresolved.push(
      stillOpen
        ? describeUnresolved({
            pid: candidate.pid,
            role: candidate.role,
            state: candidate.state,
            recordPath,
            notSignaled,
          })
        : {
            pid: candidate.pid,
            role: candidate.role,
            reason: "inspection failed",
            detail: candidate.descendantsUnconfirmed!,
            recordPath,
          },
    );
    remaining.push({
      id: candidate.terminalId,
      pid: candidate.pid,
      startedAt: candidate.startedAt,
    });
  }
  return { unresolved, remaining };
}

export async function collectTerminalCleanupCandidates(
  record: TerminalWorkerRecord,
  inspector: TerminalWorkerProcessInspector,
  log: NonNullable<ReapTerminalWorkersOptions["log"]> = () => {},
): Promise<TerminalCleanupCandidateDiscovery> {
  const candidates = new Map<number, TerminalCleanupCandidate>();
  if (inspector.reportsBirthTimes === false) return { candidates: [], tableError: null };
  for (const entry of record.terminals) {
    candidates.set(entry.pid, {
      pid: entry.pid,
      startedAt: entry.startedAt,
      role: "terminal program",
      terminalId: entry.id,
      state: classifyTerminalProgramProcess(entry, await inspector.inspect(entry.pid)),
      descendantsUnconfirmed: null,
    });
  }
  // Owned programs are walked through the table. Where sessions are reported, so are programs
  // already gone: the kernel keeps a session id reserved while a member lives, so a job the
  // shell left behind is still found. A pid reused by another process (unrelated) leads someone
  // else's session and is never walked.
  // A program recorded without a birth time is never walked: the worker could not read the
  // process table when it started it, so the walk would only keep the cleanup unconfirmed.
  const roots = Array.from(candidates.values()).filter(
    (c) =>
      c.state.status === "owned" ||
      (c.state.status === "gone" && c.startedAt !== null && inspector.reportsSessions),
  );
  if (roots.length === 0) return { candidates: Array.from(candidates.values()), tableError: null };

  let snapshot: ProcessTableEntry[];
  try {
    snapshot = await inspector.listProcesses();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log("Cannot list processes for terminal cleanup", { error: message });
    for (const root of roots) {
      root.descendantsUnconfirmed = `its child processes could not be listed: ${message}`;
    }
    return {
      candidates: Array.from(candidates.values()),
      tableError: `process table unavailable: ${message}`,
    };
  }
  const { byPid } = getProcessTableIndex(snapshot);
  for (const root of roots) {
    const inTable = byPid.get(root.pid);
    if (inTable && inTable.startedAt !== root.startedAt) {
      // The program ended and its pid was reused before the snapshot: what is below that pid
      // now belongs to someone else, and the old session ended with every member of it.
      log("Not walking a terminal program pid reused before the process table was read", {
        pid: root.pid,
        terminalId: root.terminalId,
      });
      continue;
    }
    if (!inTable && !inspector.reportsSessions) continue;
    // Below a live program its parent links prove ownership. Once it is gone, its session id
    // may have been reused by a later session, so each member must carry the terminal's id.
    const rootGone = !inTable;
    for (const descendant of collectDescendants(snapshot, root.pid)) {
      if (candidates.has(descendant.pid)) continue;
      if (rootGone) {
        const proof = await proveTerminalMember(inspector, descendant.pid, root.terminalId);
        if (proof.status === "gone") continue;
        if (proof.status === "unknown") {
          root.descendantsUnconfirmed = `session member ${descendant.pid} cannot be identified: ${proof.reason}`;
          continue;
        }
        if (proof.status === "unrelated") {
          log("Ignoring a session member that does not carry its terminal's id", {
            pid: descendant.pid,
            terminalId: root.terminalId,
          });
          continue;
        }
      }
      candidates.set(descendant.pid, {
        pid: descendant.pid,
        startedAt: descendant.startedAt,
        role: "terminal program",
        terminalId: root.terminalId,
        state: { status: "owned" },
        descendantsUnconfirmed: null,
      });
    }
  }
  return { candidates: Array.from(candidates.values()), tableError: null };
}

// A terminal's programs inherit PASEO_TERMINAL_ID (terminal-manager.ts) from its PTY program.
// A process in a later session that happens to reuse the session id does not carry it.
async function proveTerminalMember(
  inspector: TerminalWorkerProcessInspector,
  pid: number,
  terminalId: string,
): Promise<ProcessOwnership> {
  let environment: string[] | null;
  try {
    environment = await inspector.readEnvironment(pid);
  } catch (error) {
    return {
      status: "unknown",
      reason: `environment unreadable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (environment === null) return { status: "gone" };
  if (environment.includes(`PASEO_TERMINAL_ID=${terminalId}`)) return { status: "owned" };
  // Another terminal's id proves the process belongs elsewhere. No id at all proves nothing: a
  // job started with a scrubbed environment (`env -i`) can still be this terminal's.
  return environment.some((entry) => entry.startsWith("PASEO_TERMINAL_ID="))
    ? { status: "unrelated", reason: "environment carries another terminal's id" }
    : { status: "unknown", reason: "its environment carries no terminal id" };
}

async function requestWorkerShutdown(
  record: TerminalWorkerRecord,
  gracefulMs: number,
  log: NonNullable<ReapTerminalWorkersOptions["log"]>,
): Promise<void> {
  const deadline = Date.now() + gracefulMs;
  let connection;
  try {
    connection = await connectTerminalWorker({
      socketPath: record.socketPath,
      secret: record.secret,
      timeoutMs: Math.min(gracefulMs, 2_000),
    });
  } catch (error) {
    // A worker that cannot be reached is probed again below; a failed authentication
    // alone never authorizes a signal.
    log("Terminal worker did not accept a shutdown request", {
      pid: record.pid,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  const responded = new Promise<void>((resolve) => {
    connection.on("message", (message) => {
      if (message.type === "response") resolve();
    });
  });
  const closed = new Promise<void>((resolve) => connection.on("close", () => resolve()));
  const sendFailed = new Promise<void>((resolve) => {
    connection.send({ type: "shutdown", requestId: randomUUID() }, (error) => {
      if (error) resolve();
    });
  });
  const timeout = new AbortController();
  await Promise.race([
    responded,
    closed,
    sendFailed,
    delay(Math.max(0, deadline - Date.now()), undefined, { signal: timeout.signal }).catch(
      () => undefined,
    ),
  ]);
  timeout.abort();
  connection.disconnect();
}

function forceKillWorker(pid: number): Promise<void> {
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      treeKill(pid, "SIGKILL", () => resolve());
    });
  }
  signalIgnoringMissing(pid, "SIGKILL");
  return Promise.resolve();
}

function forceKillProgram(pid: number): void {
  if (process.platform !== "win32") {
    // A PTY program leads its own session and process group. The group cannot outlive its
    // leader's pid while any member is alive, so it holds nothing but this program's job.
    signalIgnoringMissing(-pid, "SIGKILL");
  }
  signalIgnoringMissing(pid, "SIGKILL");
}

function signalIgnoringMissing(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}

function isPidPresent(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function describeUnresolved(input: {
  pid: number;
  role: UnresolvedTerminalProcess["role"];
  state: ProcessOwnership | WorkerOwnership;
  recordPath: string;
  notSignaled: string | null;
}): UnresolvedTerminalProcess {
  const { pid, role, state, recordPath, notSignaled } = input;
  if (state.status === "unknown") {
    return { pid, role, reason: "inspection failed", detail: state.reason, recordPath };
  }
  if (notSignaled !== null) {
    return { pid, role, reason: "inspection failed", detail: notSignaled, recordPath };
  }
  return { pid, role, reason: "still alive", detail: "survived SIGKILL", recordPath };
}
