// Shell environment resolution adapted from VS Code
// https://github.com/microsoft/vscode/blob/main/src/vs/platform/shell/node/shellEnv.ts
// Licensed under the MIT License.

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import { basename } from "node:path";
import { stripLinuxDesktopRuntimeEnv } from "@getpaseo/server/process";
import defaultLog from "electron-log/main";

const DEFAULT_RESOLVE_TIMEOUT_MS = 30_000;
const TIMEOUT_ENV_KEY = "PASEO_SHELL_ENV_TIMEOUT_MS";
const STDERR_LOG_LIMIT = 2000;
const MAX_OUTPUT_LENGTH = 1024 * 1024;

type LoginShellEnvLogger = Pick<typeof defaultLog, "info" | "warn">;
type ShellEnvAttemptKind = "interactive" | "non-interactive";

interface LoginShellEnvDependencies {
  env?: NodeJS.ProcessEnv;
  logger?: LoginShellEnvLogger;
  platform?: NodeJS.Platform;
}

/** The one owner of the environment that the user's shell startup files set up. */
export interface LoginShellEnv {
  /** Begins the read and returns at once. There is nothing to read on Windows. */
  start(): void;
  /**
   * The environment to read `PATH`, `PASEO_HOME` and other user variables from, once the read has
   * finished. It is the inherited environment when the read failed or was never started, and
   * rejects when the read was cancelled.
   */
  whenReady(): Promise<NodeJS.ProcessEnv>;
  /** For quit: kills the shell and everything it started, and rejects everyone still waiting. */
  cancel(): void;
}

function truncateForLog(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > STDERR_LOG_LIMIT
    ? `${trimmed.slice(0, STDERR_LOG_LIMIT)}...(truncated)`
    : trimmed;
}

function pathEnv(env: NodeJS.ProcessEnv | Record<string, string>): string | null {
  return env.PATH ?? env.Path ?? null;
}

interface ShellEnvErrorDetails {
  reason: string;
  attemptKind?: ShellEnvAttemptKind;
  argv0?: string;
  shell?: string;
  shellArgs?: string[];
  status?: number | null;
  signal?: NodeJS.Signals | null;
  stdoutLength?: number;
  markerFound?: boolean;
  stderr?: string;
}

class ShellEnvError extends Error {
  constructor(
    message: string,
    readonly details: ShellEnvErrorDetails,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ShellEnvError";
  }
}

interface ShellEnvAttempt {
  kind: ShellEnvAttemptKind;
  argv0?: string;
  shellArgs: string[];
}

interface ShellEnvCommand {
  command: string;
  attempts: ShellEnvAttempt[];
}

interface ResolvedShellEnv {
  env: Record<string, string>;
  attemptKind: ShellEnvAttemptKind;
}

interface AttemptTimeoutInput {
  totalTimeoutMs: number;
  attemptsStartedAt: number;
  attempts: ShellEnvAttempt[];
  index: number;
}

interface ShellResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

interface RunShellInput {
  shell: string;
  args: string[];
  argv0?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal: AbortSignal;
}

interface ThrowIfShellFailedInput {
  result: ShellResult;
  regex: RegExp;
  shell: string;
  attempt: ShellEnvAttempt;
}

interface ShellEnvForAttemptInput {
  shellEnv: NodeJS.ProcessEnv;
  shell: string;
  command: string;
  regex: RegExp;
  attempt: ShellEnvAttempt;
  timeoutMs: number;
  signal: AbortSignal;
}

interface ShellAttemptErrorDetailsInput {
  error: unknown;
  shell: string;
  attempt: ShellEnvAttempt;
}

interface LogShellAttemptFailureInput {
  deps: Required<LoginShellEnvDependencies>;
  error: unknown;
  details: ShellEnvErrorDetails;
  durationMs: number;
  timeoutMs: number;
  willRetry: boolean;
}

interface RestoreElectronEnvInput {
  env: Record<string, string>;
  savedRunAsNode: string | undefined;
  savedNoAttach: string | undefined;
}

