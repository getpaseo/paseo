import { fork, type ChildProcess, type ForkOptions, type StdioOptions } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRealpathAwarePathMatcher, pathExistsSync } from "../../../utils/path.js";
import {
  createExternalProcessEnv,
  createPaseoInternalEnv,
  type ExternalProcessEnv,
  type ProcessEnvRecord,
} from "../../paseo-env.js";
import {
  getInternalWorkerRolePolicy,
  resolveInternalWorkerEntryPath,
  type InternalWorkerRole,
  type InternalWorkerRolePolicy,
} from "./roles.js";
import { tsLoaderExecArgv } from "./ts-loader.js";

const ELECTRON_RUN_AS_NODE = "ELECTRON_RUN_AS_NODE";
const DEFAULT_EXTERNAL_JS_RUNTIMES = new Set(["node", "bun"]);

/** Injectable runtime snapshot for deterministic unit tests (never needed by production callers). */
export interface InternalProcessRuntime {
  readonly execPath?: string;
  readonly env?: ProcessEnvRecord;
  readonly versions?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly moduleUrl?: string | URL;
  readonly tmpdir?: string;
  readonly homedir?: string;
  readonly pathExists?: (candidate: string) => boolean;
}

export interface InternalWorkerCommandInput {
  readonly role: InternalWorkerRole;
  readonly args?: readonly string[];
  /** Base environment; defaults to `process.env`. Role policy decides isolation vs inheritance. */
  readonly env?: ProcessEnvRecord;
  /** Optional entry script override (e.g., staged terminal-worker bundle or test fixture). */
  readonly scriptPath?: string;
  /** Extra Node flags prepended before the role's dev TS loader (e.g., preload or V8 flags). */
  readonly extraExecArgv?: readonly string[];
  readonly runtime?: InternalProcessRuntime;
}

export interface InternalWorkerCommand {
  readonly command: string;
  readonly args: string[];
  readonly env: NodeJS.ProcessEnv;
}

export interface SpawnInternalIpcWorkerInput {
  readonly role: InternalWorkerRole;
  readonly args?: readonly string[];
  readonly env?: ProcessEnvRecord;
  readonly cwd?: string;
  readonly stdio: StdioOptions;
  readonly detached?: boolean;
  readonly windowsHide?: boolean;
  /** Optional entry script override (e.g., supervisor-main's resolved daemon-worker entry). */
  readonly scriptPath?: string;
  /** Extra Node flags prepended before the role's dev TS loader (e.g., supervisor --dev V8 flags). */
  readonly extraExecArgv?: readonly string[];
  /** Test seam for injecting a fork double. */
  readonly forkImpl?: typeof fork;
  readonly runtime?: InternalProcessRuntime;
}

export interface ExternalJsRuntimeCommandInput {
  /** Command requested by an external SDK/tool (e.g., `"node"`, `"bun"`, or a native binary path). */
  readonly requestedCommand: string;
  readonly args: readonly string[];
  /** Already-sanitized external environment for the third-party process. */
  readonly env: ExternalProcessEnv;
  readonly runtime?: InternalProcessRuntime;
}

export interface ExternalJsRuntimeCommand {
  readonly command: string;
  readonly args: string[];
  readonly env: ExternalProcessEnv;
  /** Spawn environment mode preserving `ELECTRON_RUN_AS_NODE=1` when required under Electron. */
  readonly envMode: "internal" | "external";
}

interface ResolvedInternalWorkerLaunch {
  readonly policy: InternalWorkerRolePolicy;
  readonly command: string;
  readonly scriptPath: string;
  readonly execArgv: string[];
  readonly env: NodeJS.ProcessEnv | undefined;
}

function requiresElectronRunAsNode(runtime?: InternalProcessRuntime): boolean {
  const versions = runtime?.versions ?? process.versions;
  const hostEnv = runtime?.env ?? process.env;
  return Boolean(versions.electron) || hostEnv[ELECTRON_RUN_AS_NODE] === "1";
}

function normalizeWindowsDir(directory: string): string {
  const resolved = path.win32.resolve(directory).toLowerCase();
  return resolved.length > 3 ? resolved.replace(/\\+$/, "") : resolved;
}

