/**
 * Standalone Linux `fork()`-safe process launcher.
 *
 * On Linux runtimes with `libuv < 1.53.0`, Node's `child_process.spawn()` calls `fork()`
 * synchronously on the main JS thread, copying the daemon's entire page table under
 * `mmap_lock`. This module offloads `fork()` to a dedicated ~50 MiB pure-JS helper
 * process with isolated stdio and hands child stdio fds directly to the daemon over a
 * private `0700` Unix domain socket (zero data bytes pumped through IPC).
 *
 * Design tradeoff (unified blast radius): both short-lived commands (`git`, `gh`, `which`)
 * and long-lived provider processes route through the same helper boundary rather than
 * forcing callers to branch on command lifetime. This keeps the abstraction leak-free and
 * avoids 70–120 ms main-thread `fork()` stalls during multi-agent startup bursts. Because
 * the helper runs pure JS builtins with isolated stdio and carries zero data-plane traffic,
 * its crash/OOM surface is minimal; if it ever dies unexpectedly, in-flight handles fail
 * cleanly and the next spawn rotates to a fresh helper.
 */
import {
  execFile as nodeExecFile,
  spawn as nodeSpawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  execFileWithSpawn,
  type LauncherExecFileOptions,
  type LauncherExecFileResult,
} from "./internal/exec-file.js";
import {
  isLibuvPosixSpawnSupported,
  resolveProcessLauncherMode,
  type ProcessLauncherMode,
  type ResolvedProcessLauncherMode,
} from "./internal/platform-policy.js";
import {
  createErrnoError,
  normalizeProxiedStdio,
  snapshotProcessEnv,
} from "./internal/protocol.js";
import { createAbortError, ProxiedChildProcess } from "./internal/proxied-child-process.js";
import {
  ProxySession,
  type HelperCommandSpec,
  type ProxySessionLogger,
  type SpawnDispatchPayload,
} from "./internal/proxy-session.js";
import { runProcessLauncherWorker } from "./internal/worker-source.js";

export type {
  LauncherExecFileOptions,
  LauncherExecFileResult,
  ProcessLauncherMode,
  ResolvedProcessLauncherMode,
};
export type ProcessLauncherLogger = ProxySessionLogger;
export type ProcessLauncherHelperCommand = HelperCommandSpec;
export { isLibuvPosixSpawnSupported, runProcessLauncherWorker };

const DEFAULT_RESPONSE_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_CONSECUTIVE_START_FAILURES = 3;
const CIRCUIT_WINDOW_MS = 30_000;
const CIRCUIT_COOLDOWN_MS = 30_000;

const nodeExecFileAsync = promisify(nodeExecFile);

export interface CreateProcessLauncherOptions {
  /**
   * - `"auto"` (default): uses `"proxy"` on Linux when libuv < 1.53.0, `"direct"` everywhere else.
   * - `"proxy"`: forces the helper process (useful for cross-version parity testing on Linux).
   * - `"direct"`: pure pass-through to `node:child_process`.
   */
  readonly mode?: ProcessLauncherMode;
  /** Override platform/libuv detection for deterministic unit tests. */
  readonly platform?: NodeJS.Platform;
  readonly uvVersion?: string;
  /**
   * Optional base directory for private `0700` Unix socket folders (e.g. `$PASEO_HOME/run`).
   * Automatically falls back to `os.tmpdir()` / `/tmp` if the resulting socket path would
   * exceed the 103-byte `sun_path` safety limit.
   */
  readonly socketBaseDir?: string;
  /**
   * Override how the helper process is launched (e.g. a future Node SEA binary invoking
   * `{ executable: process.execPath, args: ["__process-launcher"] }`).
   * Defaults to `[process.execPath, ["-e", WORKER_SOURCE]]` with a minimal sanitized env.
   */
  readonly helperCommand?: ProcessLauncherHelperCommand;
  /** Max time to wait for helper Ready or Spawned acknowledgement (default: 10_000 ms). */
  readonly responseTimeoutMs?: number;
  /**
   * Max consecutive helper start failures within 30 s before falling back temporarily
   * to direct `node:child_process` instead of crash-looping (default: 3).
   */
  readonly maxConsecutiveStartFailures?: number;
  readonly logger?: ProcessLauncherLogger;
}

