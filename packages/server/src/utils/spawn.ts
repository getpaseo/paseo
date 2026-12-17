import type { ChildProcess } from "node:child_process";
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
  createExternalCommandProcessEnv,
  createPaseoInternalEnv,
  stripAppImageRuntimeEnv,
  stripLinuxDesktopRuntimeEnv,
  type ProcessEnvRecord,
} from "../server/paseo-env.js";

export { stripAppImageRuntimeEnv, stripLinuxDesktopRuntimeEnv };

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

  const child = spawnCli(command, args, {
    ...spawnOptions,
    env: childEnv,
    signal: options?.signal,
  });
  child.once("error", (error) => {
    if (isExecutableLaunchFailure(error)) {
      invalidateExecutableCache(command);
    }
  });
  return child;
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
