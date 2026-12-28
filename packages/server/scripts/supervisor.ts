import { fork, spawn, type ChildProcess } from "child_process";
import path from "node:path";
import {
  createStream as createRotatingFileStream,
  type RotatingFileStream,
} from "rotating-file-stream";
import { signalProcessTree } from "../src/utils/tree-kill.js";

const WORKER_HEARTBEAT_INTERVAL_MS = 1_000;
const WORKER_TERMINATION_GRACE_MS = 10_000;
// A worker that is alive but never reports ready has no listener and no timeout to surface
// it. Keep the deadline generous: large installs can take minutes to listen before the
// worker sends paseo:ready.
const WORKER_READY_TIMEOUT_MS = 10 * 60_000;
// Bound the wait for a killed worker's exit so a worker that cannot be killed or never
// reports its exit cannot keep the supervisor (and the daemon PID lock) alive forever.
const WORKER_KILL_EXIT_TIMEOUT_MS = 5_000;

function scheduleUnrefTimeout(callback: () => void, timeoutMs: number): () => void {
  const timer = setTimeout(callback, timeoutMs);
  timer.unref();
  return () => clearTimeout(timer);
}

interface SupervisorLogFileOptions {
  path: string;
  rotate: {
    maxSize: string;
    maxFiles: number;
  };
}

type WorkerLifecycleMessage =
  | {
      type: "paseo:shutdown";
      reason?: string;
      keepTerminals: boolean;
    }
  | {
      type: "paseo:ready";
      listen: string;
      serverId: string;
      ownerEndpoint?: string;
    }
  | {
      type: "paseo:restart";
      reason?: string;
      keepTerminals: boolean;
    }
  | {
      type: "paseo:fatal";
      reason?: string;
      keepTerminals: boolean;
    };

interface SupervisorHeartbeatMessage {
  type: "paseo:supervisor-heartbeat";
}

interface SupervisorGracefulShutdownMessage {
  type: "paseo:graceful-shutdown";
  reason: string;
  keepTerminals: boolean;
}

export type SupervisorLifecycleLog = (message: string, fields?: Record<string, unknown>) => void;

interface SupervisorOptions {
  name: string;
  startupMessage: string;
  resolveWorkerEntry: () => string;
  workerArgs?: string[];
  workerEnv?: NodeJS.ProcessEnv;
  workerExecArgv?: string[];
  resolveWorkerSpawnSpec?: (workerEntry: string) => {
    command: string;
    args: string[];
    env?: NodeJS.ProcessEnv;
  } | null;
  spawn?: typeof spawn;
  fork?: typeof fork;
  onWorkerReady?: (message: {
    listen: string;
    serverId: string;
    ownerEndpoint?: string;
  }) => Promise<void> | void;
  onWorkerExit?: () => Promise<void> | void;
  restartOnCrash?: boolean;
  // Override for the readiness deadline; defaults to WORKER_READY_TIMEOUT_MS.
  workerReadyTimeoutMs?: number;
  // Test seam for the readiness deadline timer; defaults to an unref'd setTimeout.
  scheduleReadinessTimeout?: (callback: () => void, timeoutMs: number) => () => void;
  // Override for how long to wait for a killed worker's exit; defaults to
  // WORKER_KILL_EXIT_TIMEOUT_MS.
  workerKillExitTimeoutMs?: number;
  onSupervisorExit?: () => Promise<void> | void;
  // Closes every terminal the worker left. Runs after a kill-intent restart or stop once the
  // worker has exited (also after a forced kill), before a respawn, and on any supervisor
  // exit except a keep-terminals stop. A crash restart keeps terminals and skips it.
  cleanupTerminals?: (log: SupervisorLifecycleLog) => Promise<void>;
  logFile?: SupervisorLogFileOptions;
}

export interface SupervisorController {
  requestShutdown(reason: string, options?: { keepTerminals?: boolean }): void;
}

