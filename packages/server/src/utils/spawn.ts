import { ChildProcess } from "node:child_process";
import { setProcessSpawnBackend } from "@getpaseo/plugin/internal/process-backend";
import {
  spawnProcess as spawnCli,
  execCommand as execCli,
  type SpawnProcessOptions as CliSpawnOptions,
} from "@getpaseo/plugin/server";
import {
  invalidateExecutableCache,
  isExecutableLaunchFailure,
} from "../executable-resolution/cache.js";
import {
  createProcessLauncher,
  type ProcessLauncher,
  type ProcessLauncherLogger,
} from "../process-launcher/index.js";
import {
  createExternalCommandProcessEnv,
  createPaseoInternalEnv,
  stripAppImageRuntimeEnv,
  stripLinuxDesktopRuntimeEnv,
  type ProcessEnvRecord,
} from "../server/paseo-env.js";
import { invalidateSpawnCommandResolution, resolveSpawnCommand } from "./resolve-spawn-command.js";

export { stripAppImageRuntimeEnv, stripLinuxDesktopRuntimeEnv };

export interface AcquireDaemonProcessLauncherOptions {
  readonly socketBaseDir?: string;
  readonly logger?: ProcessLauncherLogger;
}

interface ActiveLauncherLease {
  readonly launcher: ProcessLauncher;
  readonly startPromise: Promise<void>;
  refCount: number;
}

let activeLauncherLease: ActiveLauncherLease | null = null;

/**
 * Acquires a ref-counted lease on the daemon's `ProcessLauncher` and binds it as
 * the process spawn backend for `@getpaseo/plugin/server` (no-op in direct mode).
 *
 * When multiple daemons run concurrently in one Node process (such as multi-daemon
 * E2E tests), they share the active launcher instance and the first lease's
 * `socketBaseDir` and `logger` options win until all leases have been released.
 *
 * Returns an idempotent release callback that unbinds and closes the launcher once
 * the final daemon in this process stops.
 */
export async function acquireDaemonProcessLauncher(
  options?: AcquireDaemonProcessLauncherOptions,
): Promise<() => Promise<void>> {
  let lease = activeLauncherLease;
  if (lease === null) {
    const launcher = createProcessLauncher({
      mode: "auto",
      socketBaseDir: options?.socketBaseDir,
      logger: options?.logger,
    });
    if (launcher.mode === "direct") {
      return async () => {};
    }

    const startPromise = (async () => {
      await launcher.start();
      if (activeLauncherLease?.launcher === launcher && launcher.helperPid !== null) {
        setProcessSpawnBackend(launcher);
      }
    })();
    lease = { launcher, startPromise, refCount: 1 };
    activeLauncherLease = lease;
  } else {
    lease.refCount += 1;
  }

  const leasedLauncher = lease.launcher;
  let released = false;
  const release = async (): Promise<void> => {
    if (released) {
      return;
    }
    released = true;
    if (!activeLauncherLease || activeLauncherLease.launcher !== leasedLauncher) {
      return;
    }
    activeLauncherLease.refCount -= 1;
    if (activeLauncherLease.refCount > 0) {
      return;
    }
    activeLauncherLease = null;
    setProcessSpawnBackend(null);
    await leasedLauncher.close();
  };

  try {
    await lease.startPromise;
  } catch (error) {
    await release();
    throw error;
  }

  return release;
}

interface ExternalEnvOptions {
  baseEnv?: ProcessEnvRecord;
  envMode?: "external" | "internal";
  env?: ProcessEnvRecord;
  envOverlay?: ProcessEnvRecord;
}

export type SpawnProcessOptions = Omit<CliSpawnOptions, "env"> & ExternalEnvOptions;

interface ExecCommandOptions extends ExternalEnvOptions {
  cwd?: string;
  encoding?: BufferEncoding;
  killSignal?: NodeJS.Signals;
  timeout?: number;
  maxBuffer?: number;
  shell?: boolean | string;
  signal?: AbortSignal;
}

interface ExecCommandResult {
  stdout: string;
  stderr: string;
}

export function waitForSpawnedPid(
  child: Pick<ChildProcess, "pid" | "once" | "off">,
): Promise<number | null> {
  if (typeof child.pid === "number") {
    return Promise.resolve(child.pid);
  }
  return new Promise<number | null>((resolve) => {
    const cleanup = (): void => {
      child.off("spawn", onSettled);
      child.off("error", onSettled);
      child.off("exit", onSettled);
      child.off("close", onSettled);
    };
    const onSettled = (): void => {
      cleanup();
      resolve(typeof child.pid === "number" ? child.pid : null);
    };
    child.once("spawn", onSettled);
    child.once("error", onSettled);
    child.once("exit", onSettled);
    child.once("close", onSettled);
  });
}