export interface ProcessLauncher {
  /** Whether this instance currently routes through the helper or directly to `node:child_process`. */
  readonly mode: ResolvedProcessLauncherMode;

  /** Active helper PID when running in proxy mode and ready; otherwise `null`. */
  readonly helperPid: number | null;

  /**
   * Eagerly starts the helper process and resolves once ready (no-op in `"direct"` mode).
   * Safe to call concurrently (idempotent). Never throws in `"auto"` mode: logs a warning
   * and degrades cleanly to direct spawn if the helper cannot start.
   */
  start(): Promise<void>;

  /**
   * Drop-in replacement for `node:child_process.spawn()`.
   * Returns a `ChildProcess`-compatible handle synchronously with live `stdin`/`stdout`/`stderr`.
   * Falls back transparently to direct `spawn()` for unsupported stdio (`"inherit"`, raw fds,
   * streams, `"ipc"`) or when the launcher circuit breaker is open.
   */
  spawn(command: string, args?: readonly string[], options?: SpawnOptions): ChildProcess;

  /**
   * Drop-in async replacement for promisified `node:child_process.execFile()` built atop `spawn()`.
   * Preserves Node's exact `ExecFileException` fields (`code`, `errno`, `killed`, `signal`,
   * `stdout`, `stderr`, `cmd`).
   */
  execFile(
    command: string,
    args?: readonly string[],
    options?: LauncherExecFileOptions,
  ): Promise<LauncherExecFileResult>;

  /**
   * Gracefully shuts down the helper (sending `{ type: "close" }` before disconnecting),
   * waits up to a bounded deadline for exit, and removes the private Unix socket directory.
   * Idempotent.
   */
  close(): Promise<void>;
}

function resolveCwd(cwd: SpawnOptions["cwd"]): string {
  if (cwd === undefined) {
    return process.cwd();
  }
  if (typeof cwd === "string") {
    return cwd;
  }
  return fileURLToPath(cwd);
}

function buildSpawnDispatchPayload(
  command: string,
  args: readonly string[],
  stdio: readonly ["pipe" | "ignore", "pipe" | "ignore", "pipe" | "ignore"],
  detached: boolean,
  options?: SpawnOptions,
): SpawnDispatchPayload {
  return {
    command,
    args: [...args],
    cwd: resolveCwd(options?.cwd),
    env: snapshotProcessEnv(options?.env),
    stdio,
    detached,
    shell: options?.shell ?? false,
    ...(options?.argv0 !== undefined ? { argv0: options.argv0 } : {}),
    ...(options?.uid !== undefined ? { uid: options.uid } : {}),
    ...(options?.gid !== undefined ? { gid: options.gid } : {}),
  };
}

function spawnDirect(
  command: string,
  args: readonly string[],
  options?: SpawnOptions,
): ChildProcess {
  return nodeSpawn(command, [...args], options ?? {});
}

function createDirectLauncher(): ProcessLauncher {
  return {
    mode: "direct",
    helperPid: null,
    async start(): Promise<void> {
      // No-op in direct mode.
    },
    spawn(command: string, args: readonly string[] = [], options?: SpawnOptions): ChildProcess {
      return spawnDirect(command, args, options);
    },
    async execFile(
      command: string,
      args: readonly string[] = [],
      options?: LauncherExecFileOptions,
    ): Promise<LauncherExecFileResult> {
      const result = await nodeExecFileAsync(command, [...args], {
        cwd: options?.cwd,
        env: options?.env,
        encoding: options?.encoding ?? "utf8",
        killSignal: options?.killSignal,
        timeout: options?.timeout,
        maxBuffer: options?.maxBuffer,
        shell: options?.shell,
        signal: options?.signal,
        windowsHide: options?.windowsHide,
        windowsVerbatimArguments: options?.windowsVerbatimArguments,
      });
      return {
        stdout: result.stdout,
        stderr: result.stderr,
      };
    },
    async close(): Promise<void> {
      // No-op in direct mode.
    },
  };
}

class ProxyProcessLauncher implements ProcessLauncher {
  readonly mode: ResolvedProcessLauncherMode = "proxy";

  private readonly requestedMode: ProcessLauncherMode;
  private readonly socketBaseDir?: string;
  private readonly helperCommand?: ProcessLauncherHelperCommand;
  private readonly responseTimeoutMs: number;
  private readonly maxConsecutiveStartFailures: number;
  private readonly logger?: ProcessLauncherLogger;