function describeExit(code: number | null, signal: NodeJS.Signals | null): string {
  return signal ?? (typeof code === "number" ? `code ${code}` : "unknown");
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function parseReadyLifecycleMessage(
  msg: Record<string, unknown>,
): Extract<WorkerLifecycleMessage, { type: "paseo:ready" }> | null {
  const listen = nonEmptyString(msg.listen);
  const serverId = nonEmptyString(msg.serverId);
  if (!listen || !serverId) return null;
  if (msg.ownerEndpoint !== undefined && !nonEmptyString(msg.ownerEndpoint)) return null;
  const ownerEndpoint = nonEmptyString(msg.ownerEndpoint);
  return {
    type: "paseo:ready",
    listen,
    serverId,
    ...(ownerEndpoint ? { ownerEndpoint } : {}),
  };
}

function parseLifecycleMessage(msg: unknown): WorkerLifecycleMessage | null {
  if (typeof msg !== "object" || msg === null || !("type" in msg)) {
    return null;
  }
  const record = msg as Record<string, unknown>;
  const type = record.type;
  if (type === "paseo:ready") {
    return parseReadyLifecycleMessage(record);
  }
  const reason = nonEmptyString(record.reason);
  if (type === "paseo:shutdown") {
    return {
      type: "paseo:shutdown",
      ...(reason ? { reason } : {}),
      keepTerminals: record.keepTerminals === true,
    };
  }
  if (type === "paseo:restart") {
    return {
      type: "paseo:restart",
      ...(reason ? { reason } : {}),
      keepTerminals: record.keepTerminals === true,
    };
  }
  if (type === "paseo:fatal") {
    return {
      type: "paseo:fatal",
      ...(reason ? { reason } : {}),
      keepTerminals: false,
    };
  }
  return null;
}

function toRotatingFileStreamSize(size: string): string {
  const trimmed = size.trim();
  const match = trimmed.match(/^(\d+)\s*([bBkKmMgG])?$/);
  if (!match) {
    return trimmed;
  }

  const value = match[1];
  const unit = (match[2] ?? "M").toUpperCase();
  return `${value}${unit}`;
}

// daemon.log is best effort: a full disk or a replaced log path must not take the
// supervisor, and with it the worker, down. A failed stream is dropped and a new one
// is opened on the next write, so logging resumes once the file is writable again.
function createDurableLog(
  options: SupervisorLogFileOptions | undefined,
  reportFailure: (message: string) => void,
) {
  let stream: RotatingFileStream | null = null;
  let failing = false;

  const open = (logFile: SupervisorLogFileOptions): RotatingFileStream => {
    const next = createRotatingFileStream(path.basename(logFile.path), {
      path: path.dirname(logFile.path),
      size: toRotatingFileStreamSize(logFile.rotate.maxSize),
      maxFiles: logFile.rotate.maxFiles,
    });
    next.on("error", (error) => {
      if (stream === next) {
        stream = null;
      }
      if (!failing) {
        failing = true;
        reportFailure(
          `Cannot write ${logFile.path}, will retry on the next log line: ${error.message}`,
        );
      }
    });
    return next;
  };

  return {
    write(chunk: string | Buffer): void {
      if (!options) {
        return;
      }
      stream ??= open(options);
      stream.write(chunk, (error) => {
        if (!error) {
          failing = false;
        }
      });
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        if (!stream) {
          resolve();
          return;
        }
        stream.end(() => resolve());
      });
    },
  };
}

// The program that started the daemon can close its end of stdout or stderr, as
// `paseo daemon run | head -1` does. Drop the output nobody reads and keep supervising
// the worker; daemon.log still records it.
function ignoreClosedOutput(error: NodeJS.ErrnoException): void {
  if (error.code !== "EPIPE") {
    throw error;
  }
}

