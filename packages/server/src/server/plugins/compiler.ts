import { type ChildProcess, fork } from "node:child_process";
import pLimit, { type LimitFunction } from "p-limit";
import { ZodError } from "zod";
import { terminateWithTreeKill } from "../../utils/tree-kill.js";
import type * as build from "./compiler-build.js";
import type { PluginManifest } from "./manifest.js";
import type { CompilerReply } from "./compiler-worker.js";

export {
  SERVER_HOST_MODULES,
  resolveExistingAsarUnpackedEsbuildBinary,
  unpackedEsbuildBinaryFromPackageDir,
} from "./compiler-esbuild.js";

export type CompilerTask =
  | { kind: "entries"; entries: Parameters<typeof build.compilePlugin>[0] }
  | { kind: "directory"; directory: string; version: string; builtinId?: string }
  | {
      kind: "prepare";
      directory: string;
      commands: PluginManifest["build"];
      environment: NodeJS.ProcessEnv;
    };

interface TaskResult {
  entries: Awaited<ReturnType<typeof build.compilePlugin>>;
  directory: Awaited<ReturnType<typeof build.compileDirectoryPlugin>>;
  prepare: void;
}

const IDLE_TIMEOUT_MS = 1_000;
const COMPILE_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 5_000;
const MAX_CONSECUTIVE_COMPILE_TIMEOUTS = 2;
// Each worker holds a TypeScript heap and daemons run under a memory cap: do not scale with CPUs.
const DEFAULT_POOL_SIZE = 2;

export class PluginCompileTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs = COMPILE_TIMEOUT_MS) {
    super(`Plugin compilation timed out after ${timeoutMs / 1_000} seconds`);
    this.name = "PluginCompileTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export class PluginCompileSkippedError extends Error {
  constructor() {
    super(
      `Plugin skipped after ${MAX_CONSECUTIVE_COMPILE_TIMEOUTS} consecutive plugin compilation timeouts`,
    );
    this.name = "PluginCompileSkippedError";
  }
}

/** Stops a batch of compiles once the shared compiler has stalled. */
export class CompileStallBreaker {
  constructor(
    private readonly timeouts = { consecutive: 0 },
    private readonly skipsWhenStalled = true,
  ) {}

  // Required plugins must always be attempted; their outcomes still count for everyone else.
  neverSkipping(): CompileStallBreaker {
    return new CompileStallBreaker(this.timeouts, false);
  }

  get skipsCompiles(): boolean {
    return this.skipsWhenStalled && this.timeouts.consecutive >= MAX_CONSECUTIVE_COMPILE_TIMEOUTS;
  }

  // Call inside the compile queue: compiles queued before the stall was known must see it.
  async guard<T>(compile: () => Promise<T>): Promise<T> {
    if (this.skipsCompiles) throw new PluginCompileSkippedError();
    try {
      const result = await compile();
      this.timeouts.consecutive = 0;
      return result;
    } catch (error) {
      this.timeouts.consecutive =
        error instanceof PluginCompileTimeoutError ? this.timeouts.consecutive + 1 : 0;
      throw error;
    }
  }
}

export interface PluginCompilerOptions {
  forkWorker?: typeof fork;
  poolSize?: number;
  compileTimeoutMs?: number;
  stopTimeoutMs?: number;
}
const source = import.meta.url.endsWith(".ts");
const workerUrl = new URL(
  source ? "./compiler-worker.ts" : "./compiler-worker.js",
  import.meta.url,
);
const workerExecArgv = source
  ? [
      "--experimental-strip-types",
      "--import",
      `data:text/javascript,${encodeURIComponent(
        [
          'import { register } from "node:module";',
          'import { pathToFileURL } from "node:url";',
          `register(${JSON.stringify(new URL("../../terminal/terminal-ts-loader.mjs", import.meta.url).href)}, pathToFileURL("./"));`,
        ].join(" "),
      )}`,
    ]
  : [];

