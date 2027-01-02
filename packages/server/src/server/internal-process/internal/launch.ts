import { fork, type ChildProcess, type ForkOptions, type StdioOptions } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
  readonly moduleUrl?: string | URL;
  readonly tmpdir?: string;
  readonly homedir?: string;
}

export interface InternalWorkerCommandInput {
  readonly role: InternalWorkerRole;
  readonly args?: readonly string[];
  /** Base environment; defaults to `process.env`. Role policy decides isolation vs inheritance. */
  readonly env?: ProcessEnvRecord;
  /** Optional entry script override (e.g., copied terminal-worker bundle or test fixture). */
  readonly scriptPath?: string;
  /** Optional explicit Node execArgv override (e.g., pre-resolved TerminalWorkerEntry.execArgv). */
  readonly execArgv?: readonly string[];
  /** Extra Node flags prepended before the role's dev TS loader (e.g., supervisor --dev V8 flags). */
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
  /** True when Paseo substituted `process.execPath` instead of running `requestedCommand` from PATH. */
  readonly usesSelfRuntime: boolean;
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

// On Windows, CreateProcess searches `cwd` before `PATH`. If a plugin worker inherits Electron's
// install directory (`dirname(process.execPath)`), any plugin calling bare `paseo` launches
// `Paseo.exe` and steals foreground focus. Pick an explicit directory outside `execDir`.
function resolveSafeWindowsCwd(runtime?: InternalProcessRuntime): string {
  const execPath = runtime?.execPath ?? process.execPath;
  const execDir = path.win32.resolve(path.win32.dirname(execPath));
  const normalizedExecDir = normalizeWindowsDir(execDir);
  const candidates = [
    runtime?.tmpdir ?? os.tmpdir(),
    runtime?.homedir ?? os.homedir(),
    path.win32.dirname(execDir),
    path.win32.parse(execDir).root,
  ];
  for (const candidate of candidates) {
    if (candidate && normalizeWindowsDir(candidate) !== normalizedExecDir) {
      return candidate;
    }
  }
  return path.win32.parse(execDir).root;
}

function buildIsolatedWorkerEnv(
  baseEnv: ProcessEnvRecord,
  runtime?: InternalProcessRuntime,
): NodeJS.ProcessEnv {
  const env = createExternalProcessEnv(baseEnv);
  if (requiresElectronRunAsNode(runtime)) {
    env[ELECTRON_RUN_AS_NODE] = "1";
  }
  return env;
}

export function buildInternalWorkerCommand(
  input: InternalWorkerCommandInput,
): InternalWorkerCommand {
  const policy = getInternalWorkerRolePolicy(input.role);
  const scriptPath =
    input.scriptPath ?? resolveInternalWorkerEntryPath(input.role, input.runtime?.moduleUrl);
  const execArgv =
    input.execArgv !== undefined
      ? [...input.execArgv]
      : [...(input.extraExecArgv ?? []), ...tsLoaderExecArgv(scriptPath, policy.tsLoader)];
  const baseEnv = input.env ?? input.runtime?.env ?? process.env;
  const env =
    policy.envIsolation === "isolated"
      ? buildIsolatedWorkerEnv(baseEnv, input.runtime)
      : createPaseoInternalEnv(baseEnv);

  return {
    command: input.runtime?.execPath ?? process.execPath,
    args: [...execArgv, scriptPath, ...(input.args ?? [])],
    env,
  };
}

function resolveIpcWorkerCwd(
  explicitCwd: string | undefined,
  useSafeWindowsCwd: boolean,
  runtime?: InternalProcessRuntime,
): string | undefined {
  if (explicitCwd !== undefined) {
    return explicitCwd;
  }
  const platform = runtime?.platform ?? process.platform;
  if (useSafeWindowsCwd && platform === "win32") {
    return resolveSafeWindowsCwd(runtime);
  }
  return undefined;
}

function resolveIpcWorkerEnv(
  envIsolation: "inherit" | "isolated",
  explicitEnv: ProcessEnvRecord | undefined,
  runtime?: InternalProcessRuntime,
): NodeJS.ProcessEnv | undefined {
  if (envIsolation === "isolated") {
    return buildIsolatedWorkerEnv(explicitEnv ?? runtime?.env ?? process.env, runtime);
  }
  if (explicitEnv !== undefined) {
    return createPaseoInternalEnv(explicitEnv);
  }
  return undefined;
}

export function spawnInternalIpcWorker(input: SpawnInternalIpcWorkerInput): ChildProcess {
  const policy = getInternalWorkerRolePolicy(input.role);
  const scriptPath =
    input.scriptPath ?? resolveInternalWorkerEntryPath(input.role, input.runtime?.moduleUrl);
  const execArgv = [
    ...(input.extraExecArgv ?? []),
    ...tsLoaderExecArgv(scriptPath, policy.tsLoader),
  ];
  const cwd = resolveIpcWorkerCwd(input.cwd, policy.useSafeWindowsCwd, input.runtime);
  const env = resolveIpcWorkerEnv(policy.envIsolation, input.env, input.runtime);

  const options: ForkOptions = {
    execArgv,
    stdio: input.stdio,
    windowsHide: input.windowsHide ?? true,
    ...(policy.serialization !== undefined ? { serialization: policy.serialization } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(input.detached !== undefined ? { detached: input.detached } : {}),
  };

  const forkChild = input.forkImpl ?? fork;
  return forkChild(scriptPath, input.args ?? [], options);
}

export function resolveExternalJsRuntimeCommand(
  input: ExternalJsRuntimeCommandInput,
): ExternalJsRuntimeCommand {
  if (!DEFAULT_EXTERNAL_JS_RUNTIMES.has(input.requestedCommand)) {
    return {
      command: input.requestedCommand,
      args: [...input.args],
      env: input.env,
      usesSelfRuntime: false,
    };
  }

  const env: ExternalProcessEnv = requiresElectronRunAsNode(input.runtime)
    ? ({ ...input.env, [ELECTRON_RUN_AS_NODE]: "1" } as ExternalProcessEnv)
    : ({ ...input.env } as ExternalProcessEnv);

  return {
    command: input.runtime?.execPath ?? process.execPath,
    args: [...input.args],
    env,
    usesSelfRuntime: true,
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
  if (platform === "win32") {
    const modulePath = fileURLToPath(urlString, { windows: true });
    return normalizeWindowsDir(argv1) === normalizeWindowsDir(modulePath);
  }
  return path.resolve(argv1) === path.resolve(fileURLToPath(urlString));
}
