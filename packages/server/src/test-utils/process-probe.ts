import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { ManagedProcessTable } from "../server/managed-processes/managed-processes.js";
import {
  classifyTerminalProgramProcess,
  identifyTerminalWorker,
  type IdentifyTerminalWorkerOptions,
  type ProcessOwnership,
  type WorkerOwnership,
} from "../terminal/terminal-worker-ownership.js";
import { createTerminalWorkerProcessInspector } from "../terminal/terminal-worker-processes.js";
import type { TerminalWorkerRecord } from "../terminal/terminal-worker-record.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_INTERVAL_MS = 50;
// Windows loopback `connect()` can take 1–2s to emit ECONNREFUSED via SYN retries.
const DEFAULT_ENDPOINT_PROBE_TIMEOUT_MS = 2_500;
const NO_LISTENER_ERRORS = new Set(["ECONNREFUSED", "ENOENT"]);

export type TerminalWorkerIdentityTarget = Pick<
  TerminalWorkerRecord,
  "pid" | "socketPath" | "recordId" | "createdAt" | "identity"
>;

export type ProcessExitTarget =
  | {
      kind: "terminal-worker";
      record: TerminalWorkerIdentityTarget;
      inspector?: IdentifyTerminalWorkerOptions["inspector"];
    }
  | {
      kind: "socket";
      socketPath: string;
    }
  | {
      kind: "tcp";
      port: number;
      host?: string;
    }
  | {
      kind: "process-identity";
      pid: number;
      startedAt: string;
      inspector?: ManagedProcessTable;
    }
  | {
      kind: "child-process";
      child: ChildProcess;
    };

export interface WaitForProcessExitOptions {
  timeoutMs?: number;
  intervalMs?: number;
}

type ProbeOutcome = { exited: true } | { exited: false; detail: string; lookupTimedOut?: boolean };

export type EndpointProbeResult =
  | { status: "accepting" }
  | { status: "refused"; code: string }
  | { status: "unknown"; reason: string };

/**
 * Probes whether a TCP listener on `host:port` is currently accepting connections,
 * explicitly refused, or inconclusive.
 */
export async function probeTcpEndpoint(
  port: number,
  options?: { host?: string; timeoutMs?: number },
): Promise<EndpointProbeResult> {
  return probeSocketConnection(
    { host: options?.host ?? "127.0.0.1", port },
    options?.timeoutMs ?? DEFAULT_ENDPOINT_PROBE_TIMEOUT_MS,
  );
}

/**
 * Wait for a process or server endpoint to exit using Windows-safe proofs instead of raw
 * `!isProcessAlive(pid)` checks, which break under immediate Windows PID recycling.
 */
export async function waitForProcessExit(
  target: ProcessExitTarget,
  options?: WaitForProcessExitOptions,
): Promise<void> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const intervalMs = Math.max(1, options?.intervalMs ?? DEFAULT_INTERVAL_MS);

  if (target.kind === "child-process") {
    await waitForChildProcessHandle(target.child, timeoutMs);
    return;
  }

  if (target.kind === "process-identity" && target.startedAt.trim().length === 0) {
    throw new Error('ProcessExitTarget "process-identity" requires a non-empty startedAt');
  }

  const probe = createProbe(target);
  const deadline = Date.now() + Math.max(0, timeoutMs);

  let outcome = await probe(Math.max(50, deadline - Date.now()));
  if (outcome.exited) {
    return;
  }

  while (Date.now() < deadline) {
    const remainingMs = deadline - Date.now();
    await delay(Math.min(intervalMs, Math.max(1, remainingMs)));
    const nextOutcome = await probe(Math.max(50, deadline - Date.now()));
    if (nextOutcome.exited) {
      return;
    }
    // Keep a concrete ownership/endpoint diagnosis if a final near-deadline slice timed out.
    if (!nextOutcome.lookupTimedOut || outcome.lookupTimedOut) {
      outcome = nextOutcome;
    }
  }

  throw new Error(formatTimeoutError({ target, timeoutMs, detail: outcome.detail }));
}

function createProbe(
  target: Exclude<ProcessExitTarget, { kind: "child-process" }>,
): (remainingMs: number) => Promise<ProbeOutcome> {
  switch (target.kind) {
    case "terminal-worker": {
      const inspector = target.inspector ?? createTerminalWorkerProcessInspector();
      return (remainingMs) =>
        runWithRemainingBudget({
          work: async () => {
            const ownership = await identifyTerminalWorker(target.record, { inspector });
            return outcomeFromWorkerOwnership(ownership, target.record);
          },
          remainingMs,
          timeoutDetail: `ownership=unknown (worker probe timed out, pid=${target.record.pid})`,
        });
    }
    case "socket":
      return (remainingMs) => probeEndpoint({ path: target.socketPath }, remainingMs);
    case "tcp": {
      const host = target.host ?? "127.0.0.1";
      return (remainingMs) => probeEndpoint({ host, port: target.port }, remainingMs);
    }
    case "process-identity": {
      const inspector = target.inspector ?? createTerminalWorkerProcessInspector();
      return (remainingMs) =>
        runWithRemainingBudget({
          work: async () => {
            const inspection = await inspector.inspect(target.pid);
            const ownership = classifyTerminalProgramProcess(
              { startedAt: target.startedAt },
              inspection,
            );
            return outcomeFromProcessOwnership({
              ownership,
              pid: target.pid,
              startedAt: target.startedAt,
            });
          },
          remainingMs,
          timeoutDetail: `ownership=unknown (process inspection timed out, pid=${target.pid})`,
        });
    }
  }
}