interface CompilerProcess {
  child: ChildProcess;
  exited: Promise<void>;
}

type CompilerLog = (data: Record<string, unknown>, message: string) => void;

export class PluginCompiler {
  private readonly limit: LimitFunction;
  private readonly slots: CompilerSlot[];
  /** Last released first, so tasks that do not overlap keep reusing one warm worker. */
  private readonly freeSlots: CompilerSlot[];
  private readonly accepted = new Set<Promise<unknown>>();

  constructor(options: PluginCompilerOptions = {}) {
    const poolSize = options.poolSize ?? DEFAULT_POOL_SIZE;
    this.limit = pLimit(poolSize);
    this.slots = Array.from(
      { length: poolSize },
      () =>
        new CompilerSlot({
          forkWorker: options.forkWorker ?? fork,
          compileTimeoutMs: options.compileTimeoutMs ?? COMPILE_TIMEOUT_MS,
          stopTimeoutMs: options.stopTimeoutMs ?? STOP_TIMEOUT_MS,
        }),
    );
    this.freeSlots = [...this.slots];
  }

  run<T extends CompilerTask>(
    task: T,
    onLog?: CompilerLog,
    breaker?: CompileStallBreaker,
  ): Promise<TaskResult[T["kind"]]> {
    const result = this.limit(() => {
      const execute = async () => {
        const slot = this.freeSlots.pop()!;
        try {
          return await slot.run(task, onLog);
        } finally {
          this.freeSlots.push(slot);
        }
      };
      return breaker ? breaker.guard(execute) : execute();
    });
    this.accepted.add(result);
    const forget = () => this.accepted.delete(result);
    void result.then(forget, forget);
    return result;
  }

  /** Finishes the tasks already accepted, then waits for every worker to exit. */
  async close(): Promise<void> {
    await Promise.allSettled(this.accepted);
    await Promise.all(this.slots.map((slot) => slot.close()));
  }
}

// One worker process and its lifetime. It is reused during a build batch, then released to free
// TypeScript's heap. esbuild starts a native child. Terminating a worker thread closes its libuv
// loop before it can reap that child, leaving a zombie under the daemon PID.
class CompilerSlot {
  private worker: CompilerProcess | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private stopping: Promise<unknown> = Promise.resolve();
  private readonly forceKilling = new Set<Promise<void>>();
  private readonly forkWorker: typeof fork;
  private readonly compileTimeoutMs: number;
  private readonly stopTimeoutMs: number;

  constructor(options: {
    forkWorker: typeof fork;
    compileTimeoutMs: number;
    stopTimeoutMs: number;
  }) {
    this.forkWorker = options.forkWorker;
    this.compileTimeoutMs = options.compileTimeoutMs;
    this.stopTimeoutMs = options.stopTimeoutMs;
  }