function readCurrentWorkingDirectory(runtime?: InternalProcessRuntime): string | undefined {
  if (runtime?.cwd !== undefined) {
    return runtime.cwd;
  }
  try {
    return process.cwd();
  } catch {
    return undefined;
  }
}

function resolveCandidateExistsCheck(
  runtime?: InternalProcessRuntime,
): (candidate: string) => boolean {
  if (runtime?.pathExists) {
    return runtime.pathExists;
  }
  const platform = runtime?.platform ?? process.platform;
  // When unit tests simulate win32 paths on POSIX, skip probing synthetic C:\ paths on host disk.
  if (platform !== process.platform) {
    return () => true;
  }
  return pathExistsSync;
}

// On Windows, CreateProcess searches `cwd` before `PATH`. If a plugin worker inherits Electron's
// install directory (`dirname(process.execPath)`), any plugin calling bare `paseo` launches
// `Paseo.exe` and steals foreground focus. Keep an already-safe `cwd` so relative plugin paths
// remain intact, and relocate only when `cwd` equals `execDir` (or cannot be read).
function resolveSafeWindowsCwd(runtime?: InternalProcessRuntime): string {
  const execPath = runtime?.execPath ?? process.execPath;
  const execDir = path.win32.resolve(path.win32.dirname(execPath));
  const normalizedExecDir = normalizeWindowsDir(execDir);
  const currentCwd = readCurrentWorkingDirectory(runtime);
  if (currentCwd && normalizeWindowsDir(currentCwd) !== normalizedExecDir) {
    return currentCwd;
  }

  const candidateExists = resolveCandidateExistsCheck(runtime);
  const candidates = [
    runtime?.tmpdir ?? os.tmpdir(),
    runtime?.homedir ?? os.homedir(),
    path.win32.dirname(execDir),
    path.win32.parse(execDir).root,
  ];
  for (const candidate of candidates) {
    if (
      candidate &&
      normalizeWindowsDir(candidate) !== normalizedExecDir &&
      candidateExists(candidate)
    ) {
      return candidate;
    }
  }
  return path.win32.parse(execDir).root;
}

function resolveWorkerEnv(input: {
  readonly policy: InternalWorkerRolePolicy;
  readonly explicitEnv: ProcessEnvRecord | undefined;
  readonly materializeInheritedEnv: boolean;
  readonly runtime?: InternalProcessRuntime;
}): NodeJS.ProcessEnv | undefined {
  if (input.policy.envIsolation === "isolated") {
    const baseEnv = input.explicitEnv ?? input.runtime?.env ?? process.env;
    const env = createExternalProcessEnv(baseEnv);
    if (requiresElectronRunAsNode(input.runtime)) {
      env[ELECTRON_RUN_AS_NODE] = "1";
    }
    return env;
  }
  if (input.explicitEnv !== undefined) {
    return createPaseoInternalEnv(input.explicitEnv);
  }
  if (input.materializeInheritedEnv) {
    return createPaseoInternalEnv(input.runtime?.env ?? process.env);
  }
  return undefined;
}

function resolveInternalWorkerLaunch(input: {
  readonly role: InternalWorkerRole;
  readonly scriptPath?: string;
  readonly extraExecArgv?: readonly string[];
  readonly env?: ProcessEnvRecord;
  readonly materializeInheritedEnv: boolean;
  readonly runtime?: InternalProcessRuntime;
}): ResolvedInternalWorkerLaunch {
  const policy = getInternalWorkerRolePolicy(input.role);
  const scriptPath =
    input.scriptPath ?? resolveInternalWorkerEntryPath(input.role, input.runtime?.moduleUrl);
  const execArgv = [
    ...(input.extraExecArgv ?? []),
    ...tsLoaderExecArgv(scriptPath, policy.tsLoader),
  ];
  const env = resolveWorkerEnv({
    policy,
    explicitEnv: input.env,
    materializeInheritedEnv: input.materializeInheritedEnv,
    runtime: input.runtime,
  });

  return {
    policy,
    command: input.runtime?.execPath ?? process.execPath,
    scriptPath,
    execArgv,
    env,
  };
}