async function runWithRemainingBudget({
  work,
  remainingMs,
  timeoutDetail,
}: {
  work: () => Promise<ProbeOutcome>;
  remainingMs: number;
  timeoutDetail: string;
}): Promise<ProbeOutcome> {
  const budgetMs = Math.max(50, remainingMs);
  const timeout = new AbortController();
  try {
    return await Promise.race([
      work(),
      delay(
        budgetMs,
        { exited: false, detail: timeoutDetail, lookupTimedOut: true } satisfies ProbeOutcome,
        {
          signal: timeout.signal,
        },
      ),
    ]);
  } finally {
    timeout.abort();
  }
}

function outcomeFromWorkerOwnership(
  ownership: WorkerOwnership,
  record: TerminalWorkerIdentityTarget,
): ProbeOutcome {
  if (ownership.status === "gone" || ownership.status === "unrelated") {
    return { exited: true };
  }
  switch (ownership.status) {
    case "owned":
      return {
        exited: false,
        detail: `ownership=owned (pid=${record.pid}, socket=${record.socketPath})`,
      };
    case "stranded":
      return { exited: false, detail: `ownership=stranded (pid=${record.pid})` };
    case "unverified":
      return {
        exited: false,
        detail: `ownership=unverified (${ownership.reason}, pid=${record.pid})`,
      };
    case "unknown":
      return {
        exited: false,
        detail: `ownership=unknown (${ownership.reason}, pid=${record.pid})`,
      };
  }
}

function outcomeFromProcessOwnership({
  ownership,
  pid,
  startedAt,
}: {
  ownership: ProcessOwnership;
  pid: number;
  startedAt: string;
}): ProbeOutcome {
  if (ownership.status === "gone" || ownership.status === "unrelated") {
    return { exited: true };
  }
  if (ownership.status === "owned") {
    return {
      exited: false,
      detail: `process still running (pid=${pid}, startedAt=${startedAt})`,
    };
  }
  return {
    exited: false,
    detail: `ownership=unknown (${ownership.reason}, pid=${pid})`,
  };
}

async function probeEndpoint(
  connectOptions: { path: string } | { host: string; port: number },
  remainingMs: number,
): Promise<ProbeOutcome> {
  const probeTimeoutMs = Math.min(DEFAULT_ENDPOINT_PROBE_TIMEOUT_MS, Math.max(50, remainingMs));
  const result = await probeSocketConnection(connectOptions, probeTimeoutMs);
  if (result.status === "refused") {
    return { exited: true };
  }
  if (result.status === "accepting") {
    return { exited: false, detail: "endpoint is still accepting connections" };
  }
  return { exited: false, detail: result.reason };
}

async function probeSocketConnection(
  connectOptions: { path: string } | { host: string; port: number },
  timeoutMs: number,
): Promise<EndpointProbeResult> {
  const timeout = new AbortController();
  let socket: ReturnType<typeof createConnection> | undefined;
  try {
    socket = createConnection(connectOptions);
    return await Promise.race([
      once(socket, "connect").then((): EndpointProbeResult => ({ status: "accepting" })),
      delay(
        timeoutMs,
        {
          status: "unknown",
          reason: `connect probe timed out after ${timeoutMs}ms`,
        } satisfies EndpointProbeResult,
        { signal: timeout.signal },
      ),
    ]);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && NO_LISTENER_ERRORS.has(code)) {
      return { status: "refused", code };
    }
    const detail = code ?? (error instanceof Error ? error.message : String(error));
    return {
      status: "unknown",
      reason: `connect probe error (${detail})`,
    };
  } finally {
    timeout.abort();
    if (socket) {
      socket.on("error", () => {});
      socket.destroy();
    }
  }
}

async function waitForChildProcessHandle(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const boundedTimeoutMs = Math.max(0, timeoutMs);
  if (boundedTimeoutMs === 0) {
    throw new Error(
      formatTimeoutError({
        target: { kind: "child-process", child },
        timeoutMs,
        detail: "child process still running (exitCode=null, signalCode=null)",
      }),
    );
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    const onExit = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      if (settled || child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      settled = true;
      cleanup();
      reject(
        new Error(
          `Child process (pid=${child.pid ?? "unknown"}) failed while waiting for exit: ${error.message}`,
          { cause: error },
        ),
      );
    };
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(
        new Error(
          formatTimeoutError({
            target: { kind: "child-process", child },
            timeoutMs,
            detail: "child process still running (exitCode=null, signalCode=null)",
          }),
        ),
      );
    }, boundedTimeoutMs);

    child.once("exit", onExit);
    child.once("error", onError);

    // Handle exits that raced right before listener attachment.
    if (child.exitCode !== null || child.signalCode !== null) {
      onExit();
    }
  });
}

function formatTimeoutError({
  target,
  timeoutMs,
  detail,
}: {
  target: ProcessExitTarget;
  timeoutMs: number;
  detail: string;
}): string {
  return `Timed out after ${timeoutMs}ms waiting for ${describeTarget(target)} to exit; last observed state: ${detail}`;
}

function describeTarget(target: ProcessExitTarget): string {
  switch (target.kind) {
    case "terminal-worker":
      return `terminal-worker (pid=${target.record.pid}, recordId=${target.record.recordId})`;
    case "socket":
      return `socket (${target.socketPath})`;
    case "tcp":
      return `tcp (${target.host ?? "127.0.0.1"}:${target.port})`;
    case "process-identity":
      return `process-identity (pid=${target.pid})`;
    case "child-process":
      return `child-process (pid=${target.child.pid ?? "unknown"})`;
  }
}