interface ResolveShellEnvInput {
  deps: Required<LoginShellEnvDependencies>;
  timeoutMs: number;
  signal: AbortSignal;
}

function timeoutMsFromEnv(env: NodeJS.ProcessEnv): number {
  const rawTimeoutMs = env[TIMEOUT_ENV_KEY];
  if (!rawTimeoutMs) return DEFAULT_RESOLVE_TIMEOUT_MS;

  const timeoutMs = Number.parseInt(rawTimeoutMs, 10);
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_RESOLVE_TIMEOUT_MS;
}

function timeoutMsForAttempt({
  totalTimeoutMs,
  attemptsStartedAt,
  attempts,
  index,
}: AttemptTimeoutInput): number | null {
  if (attempts.length === 1) return totalTimeoutMs;
  if (index === 0) return Math.max(1, Math.floor(totalTimeoutMs / 2));

  const remainingMs = totalTimeoutMs - (Date.now() - attemptsStartedAt);
  return remainingMs > 0 ? remainingMs : null;
}

function errorCode(error: unknown): string | null {
  return error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? null) : null;
}

function shellFailureReason(result: ShellResult): string {
  if (errorCode(result.error) === "ETIMEDOUT") return "timeout";
  return result.error ? "spawn-error" : "signal";
}

function throwIfShellFailed({ result, regex, shell, attempt }: ThrowIfShellFailedInput): void {
  if (result.error || result.signal) {
    throw new ShellEnvError(
      "login shell did not complete",
      {
        reason: shellFailureReason(result),
        attemptKind: attempt.kind,
        argv0: attempt.argv0,
        shell,
        shellArgs: attempt.shellArgs,
        status: result.status,
        signal: result.signal,
        stdoutLength: result.stdout.length,
        markerFound: regex.test(result.stdout),
        stderr: result.stderr,
      },
      { cause: result.error },
    );
  }
  if (result.status !== 0 && result.status !== null) {
    throw new ShellEnvError("login shell exited non-zero", {
      reason: "non-zero-exit",
      attemptKind: attempt.kind,
      argv0: attempt.argv0,
      shell,
      shellArgs: attempt.shellArgs,
      status: result.status,
      signal: result.signal,
      stdoutLength: result.stdout.length,
      markerFound: regex.test(result.stdout),
      stderr: result.stderr,
    });
  }
  if (!result.stdout) {
    throw new ShellEnvError(
      "login shell produced no stdout",
      {
        reason: "no-stdout",
        attemptKind: attempt.kind,
        argv0: attempt.argv0,
        shell,
        shellArgs: attempt.shellArgs,
        status: result.status,
        signal: result.signal,
        stdoutLength: result.stdout.length,
        markerFound: false,
        stderr: result.stderr,
      },
      { cause: result.error },
    );
  }
}

function getSystemShell(
  deps: Required<Pick<LoginShellEnvDependencies, "env" | "platform">>,
): string {
  const shell = deps.env.SHELL;
  if (shell) return shell;

  try {
    const info = userInfo();
    if (info.shell && info.shell !== "/bin/false") return info.shell;
  } catch {}

  return deps.platform === "darwin" ? "/bin/zsh" : "/bin/bash";
}