  private activeSession: ProxySession | null = null;
  private readonly retiredSessions = new Set<ProxySession>();
  private closed = false;
  private consecutiveStartFailures = 0;
  private firstFailureAtMs = 0;
  private circuitOpenUntilMs = 0;

  constructor(options: CreateProcessLauncherOptions) {
    this.requestedMode = options.mode ?? "auto";
    this.socketBaseDir = options.socketBaseDir;
    this.helperCommand = options.helperCommand;
    this.responseTimeoutMs = options.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS;
    this.maxConsecutiveStartFailures = Math.max(
      1,
      options.maxConsecutiveStartFailures ?? DEFAULT_MAX_CONSECUTIVE_START_FAILURES,
    );
    this.logger = options.logger;
  }

  get helperPid(): number | null {
    return this.activeSession?.helperPid ?? null;
  }

  async start(): Promise<void> {
    if (this.closed || this.isCircuitOpen()) {
      return;
    }

    const session = this.ensureActiveSession();
    try {
      await session.ready;
      this.resetFailureCount();
    } catch (error) {
      if (this.requestedMode === "auto") {
        this.openCircuitBreaker(error);
        this.logger?.warn?.(
          { err: error },
          "Process launcher helper failed to start; degrading immediately to direct spawn",
        );
        return;
      }
      throw error;
    }
  }

  spawn(command: string, args: readonly string[] = [], options?: SpawnOptions): ChildProcess {
    if (this.closed || this.isCircuitOpen()) {
      return spawnDirect(command, args, options);
    }

    const stdio = normalizeProxiedStdio(options?.stdio);
    if (stdio === null) {
      return spawnDirect(command, args, options);
    }

    const killSignal = options?.killSignal ?? "SIGTERM";
    const detached = options?.detached === true;
    const binding: { session: ProxySession | null; settle: (() => void) | null } = {
      session: null,
      settle: null,
    };

    const handle = new ProxiedChildProcess({
      command,
      args,
      stdio,
      detached,
      killSignal,
      timeout: options?.timeout,
      signal: options?.signal,
      onRefChange: () => {
        binding.session?.updateHelperRef();
      },
      onSettled: () => {
        const settle = binding.settle;
        binding.settle = null;
        settle?.();
        binding.session?.updateHelperRef();
      },
    });

    if (options?.signal?.aborted) {
      const abortError = createAbortError(options.signal.reason);
      const closeSignal = typeof killSignal === "string" ? killSignal : null;
      process.nextTick(() => handle.failBeforeSpawn(abortError, null, closeSignal));
      return handle.asChildProcess();
    }

    const dispatchPayload = buildSpawnDispatchPayload(command, args, stdio, detached, options);
    this.dispatchToSession(dispatchPayload, handle, binding, false);
    return handle.asChildProcess();
  }

  private dispatchToSession(
    dispatchPayload: SpawnDispatchPayload,
    handle: ProxiedChildProcess,
    binding: { session: ProxySession | null; settle: (() => void) | null },
    retriedForSocketRecovery: boolean,
  ): void {
    if (this.closed || this.isCircuitOpen()) {
      const closedError = createErrnoError(
        "Process launcher is closed",
        "EPIPE",
        -os.constants.errno.EPIPE,
      );
      process.nextTick(() => handle.failBeforeSpawn(closedError));
      return;
    }

    const session = this.ensureActiveSession();
    binding.session = session;
    binding.settle = session.dispatch(
      dispatchPayload,
      handle,
      (socketErrorCode, socketErrorMessage) => {
        if (!retriedForSocketRecovery && !this.closed && !this.isCircuitOpen()) {
          this.logger?.warn?.(
            { code: socketErrorCode, message: socketErrorMessage },
            "Process launcher socket unavailable; rotating helper and retrying spawn",
          );
          this.retireSession(session, "socket_unavailable");
          handle.resetForRetry();
          this.dispatchToSession(dispatchPayload, handle, binding, true);
          return;
        }

        const resolvedCode = socketErrorCode ?? "EIO";
        const errnoTable = os.constants.errno as Record<string, number | undefined>;
        const matchedErrno = errnoTable[resolvedCode];
        const resolvedErrno =
          typeof matchedErrno === "number" ? -matchedErrno : -os.constants.errno.EIO;

        handle.failBeforeSpawn(
          createErrnoError(
            `Process launcher socket connection failed: ${socketErrorMessage}`,
            resolvedCode,
            resolvedErrno,
            `spawn ${dispatchPayload.command}`,
            dispatchPayload.command,
          ),
        );
      },
    );
  }

