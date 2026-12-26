import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import type net from "node:net";
import type { Readable, Writable } from "node:stream";
import { DeferredReadable, DeferredWritable } from "./deferred-streams.js";
import type { ProxiedStdioTuple, StdioFd } from "./protocol.js";

export interface ProxiedChildProcessOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly stdio: ProxiedStdioTuple;
  readonly detached: boolean;
  readonly killSignal: NodeJS.Signals | number;
  readonly timeout?: number;
  readonly signal?: AbortSignal;
  readonly onRefChange: () => void;
  readonly onSettled: () => void;
}

function resolveFailureCloseCode(
  closeCode: number | null | undefined,
  error: NodeJS.ErrnoException,
): number | null {
  if (closeCode !== undefined) {
    return closeCode;
  }
  if (typeof error.errno === "number") {
    return error.errno;
  }
  return -1;
}

export function createAbortError(reason?: unknown): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error("The operation was aborted");
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  if (reason !== undefined) {
    (error as Error & { cause?: unknown }).cause = reason;
  }
  return error;
}

export function killProcessTarget(
  pid: number,
  detached: boolean,
  signal: NodeJS.Signals | number,
): boolean {
  let signaled = false;
  if (detached) {
    try {
      process.kill(-pid, signal);
      signaled = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ESRCH") {
        throw error;
      }
    }
  }
  if (!signaled) {
    try {
      process.kill(pid, signal);
      signaled = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ESRCH") {
        throw error;
      }
    }
  }
  return signaled;
}

export class ProxiedChildProcess extends EventEmitter {
  readonly stdin: DeferredWritable | null;
  readonly stdout: DeferredReadable | null;
  readonly stderr: DeferredReadable | null;
  readonly stdio: [Writable | null, Readable | null, Readable | null, null, null];
  readonly connected = false;
  readonly spawnfile: string;
  readonly spawnargs: string[];
  readonly detached: boolean;

  pid: number | undefined = undefined;
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  private readonly expectedPipeFds: readonly StdioFd[];
  private readonly pendingAttachFds = new Set<StdioFd>();
  private readonly stagedSockets = new Map<StdioFd, net.Socket>();
  private openOutputStreams = 0;
  private hasEmittedSpawn = false;
  private hasExited = false;
  private hasClosed = false;
  private hasFailed = false;
  private pendingExit: {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  } | null = null;
  private pendingKill: NodeJS.Signals | number | null = null;
  private refed = true;
  private timeoutHandle: NodeJS.Timeout | null = null;
  private abortCleanup: (() => void) | null = null;
  private readonly killSignal: NodeJS.Signals | number;
  private readonly onRefChange: () => void;
  private readonly onSettled: () => void;

  constructor(options: ProxiedChildProcessOptions) {
    super();
    this.spawnfile = options.command;
    this.spawnargs = [options.command, ...options.args];
    this.detached = options.detached;
    this.killSignal = options.killSignal;
    this.onRefChange = options.onRefChange;
    this.onSettled = options.onSettled;

    this.stdin = options.stdio[0] === "pipe" ? new DeferredWritable() : null;
    this.stdout = options.stdio[1] === "pipe" ? new DeferredReadable() : null;
    this.stderr = options.stdio[2] === "pipe" ? new DeferredReadable() : null;
    this.stdio = [this.stdin, this.stdout, this.stderr, null, null];

    const expected: StdioFd[] = [];
    for (const fd of [0, 1, 2] as const) {
      if (options.stdio[fd] === "pipe") {
        expected.push(fd);
        this.pendingAttachFds.add(fd);
      }
    }
    this.expectedPipeFds = expected;

    const trackReadable = (stream: DeferredReadable | null): void => {
      if (!stream) {
        return;
      }
      this.openOutputStreams += 1;
      stream.once("close", () => {
        this.openOutputStreams = Math.max(0, this.openOutputStreams - 1);
        this.maybeEmitClose();
      });
    };
    trackReadable(this.stdout);
    trackReadable(this.stderr);

    if (options.timeout !== undefined && options.timeout > 0) {
      this.timeoutHandle = setTimeout(() => {
        this.timeoutHandle = null;
        if (this.pid !== undefined && this.detached) {
          killProcessTarget(this.pid, true, this.killSignal);
          this.killed = true;
        } else {
          this.kill(this.killSignal);
        }
      }, options.timeout);
      this.timeoutHandle.unref();
    }

    if (options.signal && !options.signal.aborted) {
      const abortSignal = options.signal;
      const onAbort = (): void => {
        this.abortCleanup = null;
        if (this.hasExited || this.hasClosed || this.hasFailed) {
          return;
        }
        if (this.pid !== undefined && this.detached) {
          killProcessTarget(this.pid, true, this.killSignal);
          this.killed = true;
        } else {
          this.kill(this.killSignal);
        }
        this.emit("error", createAbortError(abortSignal.reason));
      };
      abortSignal.addEventListener("abort", onAbort, { once: true });
      this.abortCleanup = () => abortSignal.removeEventListener("abort", onAbort);
    }
  }

