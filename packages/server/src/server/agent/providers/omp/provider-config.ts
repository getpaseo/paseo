import { constants, existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";

import type { AgentMode } from "../../agent-sdk-types.js";
import type { ProviderRuntimeSettings } from "../../provider-launch-config.js";

const DEFAULT_OMP_MODE_ID = "full";
const DEFAULT_OMP_READY_TIMEOUT_MS = 20_000;
const DEFAULT_OMP_RPC_TIMEOUT_MS = 60_000;

export const MIN_SUPPORTED_OMP_VERSION = "16.3.9";

export const OMP_MODES = [
  {
    id: "full",
    label: "Full Access",
    description: "Launches OMP with yolo approval mode so tools run without prompts.",
    icon: "ShieldOff",
    colorTier: "dangerous",
    permissionTier: "dangerous",
    isUnattended: true,
  },
  {
    id: "write",
    label: "Write Approval",
    description: "Launches OMP with write approval mode - reads are free, writes require approval.",
    icon: "ShieldAlert",
    colorTier: "moderate",
    permissionTier: "moderate",
  },
  {
    id: "ask",
    label: "Always Ask",
    description: "Launches OMP with always-ask approval mode for write and exec tools.",
    icon: "ShieldCheck",
    colorTier: "safe",
    permissionTier: "safe",
  },
] satisfies AgentMode[];

export const OmpProviderOptionsSchema = z
  .object({
    // Composer control, not a runtime option: the session reads it and asks OMP to match.
    fast_mode: z.boolean().optional(),
    sessionDir: z.string().min(1).optional(),
    rpcTimeoutMs: z.number().int().positive().optional(),
    smolModel: z.string().min(1).optional(),
    slowModel: z.string().min(1).optional(),
    planModel: z.string().min(1).optional(),
  })
  .strict();

export interface OmpRuntimeOptions {
  sessionDir?: string;
  readyTimeoutMs: number;
  rpcTimeoutMs: number;
}

export interface OmpModelRoles {
  smolModel?: string;
  slowModel?: string;
  planModel?: string;
}

export function resolveOmpLaunchMode(
  modeId: string | undefined,
  modelRoles: OmpModelRoles = {},
): { modeId: string; extraArgs: string[] } {
  const modelRoleArgs = resolveOmpModelRoleArgs(modelRoles);
  switch (modeId ?? DEFAULT_OMP_MODE_ID) {
    case "full":
      return { modeId: "full", extraArgs: ["--approval-mode", "yolo", ...modelRoleArgs] };
    case "write":
      return {
        modeId: "write",
        extraArgs: ["--approval-mode", "write", ...modelRoleArgs],
      };
    case "ask":
      return {
        modeId: "ask",
        extraArgs: ["--approval-mode", "always-ask", ...modelRoleArgs],
      };
    default:
      throw new Error(`Unsupported OMP mode '${modeId}'`);
  }
}

function resolveOmpModelRoleArgs(modelRoles: OmpModelRoles): string[] {
  const args: string[] = [];
  if (modelRoles.smolModel) args.push("--smol", modelRoles.smolModel);
  if (modelRoles.slowModel) args.push("--slow", modelRoles.slowModel);
  if (modelRoles.planModel) args.push("--plan", modelRoles.planModel);
  return args;
}

export function readOmpCommandProfile(
  command: ProviderRuntimeSettings["command"],
): string | undefined {
  if (command?.mode !== "replace") return undefined;
  let profile: string | undefined;
  for (let index = 1; index < command.argv.length; index += 1) {
    const arg = command.argv[index]!;
    if (arg === "--") break;
    if (arg === "--profile") {
      const value = command.argv[++index];
      if (!value || value.startsWith("-")) throw new Error("--profile requires a profile name");
      profile = value;
    } else if (arg.startsWith("--profile=")) {
      profile = arg.slice("--profile=".length);
      if (!profile) throw new Error("--profile requires a profile name");
    }
  }
  return profile;
}

export function resolveOmpProfile(env: NodeJS.ProcessEnv): string | undefined {
  const profile = (env.OMP_PROFILE ?? env.PI_PROFILE)?.trim();
  if (!profile || profile === "default") return undefined;
  if (
    profile === "." ||
    profile === ".." ||
    profile.endsWith(".") ||
    !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(profile) ||
    /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i.test(profile)
  ) {
    throw new Error(`Invalid OMP profile "${profile}"`);
  }
  return profile;
}

export interface OmpDiagnosticPaths {
  profile: string;
  configRoot: string;
  agentDir: string;
  agentDb: string;
  xdgDataRoot: string;
  xdgStateRoot: string;
  xdgCacheRoot: string;
}

export function resolveOmpDiagnosticPaths(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): OmpDiagnosticPaths {
  const profile = resolveOmpProfile(env) ?? "default";
  const baseConfigRoot = join(home, env.PI_CONFIG_DIR || ".omp");
  const configRoot =
    profile === "default" ? baseConfigRoot : join(baseConfigRoot, "profiles", profile);
  const defaultAgentDir = join(configRoot, "agent");
  const agentDir =
    profile === "default" && env.PI_CODING_AGENT_DIR
      ? resolve(env.PI_CODING_AGENT_DIR)
      : defaultAgentDir;
  const xdgSupported = platform === "linux" || platform === "darwin";
  const resolveXdgRoot = (variable: "XDG_DATA_HOME" | "XDG_STATE_HOME" | "XDG_CACHE_HOME") => {
    const base = env[variable];
    if (!xdgSupported || agentDir !== defaultAgentDir || !base) return undefined;
    const appRoot = join(base, "omp");
    const candidate = profile === "default" ? appRoot : join(appRoot, "profiles", profile);
    return existsSync(candidate) ? candidate : undefined;
  };
  const xdgDataRoot = resolveXdgRoot("XDG_DATA_HOME") ?? configRoot;
  const xdgStateRoot = resolveXdgRoot("XDG_STATE_HOME") ?? configRoot;
  const xdgCacheRoot = resolveXdgRoot("XDG_CACHE_HOME") ?? configRoot;

  return {
    profile,
    configRoot,
    agentDir,
    agentDb: join(xdgDataRoot === configRoot ? agentDir : xdgDataRoot, "agent.db"),
    xdgDataRoot,
    xdgStateRoot,
    xdgCacheRoot,
  };
}

export async function resolveOmpBlobDirectory(options: {
  env: NodeJS.ProcessEnv;
  cwd: string;
  commandProfile?: string;
}): Promise<string> {
  const { cwd, commandProfile } = options;
  const env = { ...options.env };
  if (commandProfile !== undefined) env.OMP_PROFILE = commandProfile;
  const home = homedir();
  const { agentDir, configRoot } = resolveOmpDiagnosticPaths(env, home);
  // OMP fills empty launch variables from these files before resolving storage paths.
  for (const directory of new Set([cwd, agentDir, configRoot, home])) {
    const fileEnv = await readOmpDotenv(join(directory, ".env"));
    env.XDG_DATA_HOME ||= fileEnv.XDG_DATA_HOME;
    env.PI_CODING_AGENT_DIR ||= fileEnv.OMP_CODING_AGENT_DIR ?? fileEnv.PI_CODING_AGENT_DIR;
    env.PI_CONFIG_DIR ||= fileEnv.OMP_CONFIG_DIR ?? fileEnv.PI_CONFIG_DIR;
  }
  return join(dirname(resolveOmpDiagnosticPaths(env, home).agentDb), "blobs");
}

async function readOmpDotenv(file: string): Promise<NodeJS.ProcessEnv> {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) return {};
      return parseEnv(await handle.readFile("utf8"));
    } finally {
      await handle.close();
    }
  } catch {
    // OMP ignores missing and unreadable dotenv files.
    return {};
  }
}

