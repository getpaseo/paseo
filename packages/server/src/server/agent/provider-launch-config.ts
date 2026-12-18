import type { LaunchWrap } from "../../utils/launch-wrap.js";
import { isAbsolute } from "node:path";
import {
  executableExists,
  findExecutable,
  findInstalledExecutable,
} from "../../executable-resolution/executable-resolution.js";
import {
  createExternalProcessEnv,
  RUNTIME_CONTROL_ENV_KEYS,
  type ProcessEnvRecord,
  type ExternalProcessEnv,
} from "../paseo-env.js";
export {
  AgentProviderRuntimeSettingsMapSchema,
  ProviderCommandSchema,
  ProviderOverrideSchema,
  ProviderOverridesSchema,
  ProviderProfileModelSchema,
  ProviderRuntimeSettingsSchema,
  type AgentProviderRuntimeSettingsMap,
  type ProviderCommand,
  type ProviderOverride,
  type ProviderOverrides,
  type ProviderProfileModel,
  type ProviderRuntimeSettings,
} from "@getpaseo/protocol/provider-config";
import {
  ProviderOverrideSchema,
  ProviderOverridesSchema,
  ProviderRuntimeSettingsSchema,
  type ProviderCommand,
  type ProviderOverride,
  type ProviderOverrides,
  type ProviderRuntimeSettings,
} from "@getpaseo/protocol/provider-config";

export interface ProviderCommandPrefix {
  command: string;
  args: string[];
}

export type ProviderLaunchSource = "default" | "append" | "override";

export interface ResolvedProviderLaunch {
  command: string;
  args: string[];
  source: ProviderLaunchSource;
  /** Finalized provider environment from createProviderEnv(), ready for child execution. */
  env: ExternalProcessEnv;
}

export interface ProviderLaunchAvailability {
  available: boolean;
  resolvedPath: string | null;
}

export class DefaultProviderExecutableNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DefaultProviderExecutableNotFoundError";
  }
}

export async function defaultProviderExecutableError(
  command: string,
  notFoundMessage: string,
  findAdditionalInstalledExecutable?: () => Promise<string | null>,
): Promise<Error> {
  const installedPath =
    (await findInstalledExecutable(command)) ?? (await findAdditionalInstalledExecutable?.());
  return installedPath
    ? new Error(`Command '${command}' was found but could not start`)
    : new DefaultProviderExecutableNotFoundError(notFoundMessage);
}

export interface ProviderLaunchDefault {
  command: string;
  resolvePath?: (env: ExternalProcessEnv, options?: { probe?: boolean }) => Promise<string | null>;
}

function normalizeLaunchDefault(
  defaultBinary: string | ProviderLaunchDefault,
): ProviderLaunchDefault {
  if (typeof defaultBinary === "string") {
    return { command: defaultBinary };
  }
  return defaultBinary;
}

async function resolveLaunchPath(
  command: string,
  env: ExternalProcessEnv,
  options?: { probe?: boolean },
): Promise<string | null> {
  const found = await findExecutable(command, {
    env,
    envMode: "internal",
    probe: options?.probe,
  });
  if (found) {
    return found;
  }
  if (options?.probe !== false && isAbsolute(command)) {
    return executableExists(command);
  }
  return null;
}

async function resolveDefaultLaunchPath(
  defaultBinary: ProviderLaunchDefault,
  env: ExternalProcessEnv,
  options?: { probe?: boolean },
): Promise<string | null> {
  return defaultBinary.resolvePath
    ? await defaultBinary.resolvePath(env, options)
    : await resolveLaunchPath(defaultBinary.command, env, options);
}

export interface ResolveProviderLaunchOptions {
  env?: ExternalProcessEnv;
  runtimeSettings?: ProviderRuntimeSettings;
  defaultBinary?: string | ProviderLaunchDefault;
}

export async function resolveProviderLaunch({
  runtimeSettings,
  env = createProviderEnv({ runtimeSettings }),
  defaultBinary,
}: ResolveProviderLaunchOptions): Promise<ResolvedProviderLaunch> {
  const commandConfig = runtimeSettings?.command;
  if (commandConfig?.mode === "replace") {
    const command = commandConfig.argv[0];
    return {
      command,
      args: commandConfig.argv.slice(1),
      env,
      source: "override",
    };
  }

  if (defaultBinary === undefined) {
    throw new Error("defaultBinary is required when provider command is not replaced");
  }
  const normalizedDefault = normalizeLaunchDefault(defaultBinary);
  const args = commandConfig?.mode === "append" ? [...(commandConfig.args ?? [])] : [];
  return {
    command: normalizedDefault.command,
    args,
    env,
    source: commandConfig?.mode === "append" ? "append" : "default",
  };
}

