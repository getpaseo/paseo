import { type ChildProcess, fork } from "node:child_process";
import pLimit from "p-limit";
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

export interface PluginCompilerDependencies {
  forkWorker?: typeof fork;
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

// Reuse the process during a build batch, then release TypeScript's heap.
// esbuild starts a native child. Terminating a worker thread closes its libuv
// loop before it can reap that child, leaving a zombie under the daemon PID.
export class PluginCompiler {
  private readonly queue = pLimit(1);
  private readonly forkWorker: typeof fork;
  private readonly compileTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private worker: CompilerProcess | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private stopping: Promise<unknown> = Promise.resolve();

  constructor(dependencies: PluginCompilerDependencies = {}) {
    this.forkWorker = dependencies.forkWorker ?? fork;
    this.compileTimeoutMs = dependencies.compileTimeoutMs ?? COMPILE_TIMEOUT_MS;
    this.stopTimeoutMs = dependencies.stopTimeoutMs ?? STOP_TIMEOUT_MS;
  }

  run<T extends CompilerTask>(
    task: T,
    onLog?: (data: Record<string, unknown>, message: string) => void,
    breaker?: CompileStallBreaker,
  ): Promise<TaskResult[T["kind"]]> {
    const execute = () => this.execute(task, onLog);
    return this.queue(() => (breaker ? breaker.guard(execute) : execute()));
  }

  private async execute<T extends CompilerTask>(
    task: T,
    onLog?: (data: Record<string, unknown>, message: string) => void,
  ): Promise<TaskResult[T["kind"]]> {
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

  private stopWorker(worker: CompilerProcess, options: { force?: boolean } = {}): void {
    if (this.worker !== worker) return;
    this.worker = null;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (options.force) {
      worker.child.unref();
      worker.child.channel?.unref();
      // A stalled process must not hold the compile queue open during cleanup.
      void terminateWithTreeKill(worker.child, {
        gracefulSignal: "SIGKILL",
        gracefulTimeoutMs: 200,
      });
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
      if (!exited) {
        worker.child.unref();
        worker.child.channel?.unref();
        void terminateWithTreeKill(worker.child, {
          gracefulSignal: "SIGKILL",
          gracefulTimeoutMs: 200,
        });
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async request<T extends CompilerTask>(
    worker: CompilerProcess,
    task: T,
    onLog?: (data: Record<string, unknown>, message: string) => void,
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
  onLog?: (data: Record<string, unknown>, message: string) => void,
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