  execFile(
    command: string,
    args: readonly string[] = [],
    options?: LauncherExecFileOptions,
  ): Promise<LauncherExecFileResult> {
    return execFileWithSpawn(
      (cmd, cmdArgs, spawnOptions) => this.spawn(cmd, cmdArgs, spawnOptions),
      command,
      args,
      options,
    );
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;

    const sessionsToClose: ProxySession[] = [];
    if (this.activeSession) {
      sessionsToClose.push(this.activeSession);
      this.activeSession = null;
    }
    for (const retired of this.retiredSessions) {
      sessionsToClose.push(retired);
    }
    this.retiredSessions.clear();

    await Promise.all(sessionsToClose.map((session) => session.close()));
  }

  private ensureActiveSession(): ProxySession {
    if (this.activeSession && this.activeSession.isAcceptingSpawns) {
      return this.activeSession;
    }
    if (this.activeSession) {
      this.retiredSessions.add(this.activeSession);
      this.activeSession = null;
    }

    const session = new ProxySession({
      socketBaseDir: this.socketBaseDir,
      helperCommand: this.helperCommand,
      responseTimeoutMs: this.responseTimeoutMs,
      logger: this.logger,
      onRetireRequested: (target, reason) => {
        this.retireSession(target, reason);
      },
      onClosed: (target, failedDuringStart) => {
        if (this.activeSession === target) {
          this.activeSession = null;
        }
        this.retiredSessions.delete(target);
        if (failedDuringStart) {
          this.recordStartFailure(new Error("Process launcher helper failed during startup"));
        }
      },
    });

    void this.watchSessionReady(session);

    this.activeSession = session;
    return session;
  }

  private async watchSessionReady(session: ProxySession): Promise<void> {
    try {
      await session.ready;
      this.resetFailureCount();
    } catch {
      // Start failure is tracked via onClosed/start().
    }
  }

  private retireSession(session: ProxySession, reason: string): void {
    this.logger?.debug?.(
      { reason, helperPid: session.helperPid },
      "Retiring process launcher helper session",
    );
    if (this.activeSession === session) {
      this.activeSession = null;
    }
    this.retiredSessions.add(session);
    session.markRetired();
  }

  private isCircuitOpen(): boolean {
    if (this.circuitOpenUntilMs === 0) {
      return false;
    }
    if (Date.now() < this.circuitOpenUntilMs) {
      return true;
    }
    this.circuitOpenUntilMs = 0;
    this.consecutiveStartFailures = 0;
    this.firstFailureAtMs = 0;
    return false;
  }

  private resetFailureCount(): void {
    this.consecutiveStartFailures = 0;
    this.firstFailureAtMs = 0;
  }

  private recordStartFailure(error: unknown): void {
    const now = Date.now();
    if (this.firstFailureAtMs === 0 || now - this.firstFailureAtMs > CIRCUIT_WINDOW_MS) {
      this.firstFailureAtMs = now;
      this.consecutiveStartFailures = 1;
    } else {
      this.consecutiveStartFailures += 1;
    }

    if (this.consecutiveStartFailures >= this.maxConsecutiveStartFailures) {
      this.openCircuitBreaker(error);
    }
  }

  private openCircuitBreaker(error: unknown): void {
    this.circuitOpenUntilMs = Date.now() + CIRCUIT_COOLDOWN_MS;
    this.logger?.warn?.(
      {
        err: error,
        consecutiveFailures: this.consecutiveStartFailures,
        cooldownMs: CIRCUIT_COOLDOWN_MS,
      },
      "Process launcher circuit breaker opened; falling back to direct spawn temporarily",
    );
  }
}

export function createProcessLauncher(options?: CreateProcessLauncherOptions): ProcessLauncher {
  const resolvedMode = resolveProcessLauncherMode({
    mode: options?.mode,
    platform: options?.platform,
    uvVersion: options?.uvVersion,
  });

  if (resolvedMode === "direct") {
    return createDirectLauncher();
  }

  return new ProxyProcessLauncher(options ?? {});
}