export async function checkProviderLaunchAvailable(
  launch: ResolvedProviderLaunch,
  defaultBinary?: ProviderLaunchDefault,
  options?: { probe?: boolean; wrap?: LaunchWrap },
): Promise<ProviderLaunchAvailability> {
  // A wrapper may interpret a readable script without the executable bit.
  if (options?.wrap && isAbsolute(launch.command)) {
    const resolvedPath = executableExists(launch.command);
    return { available: resolvedPath !== null, resolvedPath };
  }
  const lookup = { probe: options?.wrap ? false : options?.probe };
  const resolvedPath =
    defaultBinary && launch.source !== "override"
      ? await resolveDefaultLaunchPath(defaultBinary, launch.env, lookup)
      : await resolveLaunchPath(launch.command, launch.env, lookup);
  return {
    available: resolvedPath !== null,
    resolvedPath,
  };
}

export async function resolveProviderCommandPrefix(
  commandConfig: ProviderCommand | undefined,
  resolveDefaultCommand: () => string | Promise<string>,
): Promise<ProviderCommandPrefix> {
  if (commandConfig?.mode === "replace") {
    const launch = await resolveProviderLaunch({
      runtimeSettings: { command: commandConfig },
    });
    return {
      command: launch.command,
      args: launch.args,
    };
  }

  const defaultCommand = await resolveDefaultCommand();
  const launch = await resolveProviderLaunch({
    runtimeSettings: { command: commandConfig },
    defaultBinary: {
      command: defaultCommand,
      resolvePath: async () => defaultCommand,
    },
  });
  return {
    command: launch.command,
    args: launch.args,
  };
}

let cachedShellEnv: Record<string, string> | null = null;

export function resolveShellEnv(): Record<string, string> {
  if (cachedShellEnv) {
    return cachedShellEnv;
  }
  cachedShellEnv = { ...process.env } as Record<string, string>;
  return cachedShellEnv;
}

export function migrateProviderSettings(
  raw: Record<string, unknown>,
  builtinProviderIds: string[],
): ProviderOverrides {
  const migrated: Record<string, ProviderOverride> = {};
  const builtinProviderIdSet = new Set(builtinProviderIds);

  for (const [providerId, value] of Object.entries(raw)) {
    const parsedNew = ProviderOverrideSchema.safeParse(value);
    if (parsedNew.success) {
      migrated[providerId] = parsedNew.data;
      continue;
    }

    const parsedOld = ProviderRuntimeSettingsSchema.safeParse(value);
    if (!parsedOld.success) {
      continue;
    }

    const nextEntry: ProviderOverride = {};
    const command = parsedOld.data.command;
    if (command?.mode === "append") {
      continue;
    }
    if (command?.mode === "replace") {
      nextEntry.command = command.argv;
    }
    if (parsedOld.data.env) {
      nextEntry.env = parsedOld.data.env;
    }
    if (!builtinProviderIdSet.has(providerId) && nextEntry.extends === undefined) {
      delete nextEntry.extends;
    }
    migrated[providerId] = nextEntry;
  }

  return ProviderOverridesSchema.parse(migrated);
}

// Env vars that indicate a running Claude Code session. If the daemon itself is
// launched from inside Claude Code (e.g. by a Paseo agent), these leak into
// child processes and cause "cannot be launched inside another session" errors.
const PARENT_SESSION_ENV_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_AGENT_SDK_VERSION",
];

export interface ProviderEnvOptions {
  baseEnv?: ProcessEnvRecord;
  runtimeSettings?: ProviderRuntimeSettings;
  overlays?: Array<ProcessEnvRecord | undefined>;
  platform?: NodeJS.Platform;
}

export interface ProviderEnvSpec {
  env: ExternalProcessEnv;
  envMode: "internal";
}

const LOOPBACK_NO_PROXY_HOSTS = ["127.0.0.1", "localhost", "::1"] as const;