function shellEnvCommand({ shell, mark }: { shell: string; mark: string }): ShellEnvCommand {
  const name = basename(shell);

  if (/^(?:pwsh|powershell)(?:-preview)?$/.test(name)) {
    return {
      command: `& '${process.execPath}' -p '''${mark}'' + JSON.stringify(process.env) + ''${mark}'''`,
      attempts: [{ kind: "non-interactive", shellArgs: ["-Login", "-Command"] }],
    };
  }

  if (name === "nu") {
    return {
      command: `^'${process.execPath}' -p '"${mark}" + JSON.stringify(process.env) + "${mark}"'`,
      attempts: [
        { kind: "interactive", shellArgs: ["-i", "-l", "-c"] },
        { kind: "non-interactive", shellArgs: ["-l", "-c"] },
      ],
    };
  }

  if (name === "xonsh") {
    return {
      command: `import os, json; print("${mark}", json.dumps(dict(os.environ)), "${mark}")`,
      attempts: [
        { kind: "interactive", shellArgs: ["-i", "-l", "-c"] },
        { kind: "non-interactive", shellArgs: ["-l", "-c"] },
      ],
    };
  }

  if (name === "tcsh" || name === "csh") {
    return {
      command: `'${process.execPath}' -p '"${mark}" + JSON.stringify(process.env) + "${mark}"'`,
      attempts: [
        { kind: "interactive", shellArgs: ["-ic"] },
        { kind: "non-interactive", argv0: `-${name}`, shellArgs: ["-c"] },
      ],
    };
  }

  return {
    command: `'${process.execPath}' -p '"${mark}" + JSON.stringify(process.env) + "${mark}"'`,
    attempts: [
      { kind: "interactive", shellArgs: ["-i", "-l", "-c"] },
      { kind: "non-interactive", shellArgs: ["-l", "-c"] },
    ],
  };
}

function killWithChildren(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/**
 * Runs the shell without a terminal or input, so startup files that ask for either get an end of
 * file. It leads its own process group because an interactive shell ignores SIGTERM and its
 * children can outlive it: the deadline, too much output, and `signal` kill the whole group.
 */
function runShell({
  shell,
  args,
  argv0,
  env,
  timeoutMs,
  signal,
}: RunShellInput): Promise<ShellResult> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child: ChildProcess = spawn(shell, args, {
      argv0,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";

    const stopListening = () => {
      clearTimeout(deadline);
      signal.removeEventListener("abort", onAbort);
    };
    const kill = () => {
      stopListening();
      killWithChildren(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const onAbort = () => {
      kill();
      reject(signal.reason);
    };
    const killAndFail = (code: string, message: string) => {
      kill();
      const error = Object.assign(new Error(message), { code });
      resolve({ status: null, signal: "SIGKILL", stdout, stderr, error });
    };
    const failOnTooMuchOutput = (output: string) => {
      if (output.length <= MAX_OUTPUT_LENGTH) return;
      killAndFail("ENOBUFS", `login shell printed more than ${MAX_OUTPUT_LENGTH} characters`);
    };
    const deadline = setTimeout(() => {
      killAndFail("ETIMEDOUT", `login shell timed out after ${timeoutMs}ms`);
    }, timeoutMs);
    signal.addEventListener("abort", onAbort);

    child.once("error", (error) => {
      stopListening();
      resolve({ status: null, signal: null, stdout, stderr, error });
    });
    child.once("close", (status, exitSignal) => {
      stopListening();
      resolve({ status, signal: exitSignal, stdout, stderr });
    });
    // Node creates no pipes when it is out of file descriptors; "error" reports that.
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      failOnTooMuchOutput(stdout);
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
      failOnTooMuchOutput(stderr);
    });
  });
}

async function shellEnvForAttempt({
  shellEnv,
  shell,
  command,
  regex,
  attempt,
  timeoutMs,
  signal,
}: ShellEnvForAttemptInput): Promise<Record<string, string>> {
  const result = await runShell({
    shell,
    args: [...attempt.shellArgs, command],
    argv0: attempt.argv0,
    timeoutMs,
    signal,
    env: {
      ...shellEnv,
      ELECTRON_RUN_AS_NODE: "1",
      ELECTRON_NO_ATTACH_CONSOLE: "1",
    },
  });

  throwIfShellFailed({ result, regex, shell, attempt });

  const match = regex.exec(result.stdout);
  if (!match?.[1]) {
    throw new ShellEnvError("login shell output did not contain environment marker", {
      reason: "marker-missing",
      attemptKind: attempt.kind,
      argv0: attempt.argv0,
      shell,
      shellArgs: attempt.shellArgs,
      status: result.status,
      signal: result.signal,
      stdoutLength: result.stdout.length,
      markerFound: false,
      stderr: result.stderr,
    });
  }

  try {
    return JSON.parse(match[1]) as Record<string, string>;
  } catch (error) {
    throw new ShellEnvError(
      "failed to parse login shell environment JSON",
      {
        reason: "json-parse",
        attemptKind: attempt.kind,
        argv0: attempt.argv0,
        shell,
        shellArgs: attempt.shellArgs,
        status: result.status,
        signal: result.signal,
        stdoutLength: result.stdout.length,
        markerFound: true,
        stderr: result.stderr,
      },
      { cause: error },
    );
  }
}

