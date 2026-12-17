import type { ChildProcess } from "node:child_process";
import {
  spawnProcess as spawnCli,
  execCommand as execCli,
  type SpawnProcessOptions as CliSpawnOptions,
} from "@getpaseo/plugin/server";
import {
  createExternalCommandProcessEnv,
  createPaseoInternalEnv,
  stripAppImageRuntimeEnv,
  stripLinuxDesktopRuntimeEnv,
  type ProcessEnvRecord,
} from "../server/paseo-env.js";

import {
  attachLaunchErrorMapping,
  NEUTRAL_SPAWN_CWD,
  planNeutralCwdExec,
  planNeutralCwdSpawn,
  readExecLaunchError,
  resolveTargetArgv,
  usesNeutralCwdLaunch,
} from "./neutral-cwd-spawn.js";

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

  const { cwd, wrap, shell, stdio } = spawnOptions;
  if (usesNeutralCwdLaunch(cwd) && spawnOptions.argv0 === undefined) {
    const targetArgv = wrap ? [...wrap, command, ...args] : resolveTargetArgv(command, args, shell);
    const plan = planNeutralCwdSpawn(cwd, targetArgv, stdio);
    if (plan) {
      const child = spawnCli(plan.command, plan.args, {
        ...spawnOptions,
        wrap: undefined,
        shell: false,
        cwd: NEUTRAL_SPAWN_CWD,
        stdio: plan.stdio,
        env: childEnv,
        signal: options?.signal,
      });
      return attachLaunchErrorMapping(child, plan, command, args);
    }
  }

  return spawnCli(command, args, {
    ...spawnOptions,
    env: childEnv,
    signal: options?.signal,
  });
}

async function execInNeutralCwd(
  command: string,
  args: string[],
  cwd: string,
  childEnv: NodeJS.ProcessEnv,
  options: ExecCommandOptions | undefined,
): Promise<ExecCommandResult> {
  const plan = planNeutralCwdExec(cwd, resolveTargetArgv(command, args, options?.shell));
  try {
    return (await execCli(plan.command, plan.args, {
      cwd: NEUTRAL_SPAWN_CWD,
      env: childEnv,
      shell: false,
      encoding: options?.encoding ?? "utf8",
      signal: options?.signal,
      killSignal: options?.killSignal,
      timeout: options?.timeout,
      maxBuffer: options?.maxBuffer,
    })) as ExecCommandResult;
  } catch (error) {
    throw readExecLaunchError(error, command, args) ?? error;
  }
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

  const cwd = options?.cwd;
  if (usesNeutralCwdLaunch(cwd)) {
    return execInNeutralCwd(command, args, cwd, childEnv, options);
  }

  return execCli(command, args, {
    cwd,
    env: childEnv,
    shell: options?.shell,
    encoding: options?.encoding ?? "utf8",
    signal: options?.signal,
    killSignal: options?.killSignal,
    timeout: options?.timeout,
    maxBuffer: options?.maxBuffer,
  }) as Promise<ExecCommandResult>;
}
