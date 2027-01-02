import { type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Logger } from "pino";

import { spawnProcess } from "../../../utils/spawn.js";
import { terminateWithTreeKill } from "../../../utils/tree-kill.js";
import { JsonlFrameDecoder, ProviderStreamLimitError } from "./jsonl-frame-decoder.js";
export { supportsJsonlRpcProtocolV2 } from "./jsonl-frame-decoder.js";

/** Default wall-clock timeout for control-plane / short RPC calls. */
export const JSONL_RPC_DEFAULT_TIMEOUT_MS = 30_000;
/**
 * Pass as `timeoutMs` to wait only for a response, process death, or `close()`.
 * Use for long-running blocking RPCs (e.g. LLM-backed compact).
 */
export const JSONL_RPC_NO_TIMEOUT = null;

// Pi clears its queue before aborting. Both requests and process teardown must fit
// inside the manager's 15-second interruption budget.
const STOP_WORK_TIMEOUT_MS = 5_000;

class JsonlRpcRequestTimeout extends Error {}

const STDERR_BUFFER_LIMIT = 8192;
const STDIN_ERROR_EXIT_GRACE_MS = 100;
const STDERR_DRAIN_GRACE_MS = 100;
const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 2_000;
const FORCE_SHUTDOWN_TIMEOUT_MS = 1_000;

export interface JsonlRpcLaunch {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  /** Start the process as `[...wrap, command, ...args]`. */
  wrap?: readonly [string, ...string[]];
}

interface JsonlRpcResponse {
  type: "response";
  id?: string;
  command?: string;
  success?: boolean;
  data?: unknown;
  error?: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
}

export interface JsonlRpcExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error: Error;
  stopTimedOut: boolean;
}

export interface JsonlRpcProcessOptions {
  launch: JsonlRpcLaunch;
  logger: Logger;
  diagnosticName?: string;
  defaultRequestTimeoutMs?: number;
  spawn?: (launch: JsonlRpcLaunch) => ChildProcessWithoutNullStreams;
  /**
   * Scope of the graceful stop signal. Defaults to the whole tree; set
   * `"process"` when the child may share descendants with other owners.
   */
  gracefulSignalScope?: "tree" | "process";
}

function assertChildWithPipes(
  child: ChildProcess,
): asserts child is ChildProcessWithoutNullStreams {
  if (!child.stdin || !child.stdout || !child.stderr) {
    throw new Error("JSONL RPC process was spawned without stdio streams");
  }
}