export function spawnProcess(
  command: string,
  args: string[],
  options?: SpawnProcessOptions,
): ChildProcess {
  const { baseEnv, env, envOverlay, ...spawnOptions } = options ?? {};
  const resolvedBaseEnv = env ?? baseEnv ?? process.env;
  const childEnv =
    options?.envMode === "internal"
      ? createPaseoInternalEnv({ ...resolvedBaseEnv, ...envOverlay })
      : createExternalCommandProcessEnv(
          command,
          resolvedBaseEnv,
          ...(envOverlay ? [envOverlay] : []),
        );

  // Shells and launch wrappers receive the original command and resolve it themselves.
  const resolvedCommand =
    spawnOptions.shell || spawnOptions.wrap
      ? command
      : resolveSpawnCommand({ command, pathValue: childEnv.PATH });

  const childOptions = { ...spawnOptions, env: childEnv, signal: options?.signal };
  let child: ChildProcess;
  if (resolvedCommand === command) {
    child = spawnCli(command, args, childOptions);
  } else {
    // Keep argv[0] as the caller wrote it. Only the file the kernel opens changes.
    child = spawnCli(resolvedCommand, args, { argv0: command, ...childOptions });
    if (hasFailedToSpawn(child)) {
      // The cached executable may have disappeared. Consume its queued error and retry the PATH
      // search.
      child.once("error", () => {});
      invalidateSpawnCommandResolution({ command, pathValue: childEnv.PATH });
      child = spawnCli(command, args, childOptions);
    } else {
      invalidateResolutionOnSpawnFailure({ child, command, pathValue: childEnv.PATH });
    }
  }
  child.once("error", (error) => {
    if (isExecutableLaunchFailure(error)) {
      invalidateExecutableCache(command);
    }
  });
  return child;
}

/**
 * Whether a spawn has already failed. Node assigns `pid` before `spawn()` returns when the
 * process started, and otherwise queues the `error` event. A child from the process launcher gets
 * its `pid` later, so a missing one there means nothing yet.
 */
function hasFailedToSpawn(child: ChildProcess): boolean {
  return child instanceof ChildProcess && child.pid === undefined;
}

interface InvalidateResolutionOnSpawnFailureOptions {
  child: ChildProcess;
  command: string;
  pathValue: string | undefined;
}

/**
 * A launcher child reports a failed start asynchronously, after the caller holds it, so it cannot
 * be retried. Its error reaches the caller, and the next spawn searches PATH again.
 */
function invalidateResolutionOnSpawnFailure(
  options: InvalidateResolutionOnSpawnFailureOptions,
): void {
  const { child, command, pathValue } = options;
  const onError = (error: Error): void => {
    child.off("spawn", onSpawn);
    if (isSpawnFailure(error)) {
      invalidateSpawnCommandResolution({ command, pathValue });
    }
  };
  const onSpawn = (): void => {
    child.off("error", onError);
  };
  child.once("error", onError);
  child.once("spawn", onSpawn);
}

function isSpawnFailure(error: Error): boolean {
  const { code, syscall } = error as NodeJS.ErrnoException;
  return (
    (code === "ENOENT" || code === "EACCES") &&
    typeof syscall === "string" &&
    syscall.startsWith("spawn")
  );
}

export async function execCommand(
  command: string,
  args: string[],
  options?: ExecCommandOptions,
): Promise<ExecCommandResult> {
  const { baseEnv, env, envOverlay } = options ?? {};
  const resolvedBaseEnv = env ?? baseEnv ?? process.env;
  const childEnv =
    options?.envMode === "internal"
      ? createPaseoInternalEnv({ ...resolvedBaseEnv, ...envOverlay })
      : createExternalCommandProcessEnv(
          command,
          resolvedBaseEnv,
          ...(envOverlay ? [envOverlay] : []),
        );

  try {
    return (await execCli(command, args, {
      cwd: options?.cwd,
      env: childEnv,
      shell: options?.shell,
      encoding: options?.encoding ?? "utf8",
      signal: options?.signal,
      killSignal: options?.killSignal,
      timeout: options?.timeout,
      maxBuffer: options?.maxBuffer,
    })) as ExecCommandResult;
  } catch (error) {
    if (isExecutableLaunchFailure(error)) {
      invalidateExecutableCache(command);
    }
    throw error;
  }
}