function resolveIpcWorkerCwd(input: {
  readonly explicitCwd: string | undefined;
  readonly useSafeWindowsCwd: boolean;
  readonly runtime?: InternalProcessRuntime;
}): string | undefined {
  if (input.explicitCwd !== undefined) {
    return input.explicitCwd;
  }
  const platform = input.runtime?.platform ?? process.platform;
  if (input.useSafeWindowsCwd && platform === "win32") {
    return resolveSafeWindowsCwd(input.runtime);
  }
  return undefined;
}

export function buildInternalWorkerCommand(
  input: InternalWorkerCommandInput,
): InternalWorkerCommand {
  const launch = resolveInternalWorkerLaunch({
    role: input.role,
    scriptPath: input.scriptPath,
    extraExecArgv: input.extraExecArgv,
    env: input.env,
    materializeInheritedEnv: true,
    runtime: input.runtime,
  });

  return {
    command: launch.command,
    args: [...launch.execArgv, launch.scriptPath, ...(input.args ?? [])],
    env: launch.env ?? createPaseoInternalEnv(process.env),
  };
}

export function spawnInternalIpcWorker(input: SpawnInternalIpcWorkerInput): ChildProcess {
  const launch = resolveInternalWorkerLaunch({
    role: input.role,
    scriptPath: input.scriptPath,
    extraExecArgv: input.extraExecArgv,
    env: input.env,
    materializeInheritedEnv: false,
    runtime: input.runtime,
  });
  const cwd = resolveIpcWorkerCwd({
    explicitCwd: input.cwd,
    useSafeWindowsCwd: launch.policy.useSafeWindowsCwd,
    runtime: input.runtime,
  });

  const options: ForkOptions = {
    execArgv: launch.execArgv,
    stdio: input.stdio,
    windowsHide: input.windowsHide ?? true,
    ...(launch.policy.serialization !== undefined
      ? { serialization: launch.policy.serialization }
      : {}),
    ...(launch.env !== undefined ? { env: launch.env } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(input.detached !== undefined ? { detached: input.detached } : {}),
  };

  const forkChild = input.forkImpl ?? fork;
  return forkChild(launch.scriptPath, input.args ?? [], options);
}

export function resolveExternalJsRuntimeCommand(
  input: ExternalJsRuntimeCommandInput,
): ExternalJsRuntimeCommand {
  if (!DEFAULT_EXTERNAL_JS_RUNTIMES.has(input.requestedCommand)) {
    return {
      command: input.requestedCommand,
      args: [...input.args],
      env: input.env,
      envMode: "external",
    };
  }

  const needsElectronNodeMode = requiresElectronRunAsNode(input.runtime);
  const env: ExternalProcessEnv = needsElectronNodeMode
    ? ({ ...input.env, [ELECTRON_RUN_AS_NODE]: "1" } as ExternalProcessEnv)
    : ({ ...input.env } as ExternalProcessEnv);

  return {
    command: input.runtime?.execPath ?? process.execPath,
    args: [...input.args],
    env,
    envMode: needsElectronNodeMode ? "internal" : "external",
  };
}

export function shouldAutoStartScriptEntry(
  moduleUrl: string | URL,
  runtime?: Pick<InternalProcessRuntime, "argv" | "platform">,
): boolean {
  const argv1 = (runtime?.argv ?? process.argv)[1];
  if (!argv1) {
    return false;
  }
  const urlString = typeof moduleUrl === "string" ? moduleUrl : moduleUrl.href;
  if (!urlString.startsWith("file:")) {
    return false;
  }
  const platform = runtime?.platform ?? process.platform;
  const modulePath =
    platform === "win32" ? fileURLToPath(urlString, { windows: true }) : fileURLToPath(urlString);
  const resolvedArgv = platform === "win32" ? path.win32.resolve(argv1) : path.resolve(argv1);
  const resolvedModule =
    platform === "win32" ? path.win32.resolve(modulePath) : path.resolve(modulePath);
  return createRealpathAwarePathMatcher(resolvedModule)(resolvedArgv);
}
