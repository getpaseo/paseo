import { AsyncLocalStorage } from "node:async_hooks";
import type { Logger } from "pino";
import type { ProcessEnvRecord } from "../server/paseo-env.js";
import {
  GitCommandRuntimeMetricsWindow,
  type GitCommandRuntimeMetricsSnapshot,
} from "./git-command-runtime-metrics.js";
import {
  settleGitCommandTrace,
  spawnGitCommandTrace,
  startGitCommandTrace,
  submitGitCommandTrace,
} from "./git-command-trace.js";
import {
  DEFAULT_GIT_LAUNCH_CONFIG_ENTRIES,
  toGitConfigArgs,
  readRepositoryRootGitDir,
  readSafeBareRepositorySupport,
  resolveGitDiscovery,
} from "./git-repository-discovery.js";
import { spawnProcess } from "./spawn.js";
import { terminateWithTreeKill, type ProcessTerminator } from "./tree-kill.js";
import {
  GitProcessScheduler,
  type GitProcessPriority,
  resolveGitProcessPolicy,
  type GitProcessPolicy,
} from "./git-process-scheduler.js";
import { sharedSuspendGapDetector } from "./suspend-gap-detector.js";

const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 20 * 1024 * 1024; // 20MB
const DEFAULT_STDERR_LIMIT = 2048;

let gitProcessScheduler = new GitProcessScheduler(resolveGitProcessPolicy({ env: process.env }));
let gitRuntimeMetrics = createGitCommandRuntimeMetricsWindow(gitProcessScheduler.policy);
const gitCommandPriority = new AsyncLocalStorage<GitProcessPriority>();

export function runWithGitCommandPriority<T>(priority: GitProcessPriority, operation: () => T): T {
  return gitCommandPriority.run(priority, operation);
}

function createGitCommandRuntimeMetricsWindow(policy: GitProcessPolicy) {
  return new GitCommandRuntimeMetricsWindow({
    concurrencyLimit: policy.maxProcessConcurrency,
    maxProcessesPerSecond: policy.maxProcessesPerSecond,
  });
}

export function configureGitProcessPolicy(policy: GitProcessPolicy): void {
  gitProcessScheduler = new GitProcessScheduler(policy);
  gitRuntimeMetrics = createGitCommandRuntimeMetricsWindow(policy);
}

export interface GitCommandOptions {
  cwd: string;
  input?: string | Buffer;
  env?: ProcessEnvRecord;
  envOverlay?: ProcessEnvRecord;
  logger?: Pick<Logger, "trace">;
  timeout?: number;
  maxOutputBytes?: number;
  /** Raise it when a caller reads stderr as data. The default keeps only a diagnostic preview. */
  maxStderrBytes?: number;
  acceptExitCodes?: number[];
  /** Aborting it before the process spawns rejects the command. A running process is left alone. */
  signal?: AbortSignal;
}

export interface GitCommandResult<Output = string> {
  stdout: Output;
  stderr: string;
  truncated: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

/** Git ran and exited with a code the caller did not accept. */
export class GitCommandError extends Error {
  readonly stdout: string;
  readonly stderr: string;