function shellAttemptErrorDetails({
  error,
  shell,
  attempt,
}: ShellAttemptErrorDetailsInput): ShellEnvErrorDetails {
  return error instanceof ShellEnvError
    ? error.details
    : {
        reason: "throw",
        attemptKind: attempt.kind,
        argv0: attempt.argv0,
        shell,
        shellArgs: attempt.shellArgs,
      };
}

function logShellAttemptFailure({
  deps,
  error,
  details,
  durationMs,
  timeoutMs,
  willRetry,
}: LogShellAttemptFailureInput): void {
  const cause = error instanceof Error ? error.cause : undefined;
  deps.logger.warn(
    willRetry ? "[login-shell-env] attempt failed; retrying" : "[login-shell-env] attempt failed",
    {
      ...details,
      durationMs,
      timeoutMs,
      error: error instanceof Error ? error.message : String(error),
      errorCode: error instanceof ShellEnvError ? errorCode(cause) : errorCode(error),
      stderr: truncateForLog(details.stderr),
    },
  );
}

function restoreElectronEnv({ env, savedRunAsNode, savedNoAttach }: RestoreElectronEnvInput): void {
  if (savedRunAsNode) {
    env.ELECTRON_RUN_AS_NODE = savedRunAsNode;
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }

  if (savedNoAttach) {
    env.ELECTRON_NO_ATTACH_CONSOLE = savedNoAttach;
  } else {
    delete env.ELECTRON_NO_ATTACH_CONSOLE;
  }

  delete env.XDG_RUNTIME_DIR;
}

async function resolveShellEnv({
  deps,
  timeoutMs,
  signal,
}: ResolveShellEnvInput): Promise<ResolvedShellEnv> {
  const savedRunAsNode = deps.env.ELECTRON_RUN_AS_NODE;
  const savedNoAttach = deps.env.ELECTRON_NO_ATTACH_CONSOLE;

  const mark = randomUUID().replace(/-/g, "").slice(0, 12);
  const regex = new RegExp(mark + "({.*})" + mark);

  const shell = getSystemShell(deps);
  const { command, attempts } = shellEnvCommand({ shell, mark });

  const shellEnv = { ...deps.env };
  delete shellEnv.PASEO_NODE_ENV;
  delete shellEnv.PASEO_DESKTOP_MANAGED;
  delete shellEnv.PASEO_SUPERVISED;
  stripLinuxDesktopRuntimeEnv(shellEnv, { platform: deps.platform });

  deps.logger.info("[login-shell-env] start", {
    shell,
    shellArgs: attempts[0]?.shellArgs ?? [],
    attempts: attempts.map((attempt) => ({
      attemptKind: attempt.kind,
      argv0: attempt.argv0,
      shellArgs: attempt.shellArgs,
    })),
    timeoutMs,
    beforePath: pathEnv(deps.env),
  });

  let lastError: unknown;
  const attemptsStartedAt = Date.now();

  for (const [index, attempt] of attempts.entries()) {
    const attemptTimeoutMs = timeoutMsForAttempt({
      totalTimeoutMs: timeoutMs,
      attemptsStartedAt,
      attempts,
      index,
    });
    if (attemptTimeoutMs === null) break;

    const attemptStartedAt = Date.now();

    try {
      const env = await shellEnvForAttempt({
        shellEnv,
        shell,
        command,
        regex,
        attempt,
        timeoutMs: attemptTimeoutMs,
        signal,
      });
      const durationMs = Date.now() - attemptStartedAt;
      restoreElectronEnv({ env, savedRunAsNode, savedNoAttach });

      deps.logger.info("[login-shell-env] attempt applied", {
        attemptKind: attempt.kind,
        argv0: attempt.argv0,
        shell,
        shellArgs: attempt.shellArgs,
        reason: "success",
        durationMs,
        timeoutMs: attemptTimeoutMs,
      });

      return { env, attemptKind: attempt.kind };
    } catch (error) {
      signal.throwIfAborted();
      const details = shellAttemptErrorDetails({ error, shell, attempt });
      const durationMs = Date.now() - attemptStartedAt;
      const willRetry =
        index < attempts.length - 1 &&
        timeoutMsForAttempt({
          totalTimeoutMs: timeoutMs,
          attemptsStartedAt,
          attempts,
          index: index + 1,
        }) !== null;
      lastError = error;
      logShellAttemptFailure({
        deps,
        error,
        details,
        durationMs,
        timeoutMs: attemptTimeoutMs,
        willRetry,
      });
    }
  }

  throw lastError;
}