  async run<T extends CompilerTask>(task: T, onLog?: CompilerLog): Promise<TaskResult[T["kind"]]> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    await this.stopping;
    const worker = this.worker ?? this.startWorker();
    worker.child.ref();
    worker.child.channel?.ref();
    try {
      return await this.request<T>(worker, task, onLog);
    } finally {
      if (this.worker === worker) {
        worker.child.unref();
        worker.child.channel?.unref();
        this.idleTimer = setTimeout(() => this.stopWorker(worker), IDLE_TIMEOUT_MS);
        this.idleTimer.unref();
      } else {
        await this.stopping;
      }
    }
  }

  async close(): Promise<void> {
    if (this.worker) {
      // The caller is waiting for the exit, so the event loop has to stay alive for it.
      this.worker.child.ref();
      this.stopWorker(this.worker);
    }
    await this.stopping;
    await Promise.all(this.forceKilling);
  }

  private startWorker(): CompilerProcess {
    const child = this.forkWorker(workerUrl, [], {
      execArgv: workerExecArgv,
      serialization: "advanced",
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      windowsHide: true,
    });
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.on("error", () => {
        if (child.pid === undefined) resolve();
      });
    });
    const worker = { child, exited };
    this.worker = worker;
    child.once("disconnect", () => this.stopWorker(worker));
    void exited.then(() => this.stopWorker(worker));
    return worker;
  }

  private forceKill(worker: CompilerProcess): void {
    worker.child.unref();
    worker.child.channel?.unref();
    const killing = terminateWithTreeKill(worker.child, {
      gracefulSignal: "SIGKILL",
      gracefulTimeoutMs: 200,
    })
      .then(() => undefined)
      .finally(() => {
        this.forceKilling.delete(killing);
      });
    this.forceKilling.add(killing);
  }

  private stopWorker(worker: CompilerProcess, options: { force?: boolean } = {}): void {
    if (this.worker !== worker) return;
    this.worker = null;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (options.force) {
      // A stalled process must not hold the compile slot open during cleanup.
      this.forceKill(worker);
      return;
    }
    this.stopping = this.awaitWorkerStop(worker);
    // Close IPC so the compiler can finish any in-flight work and exit. Its
    // pipes close with it, ending esbuild's service.
    if (worker.child.connected) worker.child.disconnect();
  }

  private async awaitWorkerStop(worker: CompilerProcess): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const exited = await Promise.race([
        worker.exited.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), this.stopTimeoutMs);
          timer.unref();
        }),
      ]);
      if (!exited) this.forceKill(worker);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async request<T extends CompilerTask>(
    worker: CompilerProcess,
    task: T,
    onLog?: CompilerLog,
  ): Promise<TaskResult[T["kind"]]> {
    let onMessage: (reply: CompilerReply) => void;
    let onError: (error: Error) => void;
    let onExit: (code: number) => void;
    let onDisconnect: () => void;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const { child } = worker;
    try {
      return await new Promise<TaskResult[T["kind"]]>((resolve, reject) => {
        onError = reject;
        onExit = (code) => reject(new Error(`Plugin compiler worker exited (code ${code})`));
        onDisconnect = () => reject(new Error("Plugin compiler worker disconnected"));
        onMessage = (reply) => {
          if (reply.kind === "log") {
            onLog?.(reply.data, reply.message);
          } else if (reply.kind === "result") {
            resolve(reply.value as TaskResult[T["kind"]]);
          } else {
            const error = reply.issues ? new ZodError(reply.issues) : reply.error;
            Object.assign(error, reply.properties);
            if (reply.errors) Object.assign(error, { errors: reply.errors });
            if (reply.warnings) Object.assign(error, { warnings: reply.warnings });
            reject(error);
          }
        };
        child.on("error", onError);
        child.on("exit", onExit);
        child.on("disconnect", onDisconnect);
        child.on("message", onMessage);
        if (task.kind !== "prepare") {
          deadline = setTimeout(() => {
            reject(new PluginCompileTimeoutError(this.compileTimeoutMs));
            this.stopWorker(worker, { force: true });
          }, this.compileTimeoutMs);
        }
        child.send(task, (error) => {
          if (!error) return;
          this.stopWorker(worker);
          reject(error);
        });
      });
    } finally {
      clearTimeout(deadline);
      child.off("message", onMessage!);
      child.off("error", onError!);
      child.off("exit", onExit!);
      child.off("disconnect", onDisconnect!);
    }
  }
}

const compiler = new PluginCompiler();

export function runCompilerTask<T extends CompilerTask>(
  task: T,
  onLog?: CompilerLog,
  breaker?: CompileStallBreaker,
): Promise<TaskResult[T["kind"]]> {
  return compiler.run(task, onLog, breaker);
}

export function compilePlugin(entries: Parameters<typeof build.compilePlugin>[0]) {
  return runCompilerTask({ kind: "entries", entries });
}

export function compileDirectoryPlugin(
  directory: string,
  version: string,
  builtinId?: string,
  breaker?: CompileStallBreaker,
) {
  return runCompilerTask({ kind: "directory", directory, version, builtinId }, undefined, breaker);
}