  constructor(message: string, printed: { stdout: string; stderr: string }) {
    super(message);
    this.name = "GitCommandError";
    this.stdout = printed.stdout;
    this.stderr = printed.stderr;
  }
}

export type RunGitCommand = (
  args: string[],
  options: GitCommandOptions,
) => Promise<GitCommandResult>;

export interface GitCommandRunnerOptions {
  /** Overrides the ambient `runWithGitCommandPriority` lane for every command this runner starts. */
  priority?: GitProcessPriority;
  terminate?: ProcessTerminator;
}

export function createRunGitCommand(
  provenance: string,
  runnerOptions: GitCommandRunnerOptions = {},
): RunGitCommand {
  return (args, options) =>
    executeGitCommand(args, options, decodeUtf8, {
      provenance,
      priority: runnerOptions.priority,
      terminate: runnerOptions.terminate,
    });
}

export interface GitCommandMetric {
  args: string[];
  cwd: string;
  startedAtMs: number;
  durationMs: number;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  success: boolean;
}

export interface GitCommandMetricsSnapshot {
  commands: GitCommandMetric[];
  submissions: GitCommandSubmissionMetric[];
  submitted: number;
  started: number;
  completed: number;
  active: number;
  pending: number;
  total: number;
  failed: number;
  maxConcurrent: number;
}

export interface GitCommandSubmissionMetric {
  args: string[];
  cwd: string;
  priority: GitProcessPriority;
  provenance: string;
}

interface GitCommandMetricsState {
  commands: GitCommandMetric[];
  submissions: GitCommandSubmissionMetric[];
  submitted: number;
  started: number;
  completed: number;
  active: number;
  maxConcurrent: number;
  lastSubmittedAtMs: number;
}

let gitCommandMetricsState: GitCommandMetricsState | null = null;

export function startGitCommandMetrics(): void {
  gitCommandMetricsState = {
    commands: [],
    submissions: [],
    submitted: 0,
    started: 0,
    completed: 0,
    active: 0,
    maxConcurrent: 0,
    lastSubmittedAtMs: Date.now(),
  };
}

export function stopGitCommandMetrics(): GitCommandMetricsSnapshot {
  const state = gitCommandMetricsState;
  if (!state) {
    return {
      commands: [],
      submissions: [],
      submitted: 0,
      started: 0,
      completed: 0,
      active: 0,
      pending: 0,
      total: 0,
      failed: 0,
      maxConcurrent: 0,
    };
  }
  const unfinished = state.submitted - state.completed;
  if (unfinished > 0) {
    throw new Error(
      `Cannot stop Git command metrics while ${unfinished} submitted commands are unfinished`,
    );
  }
  gitCommandMetricsState = null;
  return snapshotGitCommandMetricsState(state);
}

export function getGitCommandMetrics(): GitCommandMetricsSnapshot {
  const state = gitCommandMetricsState;
  if (!state) {
    return stopGitCommandMetrics();
  }
  return snapshotGitCommandMetricsState(state);
}

export async function waitForGitCommandMetricsIdle(options: {
  quietMs: number;
  timeoutMs: number;
}): Promise<void> {
  const startedAtMs = Date.now();
  while (true) {
    const state = gitCommandMetricsState;
    if (!state) {
      throw new Error("Git command metrics are not running");
    }
    const isComplete = state.completed === state.submitted;
    const hasBeenQuiet = Date.now() - state.lastSubmittedAtMs >= options.quietMs;
    if (isComplete && hasBeenQuiet) {
      return;
    }
    if (Date.now() - startedAtMs >= options.timeoutMs) {
      const unfinished = state.submitted - state.completed;
      throw new Error(
        `Timed out waiting for Git command metrics to become idle (${unfinished} unfinished)`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function snapshotGitCommandMetricsState(state: GitCommandMetricsState): GitCommandMetricsSnapshot {
  return {
    commands: [...state.commands],
    submissions: state.submissions.map((submission) => ({
      ...submission,
      args: [...submission.args],
    })),
    submitted: state.submitted,
    started: state.started,
    completed: state.completed,
    active: state.active,
    pending: state.submitted - state.started,
    total: state.commands.length,
    failed: state.commands.filter((command) => !command.success).length,
    maxConcurrent: state.maxConcurrent,
  };
}

export function snapshotGitCommandRuntimeMetrics(): GitCommandRuntimeMetricsSnapshot {
  return gitRuntimeMetrics.snapshotAndReset({
    active: gitProcessScheduler.activeCount,
    pending: gitProcessScheduler.pendingCount,
  });
}

function submitGitCommandMetric(
  args: string[],
  cwd: string,
  priority: GitProcessPriority,
  provenance = "unattributed",
): GitCommandMetricsState | null {
  const state = gitCommandMetricsState;
  if (!state) {
    return null;
  }
  state.submissions.push({ args: [...args], cwd, priority, provenance });
  state.submitted += 1;
  state.lastSubmittedAtMs = Date.now();
  return state;
}

function beginGitCommandMetric(state: GitCommandMetricsState | null): void {
  if (!state) {
    return;
  }
  state.started += 1;
  state.active += 1;
  state.maxConcurrent = Math.max(state.maxConcurrent, state.active);
}

function finishGitCommandMetric(
  state: GitCommandMetricsState | null,
  metric: GitCommandMetric,
): void {
  if (!state) {
    return;
  }
  state.active = Math.max(0, state.active - 1);
  state.completed += 1;
  state.commands.push(metric);
}

function mergeEnvOverlays(
  env: ProcessEnvRecord | undefined,
  envOverlay: ProcessEnvRecord | undefined,
): ProcessEnvRecord | undefined {
  if (!env) {
    return envOverlay;
  }
  if (!envOverlay) {
    return env;
  }
  return { ...env, ...envOverlay };
}

function getEnvOverlayKeys(envOverlay: ProcessEnvRecord | undefined): string[] {
  return Object.keys(envOverlay ?? {}).sort();
}

const HTTP_URL_PATTERN = /https?:\/\/[^\s"'<>]+/giu;

function redactSensitiveHttpUrl(value: string): string {
  const withoutUserInfo = value.replace(/^(https?:\/\/)[^/?#]*@/iu, "$1[REDACTED]@");
  return withoutUserInfo.replace(/\?[^#]*/u, "?[REDACTED]");
}

const redactGitCommandText = (value: string) =>
  value.replace(HTTP_URL_PATTERN, redactSensitiveHttpUrl);

function sanitizeGitProcessError(error: unknown): Error {
  const source = error instanceof Error ? error : new Error(String(error));
  const sanitized = new Error(redactGitCommandText(source.message));
  sanitized.name = redactGitCommandText(source.name);
  return sanitized;
}

function decodeUtf8(output: Buffer): string {
  return output.toString("utf8");
}

interface GitCommandSubmission {
  provenance?: string;
  priority?: GitProcessPriority;
  terminate?: ProcessTerminator;
}

/** Binary stdout preserves cat-file byte framing before text decoding. */
export function runGitCommandBytes(
  args: string[],
  options: GitCommandOptions,
): Promise<GitCommandResult<Buffer>> {
  return executeGitCommand(args, options, (output) => output, {});
}

function executeGitCommand<Output>(
  args: string[],
  options: GitCommandOptions,
  decode: (output: Buffer) => Output,
  submission: GitCommandSubmission,
): Promise<GitCommandResult<Output>> {
  const priority = submission.priority ?? gitCommandPriority.getStore() ?? "normal";
  // Read at submission: the scheduler may start the process from another async context.
  const repositoryRootGitDir = readRepositoryRootGitDir(options.cwd);
  const displayArgs = args.map(redactGitCommandText);
  const metricsState = submitGitCommandMetric(
    displayArgs,
    options.cwd,
    priority,
    submission.provenance,
  );
  const commandTrace = submitGitCommandTrace(displayArgs, options.cwd, {
    active: gitProcessScheduler.activeCount,
    pending: gitProcessScheduler.pendingCount,
  });
  const runtimeMetric = gitRuntimeMetrics.submit(getGitOperation(args), submission.provenance);
  const submittedMonotonicMs = performance.now();
  const spawnCommand = (launch: GitLaunch) => {
    let releaseProcessSlot!: () => void;
    const exited = new Promise<void>((resolve) => {
      releaseProcessSlot = resolve;
    });
    const resultPromise = new Promise<GitCommandResult<Output>>((resolve, reject) => {
      startGitCommandTrace(commandTrace, {
        active: gitProcessScheduler.activeCount,
        pending: gitProcessScheduler.pendingCount,
      });
      gitRuntimeMetrics.start(runtimeMetric);
      const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
      const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
      const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_STDERR_LIMIT;
      const acceptExitCodes = options.acceptExitCodes ?? [0];
      const command = formatGitCommand(displayArgs);
      const envOverlay = mergeEnvOverlays(
        mergeEnvOverlays(options.env, options.envOverlay),
        launch.envOverlay,
      );
      const startedAt = Date.now();
      beginGitCommandMetric(metricsState);
      const logger = typeof options.logger?.trace === "function" ? options.logger : undefined;
      const traceContext = logger
        ? {
            command: "git",
            args: displayArgs,
            cwd: options.cwd,
            timeout,
            maxOutputBytes,
            acceptExitCodes,
            envOverlayKeys: getEnvOverlayKeys(envOverlay),
          }
        : null;

      if (logger && traceContext) {
        logger.trace(traceContext, "Spawning git command");
      }

      let settled = false;
      let metricFinished = false;
      let processError: Error | null = null;
      let processExit: { exitCode: number | null; signal: NodeJS.Signals | null } | null = null;
      let timeoutError: Error | null = null;
      let truncated = false;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let timer: NodeJS.Timeout | undefined;
      let termination: Promise<unknown> | undefined;

      const settle = (callback: () => void) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        callback();
      };

      const finishMetricOnce = (
        metric: GitCommandMetric,
        timedOut = false,
        suspend?: { spannedSuspend: boolean; suspendGapMs: number },
      ) => {
        if (metricFinished) return;
        metricFinished = true;
        finishGitCommandMetric(metricsState, metric);
        gitRuntimeMetrics.finish(runtimeMetric, {
          success: metric.success,
          timedOut,
          ...(suspend?.spannedSuspend
            ? { spannedSuspend: true, suspendGapMs: suspend.suspendGapMs }
            : {}),
        });
      };

      const settleTimeoutTrace = (
        exitCode: number | null,
        signal: NodeJS.Signals | null,
        suspend?: { spannedSuspend: boolean; suspendGapMs: number },
      ) => {
        settleGitCommandTrace(commandTrace, {
          outcome: "timed_out",
          exitCode,
          signal,
          ...(suspend?.spannedSuspend
            ? { spannedSuspend: true, suspendGapMs: suspend.suspendGapMs }
            : {}),
        });
      };

      const markProcessExited = (exitCode: number | null, signal: NodeJS.Signals | null) => {
        if (processExit) return;
        processExit = { exitCode, signal };
        const timedOut = timeoutError !== null;
        const suspend = sharedSuspendGapDetector.measureOverlap(
          submittedMonotonicMs,
          performance.now(),
        );
        finishMetricOnce(
          {
            args: displayArgs,
            cwd: options.cwd,
            startedAtMs: startedAt,
            durationMs: Date.now() - startedAt,
            exitCode,
            signal,
            success:
              !timedOut && !processError && (truncated || acceptExitCodes.includes(exitCode ?? -1)),
          },
          timedOut,
          suspend,
        );
        releaseProcessSlot();
        if (timedOut) {
          settleTimeoutTrace(exitCode, signal, suspend);
        }
      };

      const rejectSpawnFailure = (error: Error) => {
        processError = error;
        markProcessExited(null, null);
        const suspend = sharedSuspendGapDetector.measureOverlap(
          submittedMonotonicMs,
          performance.now(),
        );
        settleGitCommandTrace(commandTrace, {
          outcome: "spawn_error",
          exitCode: null,
          signal: null,
          ...(suspend.spannedSuspend
            ? { spannedSuspend: true, suspendGapMs: suspend.suspendGapMs }
            : {}),
        });
        settle(() => reject(processError));
      };

      if (options.signal?.aborted) {
        // The caller owns the cancellation reason and can use its identity to recognize it.
        const { reason } = options.signal;
        rejectSpawnFailure(reason instanceof Error ? reason : new Error(String(reason)));
        return;
      }

      let child: ReturnType<typeof spawnProcess>;
      try {
        child = spawnProcess("git", [...launch.configArgs, ...args], {
          cwd: options.cwd,
          envOverlay,
          shell: false,
          detached: process.platform !== "win32",
          stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        });
        spawnGitCommandTrace(commandTrace, child.pid);
        if (commandTrace && child.pid === undefined) {
          // A proxied child can close before a promise continuation runs, so listen for spawn.
          child.once("spawn", () => spawnGitCommandTrace(commandTrace, child.pid));
        }
      } catch (error) {
        rejectSpawnFailure(sanitizeGitProcessError(error));
        return;
      }

      const stdout = child.stdout;
      const stderr = child.stderr;
      if (!stdout || !stderr) {
        child.kill("SIGKILL");
        rejectSpawnFailure(new Error("Git process did not expose piped stdout and stderr"));
        return;
      }

      const terminate = () => {
        return (termination ??= (submission.terminate ?? terminateWithTreeKill)(child, {
          gracefulSignal: "SIGKILL",
          forceSignal: "SIGKILL",
          gracefulTimeoutMs: 0,
          forceTimeoutMs: 5_000,
          ownsProcessGroup: process.platform !== "win32",
          processGroupOnly: process.platform !== "win32",
        }));
      };

      timer = setTimeout(() => {
        timeoutError = new Error(`Git command timed out after ${timeout}ms: ${command}`);
        void terminate().finally(() => settle(() => reject(timeoutError)));
        if (processExit) {
          settleTimeoutTrace(processExit.exitCode, processExit.signal);
        }
      }, timeout);

      stdout.on("data", (chunk: Buffer | string) => {
        if (settled || truncated) return;

        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remainingBytes = maxOutputBytes - stdoutBytes;

        if (remainingBytes <= 0) {
          truncated = true;
          void terminate();
          return;
        }

        if (buffer.length > remainingBytes) {
          stdoutChunks.push(buffer.subarray(0, remainingBytes));
          stdoutBytes += remainingBytes;
          truncated = true;
          void terminate();
          return;
        }

        stdoutChunks.push(buffer);
        stdoutBytes += buffer.length;
      });

      stderr.on("data", (chunk: Buffer | string) => {
        if (settled || stderrBytes >= maxStderrBytes) return;

        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const remainingBytes = maxStderrBytes - stderrBytes;

        if (buffer.length > remainingBytes) {
          stderrChunks.push(buffer.subarray(0, remainingBytes));
          stderrBytes += remainingBytes;
          return;
        }

        stderrChunks.push(buffer);
        stderrBytes += buffer.length;
      });

      child.on("error", (error) => {
        processError = sanitizeGitProcessError(error);
        if (logger && traceContext) {
          logger.trace(
            {
              ...traceContext,
              err: processError,
              durationMs: Date.now() - startedAt,
            },
            "Git command process error",
          );
        }
      });

      if (options.input !== undefined) {
        child.stdin!.on("error", (error: NodeJS.ErrnoException) => {
          // A command may close stdin when it exits or reaches the output limit.
          if (error.code !== "EPIPE") {
            processError = error;
            void terminate();
          }
        });
        child.stdin!.end(options.input);
      }

      child.on("exit", markProcessExited);

      child.on("close", async (exitCode, signal) => {
        if (timer) clearTimeout(timer);
        if (termination) await termination;
        markProcessExited(exitCode, signal);
        const result: GitCommandResult<Output> = {
          stdout: decode(Buffer.concat(stdoutChunks)),
          stderr: redactGitCommandText(Buffer.concat(stderrChunks).toString("utf8")),
          truncated,
          exitCode,
          signal,
        };
        const suspend = sharedSuspendGapDetector.measureOverlap(
          submittedMonotonicMs,
          performance.now(),
        );
        if (logger && traceContext) {
          logger.trace(
            {
              ...traceContext,
              durationMs: Date.now() - startedAt,
              exitCode,
              signal,
              truncated,
              stdoutBytes,
              stderrBytes,
              ...(suspend.spannedSuspend
                ? { spannedSuspend: true, suspendGapMs: suspend.suspendGapMs }
                : {}),
            },
            "Git command closed",
          );
        }

        if (timeoutError) {
          return;
        }

        if (processError) {
          settleGitCommandTrace(commandTrace, {
            outcome: "spawn_error",
            exitCode,
            signal,
            ...(suspend.spannedSuspend
              ? { spannedSuspend: true, suspendGapMs: suspend.suspendGapMs }
              : {}),
          });
          settle(() => reject(processError));
          return;
        }

        settleGitCommandTrace(commandTrace, {
          outcome: "closed",
          exitCode,
          signal,
          truncated,
          ...(suspend.spannedSuspend
            ? { spannedSuspend: true, suspendGapMs: suspend.suspendGapMs }
            : {}),
        });

        if (!truncated && !acceptExitCodes.includes(exitCode ?? -1)) {
          const stderrPreview =
            result.stderr.slice(0, DEFAULT_STDERR_LIMIT).trim() || "(no stderr)";
          const truncationNote = result.truncated ? " (stdout truncated)" : "";

          settle(() =>
            reject(
              new GitCommandError(
                `Git command failed: ${command}${truncationNote} (exit code: ${String(exitCode)}, signal: ${signal ?? "none"})\n${stderrPreview}`,
                { stdout: String(result.stdout), stderr: result.stderr },
              ),
            ),
          );
          return;
        }

        settle(() => resolve(result));
      });
    });
    return { result: resultPromise, exited };
  };
  // The process slot stays held through the launch lookup because `exited`
  // settles only after the spawned process exits. `resolveGitLaunch` never rejects.
  const startCommand = () => {
    const spawned = resolveGitLaunch(options, repositoryRootGitDir).then(spawnCommand);
    return {
      result: spawned.then((scheduled) => scheduled.result),
      exited: spawned.then((scheduled) => scheduled.exited),
    };
  };
  const promise = gitProcessScheduler.run(startCommand, { priority });
  gitRuntimeMetrics.observeLimiter(
    gitProcessScheduler.activeCount,
    gitProcessScheduler.pendingCount,
  );
  return promise;
}

interface GitLaunch {
  configArgs: string[];
  envOverlay: ProcessEnvRecord;
}

// `core.quotepath=false` makes git emit raw UTF-8 paths instead of
// octal-escaping non-ASCII bytes (e.g. `测试文件.txt` vs `"\346\265\213..."`).
// `core.fsmonitor=false` prevents repository config from launching a command.
async function resolveGitLaunch(
  options: GitCommandOptions,
  repositoryRootGitDir: string | null,
): Promise<GitLaunch> {
  const discovery = await resolveGitDiscovery({
    cwd: options.cwd,
    repositoryRootGitDir,
    gitDirSet: Boolean(options.envOverlay?.GIT_DIR ?? options.env?.GIT_DIR ?? process.env.GIT_DIR),
    safeBareRepositorySupported: await readSafeBareRepositorySupport(),
  });
  return {
    configArgs: [...toGitConfigArgs(DEFAULT_GIT_LAUNCH_CONFIG_ENTRIES), ...discovery.configArgs],
    envOverlay: discovery.envOverlay,
  };
}

export const runGitCommand: RunGitCommand = (args, options) =>
  executeGitCommand(args, options, decodeUtf8, {});

export function runGitWithLiteralPaths(
  args: string[],
  paths: readonly string[],
  options: GitCommandOptions,
): Promise<GitCommandResult> {
  // Inherited literal mode would treat the prefix as part of the filename.
  return runGitCommand([...args, "--", ...paths.map((path) => `:(literal)${path}`)], {
    ...options,
    envOverlay: { ...options.envOverlay, GIT_LITERAL_PATHSPECS: undefined },
  });
}

function formatGitCommand(args: string[]): string {
  return ["git", ...args].join(" ");
}

function getGitOperation(args: string[]): string {
  return args[0] === "-c" ? (args[2] ?? "unknown") : (args[0] ?? "unknown");
}