function spawnJsonlRpcProcess(launch: JsonlRpcLaunch): ChildProcessWithoutNullStreams {
  const child = spawnProcess(launch.command, launch.args, {
    wrap: launch.wrap,
    cwd: launch.cwd,
    envOverlay: launch.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  assertChildWithPipes(child);
  return child;
}

export class JsonlRpcProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly diagnosticName: string;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly messageSubscribers = new Set<(message: Record<string, unknown>) => void>();
  private readonly exitSubscribers = new Set<(exit: JsonlRpcExit) => void>();
  private stderrBuffer = "";
  private stderrEnded = false;
  private nextRequestId = 1;
  private readonly closeController = new AbortController();
  private streamFailure: ProviderStreamLimitError | null = null;
  private stdinGrace: { timer: NodeJS.Timeout; done: () => void; promise: Promise<void> } | null =
    null;
  private pendingExitDrain: { finalize: () => void; cancel: () => void } | null = null;
  private exited = false;
  private stopTimedOut = false;
  private termination: Promise<void> | null = null;
  private readonly frameDecoder: JsonlFrameDecoder;

  constructor(private readonly options: JsonlRpcProcessOptions) {
    this.diagnosticName = options.diagnosticName ?? "JSONL RPC";
    this.frameDecoder = new JsonlFrameDecoder({
      frame: (message) => this.dispatchFrame(message),
      problem: (problem, detail) => {
        if (problem === "line-too-large" && detail instanceof ProviderStreamLimitError) {
          // Stop the producer: silently skipping a response or turn event loses state.
          this.streamFailure = detail;
          void this.close(detail).catch((err) => {
            this.options.logger.warn({ err }, `Failed to close ${this.diagnosticName}`);
          });
          return;
        }
        this.options.logger.warn(
          { problem, detail },
          `Ignoring invalid ${this.diagnosticName} frame`,
        );
      },
    });
    this.child = (options.spawn ?? spawnJsonlRpcProcess)(options.launch);
    this.child.stdout.on("data", (chunk) => {
      this.handleStdoutChunk(chunk);
    });
    this.child.stderr.on("data", (chunk) => {
      this.stderrBuffer += chunk.toString();
      if (this.stderrBuffer.length > STDERR_BUFFER_LIMIT) {
        this.stderrBuffer = this.stderrBuffer.slice(-STDERR_BUFFER_LIMIT);
      }
    });
    const onStderrEnd = () => {
      this.stderrEnded = true;
      this.pendingExitDrain?.finalize();
    };
    this.child.stderr.once("end", onStderrEnd);
    this.child.stderr.once("close", onStderrEnd);
    this.child.once("close", onStderrEnd);
    this.child.stdin.on("error", (error) => {
      this.handleStdinError(error);
    });
    this.child.stdin.on("close", () => {
      if (!this.exited) {
        this.handleStdinError(new Error(`${this.diagnosticName} stdin closed`));
      }
    });
    this.child.on("error", (error) => {
      const finishGrace = this.clearStdinGrace();
      this.failAll(error instanceof Error ? error : new Error(String(error)));
      if (finishGrace && this.child.pid !== undefined) {
        void this.startTermination();
      }
      finishGrace?.();
    });
    this.child.on("exit", (code, signal) => {
      this.handleChildExit(code, signal);
    });
  }

  private get isDisposed(): boolean {
    return this.closed.aborted || this.stdinGrace !== null || this.exited;
  }

  /** Aborts with the error that made the transport unusable, even before child exit. */
  get closed(): AbortSignal {
    return this.closeController.signal;
  }

  onMessage(callback: (message: Record<string, unknown>) => void): () => void {
    this.messageSubscribers.add(callback);
    return () => {
      this.messageSubscribers.delete(callback);
    };
  }

  onExit(callback: (exit: JsonlRpcExit) => void): () => void {
    this.exitSubscribers.add(callback);
    return () => {
      this.exitSubscribers.delete(callback);
    };
  }

  startRequest(
    command: { type: string; [key: string]: unknown },
    timeoutMs?: number | null,
  ): { id: string; promise: Promise<unknown> } {
    if (this.isDisposed) {
      return {
        id: "",
        promise: Promise.reject(new Error(`${this.diagnosticName} process is closed`)),
      };
    }
    const id = `req_${this.nextRequestId}`;
    this.nextRequestId += 1;
    const requestTimeoutMs =
      timeoutMs === undefined
        ? (this.options.defaultRequestTimeoutMs ?? JSONL_RPC_DEFAULT_TIMEOUT_MS)
        : timeoutMs;
    const startedAt = Date.now();
    const promise = new Promise<unknown>((resolve, reject) => {
      const timer = createRequestTimeout(requestTimeoutMs, () => {
        if (this.isDisposed) return;
        this.pending.delete(id);
        reject(
          new JsonlRpcRequestTimeout(
            `${this.diagnosticName} request timed out phase=${command.type} elapsedMs=${Date.now() - startedAt} timeoutMs=${requestTimeoutMs}\n${this.stderrBuffer}`.trim(),
          ),
        );
      });
      this.pending.set(id, { resolve, reject, timer });
      this.send({ ...command, id });
    });
    return { id, promise };
  }

  request(
    command: { type: string; [key: string]: unknown },
    timeoutMs?: number | null,
  ): Promise<unknown> {
    return this.startRequest(command, timeoutMs).promise;
  }

  /**
   * Send a command whose goal an exited process has already met — stopping a turn,
   * clearing a queue. Resolves once the child has exited instead of rejecting,
   * because nothing is queued and nothing is running, which is what the caller
   * asked for. Use `request` when the caller needs an answer from a live process.
   *
   * Keyed on an observed exit rather than on `disposed`: `close()` disposes the
   * transport before termination completes, and a child that outlives SIGKILL can
   * still be working, so a disposed transport is not proof the work stopped.
   */
  async requestStopWork(
    command: { type: string; [key: string]: unknown },
    {
      canRetire,
      timeoutMs = canRetire ? STOP_WORK_TIMEOUT_MS : undefined,
    }: {
      canRetire?: () => boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<void> {
    if (this.exited) {
      return;
    }
    try {
      if (this.stopTimedOut) {
        await this.retireAfterStopTimeout();
        return;
      }
      await this.request(command, timeoutMs);
    } catch (error) {
      if (error instanceof JsonlRpcRequestTimeout && !this.exited && canRetire?.()) {
        await this.retireAfterStopTimeout();
        return;
      }
      // A dying child breaks its stdin pipe a fraction before it emits `exit`, which
      // fails this request and starts a termination. Wait for that termination to reach
      // an answer rather than refusing a stop the runtime went on to honor.
      await this.waitForShutdown();
      if (!this.exited) {
        throw error;
      }
    }
  }

  private async retireAfterStopTimeout(): Promise<void> {
    this.stopTimedOut = true;
    // Keep pending requests alive until exit so the session observes the intentional
    // retirement before a pending prompt reports an unrelated transport failure.
    this.termination ??= this.terminate().finally(() => {
      this.termination = null;
    });
    await this.termination;
    if (!this.exited) {
      throw new Error(`${this.diagnosticName} process did not exit after Stop timed out`);
    }
  }

  send(message: Record<string, unknown>): void {
    if (this.isDisposed) {
      return;
    }
    if (this.child.stdin.destroyed || !this.child.stdin.writable) {
      this.handleStdinError(new Error(`${this.diagnosticName} stdin is not writable`));
      return;
    }
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.handleStdinError(error);
    }
  }

  async close(error = new Error(`${this.diagnosticName} process is closed`)): Promise<void> {
    if (this.stopTimedOut && this.termination) {
      return this.termination;
    }
    const finishGrace = this.clearStdinGrace();
    if (this.termination) {
      finishGrace?.();
      return this.termination;
    }
    if (this.closed.aborted && !finishGrace) {
      this.pendingExitDrain?.finalize();
      return;
    }
    this.failAll(error);
    this.pendingExitDrain?.finalize();
    const termination = this.startTermination();
    finishGrace?.();
    await termination;
  }

  private startTermination(): Promise<void> {
    if (this.exited) {
      return Promise.resolve();
    }
    this.termination ??= this.terminate();
    return this.termination;
  }

  private async waitForShutdown(): Promise<void> {
    if (this.stdinGrace) {
      await this.stdinGrace.promise;
    }
    await this.termination?.catch(() => undefined);
  }

  private async terminate(): Promise<void> {
    if (!this.stopTimedOut) {
      try {
        this.child.stdin.end();
      } catch {
        // Ignore cleanup races.
      }
    }
    const result = await terminateWithTreeKill(this.child, {
      // A soft signal or EOF can let the launcher exit before its tool processes.
      // Force the timed-out tree while those processes are still discoverable.
      gracefulSignal: this.stopTimedOut ? "SIGKILL" : "SIGTERM",
      gracefulTimeoutMs: GRACEFUL_SHUTDOWN_TIMEOUT_MS,
      forceTimeoutMs: FORCE_SHUTDOWN_TIMEOUT_MS,
      // Timed-out Stop already escalated to SIGKILL, and its tree walk has to clean up
      // the tool processes the hung turn left behind; process scope only covers the
      // cooperative SIGTERM close.
      ...(this.options.gracefulSignalScope && !this.stopTimedOut
        ? { gracefulSignalScope: this.options.gracefulSignalScope }
        : {}),
      onForceSignal: () => {
        this.options.logger.warn(
          { timeoutMs: GRACEFUL_SHUTDOWN_TIMEOUT_MS },
          `${this.diagnosticName} process did not exit after the first signal; sending SIGKILL`,
        );
      },
    });
    if (result === "kill-timeout") {
      this.options.logger.warn(
        { timeoutMs: FORCE_SHUTDOWN_TIMEOUT_MS },
        `${this.diagnosticName} process did not report exit after SIGKILL`,
      );
    }
  }

  private handleStdoutChunk(chunk: Buffer | string): void {
    this.frameDecoder.write(chunk);
  }

  /** Route a complete logical frame to its consumer (pending request or subscriber). */
  private dispatchFrame(message: Record<string, unknown>): void {
    const pending =
      message.type === "response" && typeof message.id === "string"
        ? this.pending.get(message.id)
        : undefined;
    if (pending) {
      if (this.isDisposed) return;
      this.settleRequest(pending, message as unknown as JsonlRpcResponse & { id: string });
      return;
    }
    // A response nothing is waiting for is published like any other frame, so a provider
    // can read it as an event, such as OMP 18.3 rejecting a prompt after acknowledging it.
    for (const subscriber of this.messageSubscribers) {
      subscriber(message);
    }
  }

  private settleRequest(
    pending: PendingRequest,
    response: JsonlRpcResponse & { id: string },
  ): void {
    if (pending.timer) {
      clearTimeout(pending.timer);
    }
    this.pending.delete(response.id);
    if (!response.success) {
      pending.reject(
        new Error(
          response.error ?? `${this.diagnosticName} ${response.command ?? "request"} failed`,
        ),
      );
      return;
    }
    pending.resolve(response.data);
  }

  private handleChildExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) {
      return;
    }
    this.exited = true;
    this.clearStdinGrace()?.();
    this.clearPendingTimers();

    const finalize = () => {
      this.pendingExitDrain?.cancel();
      const error =
        this.streamFailure ??
        new Error(
          `${this.diagnosticName} process exited with code ${code ?? "null"} and signal ${signal ?? "null"}\n${this.stderrBuffer}`.trim(),
        );
      const exit: JsonlRpcExit = { code, signal, error, stopTimedOut: this.stopTimedOut };
      for (const subscriber of this.exitSubscribers) {
        subscriber(exit);
      }
      this.failAll(error);
    };

    if (
      this.streamFailure ||
      this.stderrEnded ||
      this.child.stderr.readableEnded ||
      this.child.stderr.destroyed
    ) {
      finalize();
      return;
    }

    // `exit` can arrive before stderr finishes draining (for example across the Linux
    // proxy). Wait briefly for stderr EOF / child close so startup diagnostics are
    // preserved, bounded in case a descendant keeps stderr open.
    const timer = setTimeout(finalize, STDERR_DRAIN_GRACE_MS);
    const cancel = () => {
      clearTimeout(timer);
      this.pendingExitDrain = null;
    };
    this.pendingExitDrain = { finalize, cancel };
  }

  private handleStdinError(cause: unknown): void {
    if (this.isDisposed || this.termination) {
      return;
    }
    const err = cause instanceof Error ? cause : new Error(String(cause));
    this.options.logger.warn({ err }, `${this.diagnosticName} stdin write failed`);
    // A dying child can break its stdin pipe just before `exit` delivers its status and stderr.
    // Stop accepting writes immediately and give `exit` a brief grace window before failing.
    this.clearPendingTimers();
    let done!: () => void;
    const promise = new Promise<void>((resolve) => {
      done = resolve;
    });
    const timer = setTimeout(() => {
      const finishGrace = this.clearStdinGrace();
      this.failAll(err);
      void this.startTermination();
      finishGrace?.();
    }, STDIN_ERROR_EXIT_GRACE_MS);
    this.stdinGrace = { timer, done, promise };
  }

  private clearStdinGrace(): (() => void) | null {
    if (!this.stdinGrace) {
      return null;
    }
    const { timer, done } = this.stdinGrace;
    clearTimeout(timer);
    this.stdinGrace = null;
    return done;
  }

  private clearPendingTimers(): void {
    for (const pending of this.pending.values()) {
      if (pending.timer) {
        clearTimeout(pending.timer);
        pending.timer = null;
      }
    }
  }

  private failAll(error: Error): void {
    if (this.closed.aborted) {
      return;
    }
    this.closeController.abort(error);
    for (const pending of this.pending.values()) {
      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      pending.reject(error);
    }
    this.pending.clear();
  }
}

/**
 * Schedule a request timeout, or return null when the call should wait
 * indefinitely for a response, process exit, or close().
 */
function createRequestTimeout(
  timeoutMs: number | null,
  onTimeout: () => void,
): NodeJS.Timeout | null {
  if (timeoutMs == null || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return null;
  }
  return setTimeout(onTimeout, timeoutMs);
}