function normalizeNoProxyEntry(entry: string): string {
  const trimmed = entry.trim().toLowerCase();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function mergeLoopbackNoProxyValue(existing: string | undefined): string {
  const entries = (existing ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const normalized = new Set(entries.map(normalizeNoProxyEntry));
  if (normalized.has("*")) {
    return entries.join(",");
  }
  for (const host of LOOPBACK_NO_PROXY_HOSTS) {
    if (!normalized.has(host)) {
      entries.push(host);
      normalized.add(host);
    }
  }
  return entries.join(",");
}

function applyLoopbackNoProxy(
  envOverlay: ProcessEnvRecord,
  baseEnv: ProcessEnvRecord,
  platform: NodeJS.Platform = process.platform,
): void {
  const merged: ProcessEnvRecord = { ...baseEnv, ...envOverlay };

  if (platform === "win32") {
    const matchingKeys = Object.keys(merged).filter(
      (key) => key.toLowerCase() === "no_proxy" && merged[key] !== undefined,
    );
    if (matchingKeys.length === 0) {
      envOverlay.NO_PROXY = mergeLoopbackNoProxyValue(undefined);
      return;
    }
    const activeKey = matchingKeys[matchingKeys.length - 1]!;
    for (const key of matchingKeys) {
      if (key !== activeKey) {
        envOverlay[key] = undefined;
      }
    }
    envOverlay[activeKey] = mergeLoopbackNoProxyValue(merged[activeKey]);
    return;
  }

  const upperValue = merged.NO_PROXY;
  const lowerValue = merged.no_proxy;
  if (upperValue !== undefined) {
    envOverlay.NO_PROXY = mergeLoopbackNoProxyValue(upperValue);
  }
  if (lowerValue !== undefined) {
    const mergedLower = mergeLoopbackNoProxyValue(lowerValue);
    envOverlay.no_proxy = mergedLower;
    if (upperValue === undefined) {
      envOverlay.NO_PROXY = mergedLower;
    }
  }
  if (upperValue === undefined && lowerValue === undefined) {
    envOverlay.NO_PROXY = mergeLoopbackNoProxyValue(undefined);
  }
}

function collectProviderEnvOverlays(
  runtimeSettings: ProviderRuntimeSettings | undefined,
  overlays: Array<ProcessEnvRecord | undefined>,
): ProcessEnvRecord[] {
  return [runtimeSettings?.env, ...overlays].filter(
    (overlay): overlay is ProcessEnvRecord => !!overlay,
  );
}

export function createProviderEnvSpec(options: ProviderEnvOptions = {}): ProviderEnvSpec {
  // Provider env is finalized here so spawning cannot scrub explicit user settings again.
  return { env: createProviderEnv(options), envMode: "internal" };
}

function normalizeWindowsSearchKeys(input: ProcessEnvRecord): ProcessEnvRecord {
  const result: ProcessEnvRecord = {};
  for (const [key, value] of Object.entries(input)) {
    const upper = key.toUpperCase();
    result[upper === "PATH" || upper === "PATHEXT" ? upper : key] = value;
  }
  return result;
}

export function createProviderEnv(options: ProviderEnvOptions = {}): ExternalProcessEnv {
  const overlays = collectProviderEnvOverlays(options.runtimeSettings, options.overlays ?? []);
  const windows = (options.platform ?? process.platform) === "win32";
  const base = options.baseEnv ?? process.env;
  const baseEnv = windows ? normalizeWindowsSearchKeys(base) : base;
  const envOverlay: ProcessEnvRecord = Object.assign(
    {},
    ...(windows ? overlays.map(normalizeWindowsSearchKeys) : overlays),
  );
  applyLoopbackNoProxy(envOverlay, baseEnv, options.platform);
  const env = createExternalProcessEnv(baseEnv, envOverlay);
  for (const key of RUNTIME_CONTROL_ENV_KEYS) {
    const configured = options.runtimeSettings?.env?.[key];
    if (configured !== undefined) {
      env[key] = configured;
    }
  }
  for (const key of PARENT_SESSION_ENV_VARS) {
    delete env[key];
  }
  return env;
}

/**
 * Sanitizes a sparse session env overlay without injecting unrelated base env defaults
 * (such as `NO_PROXY` when the overlay did not set one) so callers merging it over a
 * resolved provider launch environment preserve the launch environment's existing values.
 */
export function sanitizeProviderEnvOverlay(
  overlay: ProcessEnvRecord | undefined,
  platform: NodeJS.Platform = process.platform,
): ExternalProcessEnv {
  const envOverlay: ProcessEnvRecord =
    platform === "win32" ? normalizeWindowsSearchKeys(overlay ?? {}) : { ...overlay };
  for (const key of PARENT_SESSION_ENV_VARS) {
    envOverlay[key] = undefined;
  }
  const hasExplicitNoProxy = Object.entries(envOverlay).some(
    ([key, value]) => key.toLowerCase() === "no_proxy" && value !== undefined,
  );
  if (hasExplicitNoProxy) {
    applyLoopbackNoProxy(envOverlay, {}, platform);
  }
  return createExternalProcessEnv({}, envOverlay);
}

export function buildProviderUsageLaunch(
  defaultBinary: string,
  runtimeSettings: ProviderRuntimeSettings | undefined,
  env: Record<string, string>,
): import("@getpaseo/plugin/server/provider").ProviderLaunch {
  const commandConfig = runtimeSettings?.command;
  if (commandConfig?.mode === "replace") {
    return {
      command: commandConfig.argv[0],
      args: commandConfig.argv.slice(1),
      env,
    };
  }
  if (commandConfig?.mode === "append") {
    return {
      command: defaultBinary,
      args: [...(commandConfig.args ?? [])],
      env,
    };
  }
  return {
    command: defaultBinary,
    args: [],
    env,
  };
}

export async function isProviderCommandAvailable(
  commandConfig: ProviderCommand | undefined,
  resolveDefaultCommand: () => string | Promise<string>,
): Promise<boolean> {
  try {
    if (commandConfig?.mode === "replace") {
      const launch = await resolveProviderLaunch({
        runtimeSettings: { command: commandConfig },
      });
      const availability = await checkProviderLaunchAvailable(launch);
      return availability.available;
    }

    const defaultCommand = await resolveDefaultCommand();
    const defaultBinary = {
      command: defaultCommand,
      resolvePath: async () => defaultCommand,
    };
    const launch = await resolveProviderLaunch({
      runtimeSettings: { command: commandConfig },
      defaultBinary,
    });
    const availability = await checkProviderLaunchAvailable(launch, defaultBinary);
    return availability.available;
  } catch {
    return false;
  }
}
