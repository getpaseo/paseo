import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { isSameProcessRunning, type ProcessIdentity } from "../../../../utils/process-birth.js";
import type { InputFifo } from "./input-fifo.js";
import type { OutputFileStream } from "./output-file-stream.js";

const EXIT_POLL_MS = 500;

let daemonExiting = false;
let exitGuardInstalled = false;

/**
 * Provider SDKs kill the processes they started from an `exit` listener of their own. That must
 * not reach a process meant to outlive this daemon, so the flag is set ahead of every listener.
 */
export function installDaemonExitGuard(): void {
  if (exitGuardInstalled) return;
  exitGuardInstalled = true;
  process.prependListener("exit", () => {
    daemonExiting = true;
  });
}

export interface SurvivingChildProcessOptions {
  command: string;
  args: readonly string[];
  stdin: InputFifo;
  stdout: OutputFileStream;
  stderr: OutputFileStream;
  signal?: AbortSignal;
  /** This daemon wants the process to end. */
  onKill: () => void;
  onClosed: () => void;
}

/**
 * An agent process whose standard streams are files, so it neither notices nor needs the daemon.
 * It behaves like the `ChildProcess` of a piped child, with one difference: ending `stdin`
 * terminates the process, because it can never read an end of file.
 */
export class SurvivingChildProcess extends EventEmitter {
  readonly stdin: InputFifo;
  readonly stdout: OutputFileStream;
  readonly stderr: OutputFileStream;
  readonly stdio: [InputFifo, OutputFileStream, OutputFileStream, null, null];
  readonly connected = false;
  readonly spawnfile: string;
  readonly spawnargs: string[];
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  private child: ChildProcess | null = null;
  private exitPoll: ReturnType<typeof setInterval> | null = null;
  private settled = false;
  private openOutputs = 2;

  constructor(private readonly options: SurvivingChildProcessOptions) {
    super();
    this.spawnfile = options.command;
    this.spawnargs = [options.command, ...options.args];
    this.stdin = options.stdin;
    this.stdout = options.stdout;
    this.stderr = options.stderr;
    this.stdio = [this.stdin, this.stdout, this.stderr, null, null];
    for (const output of [this.stdout, this.stderr]) {
      output.once("close", () => {
        this.openOutputs -= 1;
        this.closeWhenDrained();
      });
    }
  }

  /** Follow a process this daemon spawned. */
  adopt(child: ChildProcess): void {
    this.child = child;
    this.pid = child.pid;
    child.on("spawn", () => this.emit("spawn"));
    child.on("error", (error) => {
      this.emit("error", error);
      if (child.pid === undefined) this.settle();
    });
    child.once("exit", (code, signal) => {
      this.exitCode = code;
      this.signalCode = signal;
      this.exit();
    });
  }

  /** Follow a process an earlier daemon spawned. How it exits cannot be known. */
  attach(process: ProcessIdentity): void {
    this.pid = process.pid;
    this.exitPoll = setInterval(() => {
      void isSameProcessRunning(process).then((running) => {
        if (!running) this.exit();
        return undefined;
      });
    }, EXIT_POLL_MS);
    this.options.signal?.addEventListener("abort", this.onAbort, { once: true });
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    if (daemonExiting || this.settled || this.pid === undefined) return false;
    if (signal !== 0) {
      this.options.onKill();
      this.killed = true;
    }
    if (this.child) return this.child.kill(signal);
    try {
      process.kill(this.pid, signal);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  }

  ref(): this {
    this.setRefed(true);
    return this;
  }

  unref(): this {
    this.setRefed(false);
    return this;
  }

  send(): boolean {
    return false;
  }

  disconnect(): void {
    // The process has no IPC channel.
  }

  [Symbol.dispose](): void {
    this.kill();
  }

  asChildProcess(): ChildProcessWithoutNullStreams {
    return this as unknown as ChildProcessWithoutNullStreams;
  }

  private readonly onAbort = (): void => {
    this.kill("SIGTERM");
  };

  private setRefed(refed: boolean): void {
    if (refed) {
      this.child?.ref();
      this.exitPoll?.ref?.();
    } else {
      this.child?.unref();
      this.exitPoll?.unref?.();
    }
    this.stdout.setRefed(refed);
    this.stderr.setRefed(refed);
  }

  private exit(): void {
    if (this.settled) return;
    this.settled = true;
    this.emit("exit", this.exitCode, this.signalCode);
    this.settle();
  }

  private settle(): void {
    this.settled = true;
    if (this.exitPoll) clearInterval(this.exitPoll);
    this.exitPoll = null;
    this.options.signal?.removeEventListener("abort", this.onAbort);
    this.stdin.destroy();
    for (const output of [this.stdout, this.stderr]) {
      output.finish();
      // A stream nobody reads would otherwise never end, as `child_process` also guards against.
      if (output.readableFlowing === null && output.listenerCount("readable") === 0) {
        output.resume();
      }
    }
  }

  private closeWhenDrained(): void {
    if (this.openOutputs > 0 || !this.settled) return;
    this.options.onClosed();
    this.emit("close", this.exitCode, this.signalCode);
  }
}