/**
 * On macOS/Linux, Electron inherits a minimal environment when launched from
 * Finder/Dock. Spawn the user's login shell and capture its full environment
 * via Node's JSON.stringify(process.env), so the daemon and all child processes
 * see the same tools and variables as a normal terminal session.
 *
 * Approach borrowed from VS Code (src/vs/platform/shell/node/shellEnv.ts).
 */
async function inheritLoginShellEnv(
  deps: Required<LoginShellEnvDependencies>,
  signal: AbortSignal,
): Promise<NodeJS.ProcessEnv> {
  const beforePath = pathEnv(deps.env);
  const startedAt = Date.now();
  const timeoutMs = timeoutMsFromEnv(deps.env);

  try {
    const { env, attemptKind } = await resolveShellEnv({ deps, timeoutMs, signal });
    signal.throwIfAborted();
    Object.assign(deps.env, env);
    deps.logger.info("[login-shell-env] applied", {
      attemptKind,
      durationMs: Date.now() - startedAt,
      timeoutMs,
      beforePath,
      afterPath: pathEnv(deps.env),
      pathChanged: beforePath !== pathEnv(deps.env),
      shell: deps.env.SHELL ?? null,
    });
  } catch (error) {
    signal.throwIfAborted();
    const details: ShellEnvErrorDetails =
      error instanceof ShellEnvError
        ? error.details
        : { reason: "throw", shell: deps.env.SHELL ?? undefined };
    const cause = error instanceof Error ? error.cause : undefined;
    deps.logger.warn("[login-shell-env] failed; keeping inherited env", {
      ...details,
      durationMs: Date.now() - startedAt,
      timeoutMs,
      error: error instanceof Error ? error.message : String(error),
      errorCode: (cause as NodeJS.ErrnoException | undefined)?.code ?? null,
      stderr: truncateForLog(details.stderr),
      beforePath,
      afterPath: pathEnv(deps.env),
      pathChanged: beforePath !== pathEnv(deps.env),
    });
    // Keep inherited environment if shell lookup fails.
  }
  return deps.env;
}

export function createLoginShellEnv(input: LoginShellEnvDependencies = {}): LoginShellEnv {
  const deps: Required<LoginShellEnvDependencies> = {
    env: input.env ?? process.env,
    logger: input.logger ?? defaultLog,
    platform: input.platform ?? process.platform,
  };
  const cancellation = new AbortController();
  let ready = Promise.resolve(deps.env);
  let started = false;

  return {
    start() {
      if (started || deps.platform === "win32") return;
      started = true;
      ready = inheritLoginShellEnv(deps, cancellation.signal);
      // Cancelling must not raise an unhandled rejection when nobody is waiting.
      ready.catch(() => undefined);
    },
    whenReady: () => ready,
    cancel() {
      cancellation.abort(new Error("Paseo is quitting, so its login shell was stopped."));
    },
  };
}

/** Startup begins this read before any window or IPC handler exists, so every reader waits. */
export const loginShellEnv = createLoginShellEnv();