  get isRefed(): boolean {
    return this.refed;
  }

  get isActive(): boolean {
    return !this.hasClosed && !this.hasFailed;
  }

  get hasProcessExited(): boolean {
    return this.hasExited;
  }

  attachSocket(fd: StdioFd, socket: net.Socket): void {
    if (this.hasFailed || this.hasClosed || !this.pendingAttachFds.has(fd)) {
      socket.destroy();
      return;
    }

    socket.pause();
    if (!this.refed) {
      socket.unref();
    }
    // Absorb transient errors while staged until all stdio sockets and pid arrive.
    socket.on("error", this.onStagedSocketError);
    this.stagedSockets.set(fd, socket);
    this.pendingAttachFds.delete(fd);
    this.maybeEmitSpawn();
  }

  /**
   * Discards any partial sockets from a failed pre-spawn attempt so a retry can
   * attach fresh sockets without closing `stdin` or losing queued writes.
   */
  resetForRetry(): void {
    if (this.hasEmittedSpawn || this.hasFailed || this.hasClosed) {
      return;
    }
    this.destroyStagedSockets();
    this.pendingAttachFds.clear();
    for (const fd of this.expectedPipeFds) {
      this.pendingAttachFds.add(fd);
    }
  }

  handleSpawned(pid: number): void {
    if (this.hasFailed || this.hasClosed) {
      killProcessTarget(pid, this.detached, "SIGKILL");
      return;
    }

    this.pid = pid;
    if (this.pendingKill !== null) {
      const pendingSignal = this.pendingKill;
      this.pendingKill = null;
      killProcessTarget(pid, this.detached, pendingSignal);
    }

    this.maybeEmitSpawn();
  }

  handleExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.hasFailed || this.hasExited || this.hasClosed) {
      return;
    }
    if (!this.hasEmittedSpawn) {
      this.pendingExit = { code, signal };
      return;
    }
    this.deliverExit(code, signal);
  }

  failBeforeSpawn(
    error: NodeJS.ErrnoException,
    closeCode?: number | null,
    closeSignal?: NodeJS.Signals | null,
  ): void {
    if (this.hasFailed || this.hasClosed) {
      return;
    }

    this.hasFailed = true;
    this.hasClosed = true;
    this.clearLifecycleGuards();
    this.destroyStagedSockets();
    this.stdin?.closeSilently();
    this.stdout?.endSilently();
    this.stderr?.endSilently();
    this.onSettled();

    const resolvedCode = resolveFailureCloseCode(closeCode, error);
    const resolvedSignal = closeSignal ?? null;

    this.emit("error", error);
    this.emit("close", resolvedCode, resolvedSignal);
  }

  failAfterHelperCrash(error: NodeJS.ErrnoException): void {
    if (this.hasFailed || this.hasClosed) {
      return;
    }

    if (this.pid !== undefined) {
      killProcessTarget(this.pid, this.detached, "SIGKILL");
      this.killed = true;
    }

    this.hasFailed = true;
    this.hasClosed = true;
    this.clearLifecycleGuards();
    this.destroyStagedSockets();
    this.stdin?.closeSilently();
    this.stdout?.endSilently();
    this.stderr?.endSilently();
    this.onSettled();

    this.emit("error", error);
    this.emit("close", this.exitCode, this.signalCode ?? "SIGKILL");
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    if (this.hasExited || this.hasFailed || this.hasClosed) {
      return false;
    }

    if (this.pid === undefined) {
      this.killed = true;
      this.pendingKill = signal;
      return true;
    }

    try {
      process.kill(this.pid, signal);
      this.killed = true;
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") {
        return false;
      }
      throw error;
    }
  }

  ref(): this {
    if (!this.refed) {
      this.refed = true;
      for (const socket of this.stagedSockets.values()) {
        socket.ref();
      }
      this.stdin?.setRefed(true);
      this.stdout?.setRefed(true);
      this.stderr?.setRefed(true);
      this.onRefChange();
    }
    return this;
  }

  unref(): this {
    if (this.refed) {
      this.refed = false;
      for (const socket of this.stagedSockets.values()) {
        socket.unref();
      }
      this.stdin?.setRefed(false);
      this.stdout?.setRefed(false);
      this.stderr?.setRefed(false);
      this.onRefChange();
    }
    return this;
  }

  disconnect(): void {
    // Proxied children do not expose an IPC channel.
  }

  send(): boolean {
    return false;
  }

  [Symbol.dispose](): void {
    if (!this.killed) {
      this.kill();
    }
  }

  asChildProcess(): ChildProcess {
    return this as unknown as ChildProcess;
  }

  private readonly onStagedSocketError = (): void => {
    // Staged sockets are destroyed cleanly if the attempt fails or retries.
  };

  private destroyStagedSockets(): void {
    for (const socket of this.stagedSockets.values()) {
      socket.off("error", this.onStagedSocketError);
      socket.destroy();
    }
    this.stagedSockets.clear();
  }

  private attachStagedSockets(): void {
    const staged = Array.from(this.stagedSockets.entries());
    this.stagedSockets.clear();
    for (const [fd, socket] of staged) {
      socket.off("error", this.onStagedSocketError);
      if (fd === 0 && this.stdin) {
        this.stdin.attach(socket, this.refed);
      } else if (fd === 1 && this.stdout) {
        this.stdout.attach(socket, this.refed);
      } else if (fd === 2 && this.stderr) {
        this.stderr.attach(socket, this.refed);
      } else {
        socket.destroy();
      }
    }
  }

  private maybeEmitSpawn(): void {
    if (this.hasEmittedSpawn || this.hasFailed || this.hasClosed) {
      return;
    }
    if (this.pid === undefined || this.pendingAttachFds.size > 0) {
      return;
    }

    this.hasEmittedSpawn = true;
    this.attachStagedSockets();
    this.emit("spawn");
    this.stdout?.activate();
    this.stderr?.activate();

    if (this.pendingExit !== null) {
      const exit = this.pendingExit;
      this.pendingExit = null;
      this.deliverExit(exit.code, exit.signal);
    }
  }

  private deliverExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.hasExited = true;
    this.exitCode = code;
    this.signalCode = signal;
    this.clearLifecycleGuards();
    this.emit("exit", code, signal);

    this.stdin?.closeSilently();
    this.stdout?.flushIfUnconsumed();
    this.stderr?.flushIfUnconsumed();
    this.maybeEmitClose();
  }

  private maybeEmitClose(): void {
    if (this.hasClosed || !this.hasExited || this.openOutputStreams > 0) {
      return;
    }
    this.hasClosed = true;
    this.clearLifecycleGuards();
    this.onSettled();
    this.emit("close", this.exitCode, this.signalCode);
  }

  private clearLifecycleGuards(): void {
    if (this.timeoutHandle !== null) {
      clearTimeout(this.timeoutHandle);
      this.timeoutHandle = null;
    }
    if (this.abortCleanup !== null) {
      this.abortCleanup();
      this.abortCleanup = null;
    }
  }
}