export function formatOmpVersionSupport(versionOutput: string): string {
  const match = versionOutput.match(/(\d+)\.(\d+)\.(\d+)\b/);
  if (!match) return `unknown (minimum ${MIN_SUPPORTED_OMP_VERSION})`;
  const installed = [Number(match[1]), Number(match[2]), Number(match[3])];
  const minimum = MIN_SUPPORTED_OMP_VERSION.split(".").map(Number);
  const supported =
    installed[0]! > minimum[0]! ||
    (installed[0] === minimum[0] &&
      (installed[1]! > minimum[1]! ||
        (installed[1] === minimum[1]! && installed[2]! >= minimum[2]!)));
  return `${match[1]}.${match[2]}.${match[3]} (${supported ? "supported" : "unsupported"}; minimum ${MIN_SUPPORTED_OMP_VERSION})`;
}

export function resolveOmpProviderOptions(providerOptions: unknown): {
  runtimeOptions: OmpRuntimeOptions;
  modelRoles: OmpModelRoles;
} {
  const options = OmpProviderOptionsSchema.parse(providerOptions ?? {});
  const configuredRpcTimeoutMs = options.rpcTimeoutMs;
  return {
    runtimeOptions: {
      sessionDir: options.sessionDir,
      readyTimeoutMs: configuredRpcTimeoutMs ?? DEFAULT_OMP_READY_TIMEOUT_MS,
      rpcTimeoutMs: configuredRpcTimeoutMs ?? DEFAULT_OMP_RPC_TIMEOUT_MS,
    },
    modelRoles: {
      ...(options.smolModel ? { smolModel: options.smolModel } : {}),
      ...(options.slowModel ? { slowModel: options.slowModel } : {}),
      ...(options.planModel ? { planModel: options.planModel } : {}),
    },
  };
}

export function mergeOmpRuntimeSettings(
  base: ProviderRuntimeSettings | undefined,
  override: ProviderRuntimeSettings | undefined,
): ProviderRuntimeSettings | undefined {
  if (!base && !override) return undefined;
  return {
    command: override?.command ?? base?.command,
    env: base?.env || override?.env ? { ...base?.env, ...override?.env } : undefined,
    disallowedTools:
      base?.disallowedTools || override?.disallowedTools
        ? [...(base?.disallowedTools ?? []), ...(override?.disallowedTools ?? [])]
        : undefined,
  };
}