export function runSupervisor(options: SupervisorOptions): SupervisorController {
  const restartOnCrash = options.restartOnCrash ?? false;
  const workerReadyTimeoutMs = options.workerReadyTimeoutMs ?? WORKER_READY_TIMEOUT_MS;
  const workerKillExitTimeoutMs = options.workerKillExitTimeoutMs ?? WORKER_KILL_EXIT_TIMEOUT_MS;
  const scheduleReadinessTimeout = options.scheduleReadinessTimeout ?? scheduleUnrefTimeout;
  const workerArgs = options.workerArgs ?? process.argv.slice(2);
  const workerEnv = options.workerEnv ?? process.env;
  const workerExecArgv = options.workerExecArgv ?? ["--import", "tsx"];
  const resolveWorkerSpawnSpec = options.resolveWorkerSpawnSpec;
  const spawnProcess = options.spawn ?? spawn;
  const forkProcess = options.fork ?? fork;

  let child: ChildProcess | null = null;
  let restarting = false;
  let shuttingDown = false;
  let shutdownExitCode = 0;
  // The resolved terminal decision of the pending restart or stop. It survives the force-kill
  // path, so a hung kill restart still closes terminals before the respawn.
  let pendingKeepTerminals = false;
  let exiting = false;
  let lifecycleFailed = false;
  let publication = Promise.resolve();
  let forceKillTimer: NodeJS.Timeout | null = null;
  let cancelReadinessTimer: (() => void) | null = null;
  let killedWorkerExitTimer: NodeJS.Timeout | null = null;
  const durableLog = createDurableLog(options.logFile, (message) => {
    process.stderr.write(`[${options.name}] ${message}\n`);
  });

  const writeDurableChunk = (chunk: string | Buffer): void => {
    durableLog.write(chunk);
  };

  const writeLifecycleLog = (message: string, fields: Record<string, unknown> = {}): void => {
    writeDurableChunk(
      `${JSON.stringify({
        level: "info",
        time: new Date().toISOString(),
        pid: process.pid,
        name: options.name,
        msg: message,
        ...fields,
      })}\n`,
    );
  };

  const log = (message: string): void => {
    process.stderr.write(`[${options.name}] ${message}\n`);
    writeLifecycleLog(message);
  };

  const closeLogStream = (): Promise<void> => durableLog.close();

  const runTerminalCleanup = async (when: string): Promise<void> => {
    if (!options.cleanupTerminals) {
      return;
    }
    writeLifecycleLog("Closing terminals", { when });
    try {
      await options.cleanupTerminals(writeLifecycleLog);
      writeLifecycleLog("Terminal cleanup finished", { when });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`Terminal cleanup not confirmed (${when}): ${message}`);
    }
  };

  const clearReadinessTimer = (): void => {
    if (cancelReadinessTimer) {
      cancelReadinessTimer();
      cancelReadinessTimer = null;
    }
  };

  const clearKilledWorkerExitTimer = (): void => {
    if (killedWorkerExitTimer) {
      clearTimeout(killedWorkerExitTimer);
      killedWorkerExitTimer = null;
    }
  };

  const exitSupervisor = (code: number, exitOptions: { keepTerminals?: boolean } = {}): void => {
    if (exiting) {
      return;
    }
    exiting = true;
    clearReadinessTimer();
    clearKilledWorkerExitTimer();
    const cleanup =
      exitOptions.keepTerminals === true
        ? Promise.resolve()
        : runTerminalCleanup("supervisor_exit");
    cleanup
      .then(() => options.onSupervisorExit?.())
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        log(`Supervisor exit cleanup failed: ${message}`);
      })
      .then(closeLogStream)
      .finally(() => {
        process.exit(code);
      });
  };

  const clearForceKillTimer = (): void => {
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
      forceKillTimer = null;
    }
  };

  const scheduleForceKill = (reason: string): void => {
    if (!child) {
      return;
    }
    const currentChild = child;
    clearForceKillTimer();
    forceKillTimer = setTimeout(() => {
      forceKillTimer = null;
      if (child !== currentChild) {
        return;
      }
      writeLifecycleLog(
        "Worker did not exit after graceful shutdown request; forcing process tree kill",
        {
          reason,
          supervisorPid: process.pid,
          workerPid: currentChild.pid ?? null,
        },
      );
      void signalProcessTree(currentChild, "SIGKILL").catch((error) => {
        writeLifecycleLog("Failed to force-kill worker process tree", {
          error: error instanceof Error ? error.message : String(error),
          supervisorPid: process.pid,
          workerPid: currentChild.pid ?? null,
        });
      });
    }, WORKER_TERMINATION_GRACE_MS);
    forceKillTimer.unref();
  };

  const spawnWorker = () => {
    let workerEntry: string;
    try {
      // Resolve at spawn time so restarts pick up current filesystem state.
      workerEntry = options.resolveWorkerEntry();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`Failed to resolve worker entry: ${message}`);
      exitSupervisor(1);
      return;
    }

    const spawnSpec = resolveWorkerSpawnSpec?.(workerEntry) ?? null;
    // The supervisor receives terminal signals and orders shutdown over IPC.
    // Providers must stay alive until the worker has captured restart recovery.
    const detached = process.platform !== "win32";
    writeLifecycleLog("Spawning worker", { workerEntry });
    if (spawnSpec) {
      child = spawnProcess(spawnSpec.command, spawnSpec.args, {
        detached,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: spawnSpec.env ?? workerEnv,
        windowsHide: true,
      });
    } else {
      child = forkProcess(workerEntry, workerArgs, {
        detached,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: workerEnv,
        execArgv: workerExecArgv,
        windowsHide: true,
      });
    }

    const currentChild = child;
    let reachedReady = false;
    clearReadinessTimer();
    cancelReadinessTimer = scheduleReadinessTimeout(() => {
      cancelReadinessTimer = null;
      if (child !== currentChild) {
        return;
      }
      lifecycleFailed = true;
      const workerPid = currentChild.pid ?? null;
      writeLifecycleLog("Worker did not report ready within the readiness timeout", {
        timeoutMs: workerReadyTimeoutMs,
        supervisorPid: process.pid,
        workerPid,
      });
      log(
        `Worker did not report ready within ${workerReadyTimeoutMs}ms (pid ${workerPid ?? "unknown"}). Killing worker and exiting.`,
      );
      void signalProcessTree(currentChild, "SIGKILL").then(
        (killed) => {
          if (child !== currentChild) {
            return undefined;
          }
          if (!killed) {
            writeLifecycleLog("Failed to kill worker after readiness timeout", {
              supervisorPid: process.pid,
              workerPid,
            });
            log(
              `Failed to kill worker after readiness timeout (pid ${workerPid ?? "unknown"}). Exiting supervisor.`,
            );
            exitSupervisor(1);
            return undefined;
          }
          clearKilledWorkerExitTimer();
          killedWorkerExitTimer = setTimeout(() => {
            killedWorkerExitTimer = null;
            if (child !== currentChild) {
              return;
            }
            writeLifecycleLog(
              "Worker did not exit after readiness timeout kill; exiting supervisor anyway",
              { timeoutMs: workerKillExitTimeoutMs, supervisorPid: process.pid, workerPid },
            );
            log(
              `Worker did not exit after readiness timeout kill (pid ${workerPid ?? "unknown"}). Exiting supervisor.`,
            );
            exitSupervisor(1);
          }, workerKillExitTimeoutMs);
          return undefined;
        },
        (error) => {
          writeLifecycleLog("Failed to kill worker after readiness timeout", {
            error: error instanceof Error ? error.message : String(error),
            supervisorPid: process.pid,
            workerPid,
          });
          log(
            `Failed to kill worker after readiness timeout (pid ${workerPid ?? "unknown"}). Exiting supervisor.`,
          );
          exitSupervisor(1);
        },
      );
    }, workerReadyTimeoutMs);
    // Serialize endpoint writes with exit/clear before allowing another worker to spawn.
    const heartbeat = setInterval(() => {
      const message: SupervisorHeartbeatMessage = { type: "paseo:supervisor-heartbeat" };
      if (currentChild.connected) {
        currentChild.send?.(message, (error) => {
          if (error) {
            writeLifecycleLog("Worker heartbeat IPC send failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        });
      } else {
        writeLifecycleLog("Worker heartbeat skipped because IPC channel is disconnected");
      }
    }, WORKER_HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();

    child.on("disconnect", () => {
      writeLifecycleLog("Worker IPC channel disconnected");
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      process.stdout.write(chunk);
      writeDurableChunk(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
      writeDurableChunk(chunk);
    });

    child.on("message", (msg: unknown) => {
      const lifecycleMessage = parseLifecycleMessage(msg);
      if (!lifecycleMessage || child !== currentChild) {
        return;
      }

      if (lifecycleMessage.type === "paseo:ready") {
        reachedReady = true;
        clearReadinessTimer();
        writeLifecycleLog("Worker ready", { listen: lifecycleMessage.listen });
        publication = publication
          .then(() =>
            options.onWorkerReady?.({
              listen: lifecycleMessage.listen,
              serverId: lifecycleMessage.serverId,
              ...(lifecycleMessage.ownerEndpoint
                ? { ownerEndpoint: lifecycleMessage.ownerEndpoint }
                : {}),
            }),
          )
          .catch((error) => {
            lifecycleFailed = true;
            const message = error instanceof Error ? error.message : String(error);
            log(`Worker ready callback failed: ${message}`);
            requestShutdown("endpoint_publication_failed");
          });
        return;
      }

      if (lifecycleMessage.type === "paseo:shutdown") {
        const reason = lifecycleMessage.reason ?? "worker_requested_shutdown";
        writeLifecycleLog("Worker requested shutdown", {
          reason,
          keepTerminals: lifecycleMessage.keepTerminals,
        });
        requestShutdown(reason, { keepTerminals: lifecycleMessage.keepTerminals });
        return;
      }

      if (lifecycleMessage.type === "paseo:fatal") {
        const reason = lifecycleMessage.reason ?? "worker_fatal_shutdown";
        writeLifecycleLog("Worker reported fatal error; shutting down without restart", {
          reason,
          keepTerminals: false,
        });
        requestShutdown(reason, { keepTerminals: false, exitCode: 1 });
        return;
      }

      const reason = lifecycleMessage.reason ?? "worker_requested_restart";
      writeLifecycleLog("Worker requested restart", {
        reason,
        keepTerminals: lifecycleMessage.keepTerminals,
      });
      requestRestart(reason, lifecycleMessage.keepTerminals);
    });

    child.on("error", (error) => {
      lifecycleFailed = true;
      log(`Worker spawn failed: ${error.message}`);
      exitSupervisor(1);
    });

    child.on("exit", (code, signal) => {
      clearInterval(heartbeat);
      clearForceKillTimer();
      clearReadinessTimer();
      clearKilledWorkerExitTimer();
      child = null;
      publication = publication
        .then(() => options.onWorkerExit?.())
        .catch((error) => {
          lifecycleFailed = true;
          log(`Worker exit callback failed: ${String(error)}`);
        });
      void publication.then(() => {
        const exitDescriptor = describeExit(code, signal);
        writeLifecycleLog("Worker exited", { code, signal, exit: exitDescriptor });

        if (lifecycleFailed || (!reachedReady && !shuttingDown)) {
          log(`Worker exited before successful readiness (${exitDescriptor}). Supervisor exiting.`);
          exitSupervisor(1);
          return;
        }

        if (shuttingDown) {
          log(`Worker exited (${exitDescriptor}). Supervisor shutting down.`);
          exitSupervisor(lifecycleFailed ? 1 : shutdownExitCode, {
            keepTerminals: pendingKeepTerminals,
          });
          return;
        }

        const crashed =
          restartOnCrash &&
          ((code !== 0 && code !== null) || (signal !== null && signal !== "SIGTERM"));

        if (restarting || crashed) {
          const closeTerminals = restarting && !pendingKeepTerminals;
          restarting = false;
          pendingKeepTerminals = false;
          log(
            crashed && !closeTerminals
              ? `Worker crashed (${exitDescriptor}). Restarting worker...`
              : `Worker exited (${exitDescriptor}). Restarting worker...`,
          );
          if (!closeTerminals) {
            spawnWorker();
            return;
          }
          // The replacement daemon must never adopt terminals the user asked to close.
          void runTerminalCleanup("before_respawn").then(() => {
            if (!shuttingDown) {
              spawnWorker();
            }
            return;
          });
          return;
        }

        log(`Worker exited (${exitDescriptor}). Supervisor exiting.`);
        exitSupervisor(typeof code === "number" ? code : 1);
        return;
      });
    });
  };

  const requestWorkerShutdown = (reason: string): void => {
    if (!child) {
      return;
    }
    const currentChild = child;
    const message: SupervisorGracefulShutdownMessage = {
      type: "paseo:graceful-shutdown",
      reason,
      keepTerminals: pendingKeepTerminals,
    };
    writeLifecycleLog("Supervisor requesting graceful worker shutdown", {
      reason,
      keepTerminals: pendingKeepTerminals,
      supervisorPid: process.pid,
      workerPid: currentChild.pid ?? null,
    });
    if (!currentChild.connected) {
      writeLifecycleLog("Graceful worker shutdown IPC unavailable", {
        reason,
        supervisorPid: process.pid,
        workerPid: currentChild.pid ?? null,
      });
      return;
    }
    currentChild.send?.(message, (error) => {
      if (error) {
        writeLifecycleLog("Graceful worker shutdown IPC send failed", {
          error: error instanceof Error ? error.message : String(error),
          reason,
          supervisorPid: process.pid,
          workerPid: currentChild.pid ?? null,
        });
      }
    });
  };

  const requestRestart = (reason: string, keepTerminals: boolean) => {
    if (!child || restarting || shuttingDown) {
      return;
    }
    restarting = true;
    pendingKeepTerminals = keepTerminals;
    writeLifecycleLog("Restart requested", { reason, keepTerminals });
    log(`${reason}. Stopping worker for restart...`);
    clearReadinessTimer();
    requestWorkerShutdown(reason);
    scheduleForceKill(reason);
  };

  const requestShutdown = (
    reason: string,
    shutdownOptions: { keepTerminals?: boolean; exitCode?: number } = {},
  ) => {
    if (shutdownOptions.exitCode !== undefined && shutdownOptions.exitCode !== 0) {
      shutdownExitCode = shutdownOptions.exitCode;
    }
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    restarting = false;
    pendingKeepTerminals = shutdownOptions.keepTerminals === true;
    writeLifecycleLog("Supervisor shutdown requested", {
      reason,
      keepTerminals: pendingKeepTerminals,
      exitCode: shutdownExitCode,
    });
    log(`${reason}. Stopping worker...`);
    if (!child) {
      void publication.then(() => {
        exitSupervisor(lifecycleFailed ? 1 : shutdownExitCode, {
          keepTerminals: pendingKeepTerminals,
        });
        return;
      });
      return;
    }
    clearReadinessTimer();
    requestWorkerShutdown(reason);
    scheduleForceKill(reason);
  };

  const forwardSignal = (signal: NodeJS.Signals) => {
    requestShutdown(`supervisor_received_${signal}`);
  };

  process.on("SIGINT", () => forwardSignal("SIGINT"));
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));
  process.stdout.on("error", ignoreClosedOutput);
  process.stderr.on("error", ignoreClosedOutput);

  process.stdout.write(`[${options.name}] ${options.startupMessage}\n`);
  writeLifecycleLog(options.startupMessage);
  spawnWorker();

  return { requestShutdown };
}
