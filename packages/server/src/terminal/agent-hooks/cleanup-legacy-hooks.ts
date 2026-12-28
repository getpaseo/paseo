import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { writePrivateFileAtomic } from "../../server/private-files.js";

export interface LegacyHookCleanupLogger {
  warn(bindings: Record<string, unknown>, message: string): void;
}

export interface LegacyHookCleanupOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  logger?: LegacyHookCleanupLogger;
}

export interface LegacyHookCleanupResult {
  removedConfigEntries: string[];
  removedPluginFiles: string[];
}

interface LegacyConfigTarget {
  provider: "claude" | "codex";
  configDir: string;
  configFile: string;
  configDirEnvOverride: string;
  marker: string;
  matchWindowsFields: boolean;
}

const LEGACY_CONFIG_TARGETS: readonly LegacyConfigTarget[] = [
  {
    provider: "claude",
    configDir: ".claude",
    configFile: "settings.json",
    configDirEnvOverride: "CLAUDE_CONFIG_DIR",
    marker: "hooks claude",
    matchWindowsFields: false,
  },
  {
    provider: "codex",
    configDir: ".codex",
    configFile: "hooks.json",
    configDirEnvOverride: "CODEX_HOME",
    marker: "hooks codex",
    matchWindowsFields: true,
  },
];

const LEGACY_OPENCODE_PLUGIN_FILE = "plugins/paseo-terminal-activity.js";
const LEGACY_OPENCODE_PLUGIN_MARKERS = [
  'Bun.spawn(["paseo", "hooks", "opencode"',
  "paseo hooks opencode",
] as const;

/**
 * Removes legacy terminal agent hook entries and plugin files left behind by
 * earlier Paseo versions before native OSC 7501 status replaced them.
 */
export async function cleanupLegacyTerminalAgentHooks(
  options: LegacyHookCleanupOptions = {},
): Promise<LegacyHookCleanupResult> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const logger = options.logger;
  const removedConfigEntries: string[] = [];
  const removedPluginFiles: string[] = [];

  for (const target of LEGACY_CONFIG_TARGETS) {
    const configDir = env[target.configDirEnvOverride] || path.join(homeDir, target.configDir);
    const configPath = path.join(configDir, target.configFile);
    if (await stripLegacyHookEntries(target, configPath, logger)) {
      removedConfigEntries.push(configPath);
    }
  }

  const opencodeConfigDir =
    env.OPENCODE_CONFIG_DIR ||
    path.join(env.XDG_CONFIG_HOME || path.join(homeDir, ".config"), "opencode");
  const opencodePluginPath = path.join(opencodeConfigDir, LEGACY_OPENCODE_PLUGIN_FILE);
  if (await removeLegacyOpenCodePlugin(opencodePluginPath, logger)) {
    removedPluginFiles.push(opencodePluginPath);
  }

  return { removedConfigEntries, removedPluginFiles };
}

async function stripLegacyHookEntries(
  target: LegacyConfigTarget,
  configPath: string,
  logger: LegacyHookCleanupLogger | undefined,
): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(configPath, "utf8");
  } catch (error) {
    if (isNotFoundError(error)) {
      return false;
    }
    logger?.warn(
      { err: error, provider: target.provider, configPath },
      "Failed to read legacy terminal agent hook config during cleanup",
    );
    return false;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    logger?.warn(
      { err: error, provider: target.provider, configPath },
      "Skipping malformed legacy terminal agent hook config during cleanup",
    );
    return false;
  }

  if (!isRecord(parsed) || !isRecord(parsed.hooks)) {
    return false;
  }

  let changed = false;
  const nextHooks: Record<string, unknown> = { ...parsed.hooks };
  for (const [eventName, eventValue] of Object.entries(parsed.hooks)) {
    if (!Array.isArray(eventValue)) {
      continue;
    }
    const { entries, removed } = filterEventMatchers(eventValue, target);
    if (!removed) {
      continue;
    }
    changed = true;
    if (entries.length > 0) {
      nextHooks[eventName] = entries;
    } else {
      delete nextHooks[eventName];
    }
  }

  if (!changed) {
    return false;
  }

  const nextConfig: Record<string, unknown> = { ...parsed };
  if (Object.keys(nextHooks).length > 0) {
    nextConfig.hooks = nextHooks;
  } else {
    delete nextConfig.hooks;
  }

  try {
    await writePrivateFileAtomic(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`);
    return true;
  } catch (error) {
    logger?.warn(
      { err: error, provider: target.provider, configPath },
      "Failed to update legacy terminal agent hook config during cleanup",
    );
    return false;
  }
}

function filterEventMatchers(
  matchers: unknown[],
  target: LegacyConfigTarget,
): { entries: unknown[]; removed: boolean } {
  const entries: unknown[] = [];
  let removed = false;

  for (const entry of matchers) {
    if (!isRecord(entry) || !Array.isArray(entry.hooks)) {
      entries.push(entry);
      continue;
    }

    const retainedHooks = entry.hooks.filter((hook) => !isLegacyPaseoHook(hook, target));
    if (retainedHooks.length === entry.hooks.length) {
      entries.push(entry);
      continue;
    }

    removed = true;
    if (retainedHooks.length > 0) {
      entries.push({ ...entry, hooks: retainedHooks });
    }
  }

  return { entries, removed };
}

function isLegacyPaseoHook(hook: unknown, target: LegacyConfigTarget): boolean {
  if (!isRecord(hook)) {
    return false;
  }
  if (commandContainsMarker(hook.command, target.marker)) {
    return true;
  }
  if (!target.matchWindowsFields) {
    return false;
  }
  return (
    commandContainsMarker(hook.commandWindows, target.marker) ||
    commandContainsMarker(hook.command_windows, target.marker)
  );
}

function commandContainsMarker(value: unknown, marker: string): boolean {
  return typeof value === "string" && value.includes(marker);
}

async function removeLegacyOpenCodePlugin(
  pluginPath: string,
  logger: LegacyHookCleanupLogger | undefined,
): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(pluginPath, "utf8");
  } catch (error) {
    if (isNotFoundError(error)) {
      return false;
    }
    logger?.warn(
      { err: error, provider: "opencode", pluginPath },
      "Failed to read legacy OpenCode terminal hook plugin during cleanup",
    );
    return false;
  }

  if (!LEGACY_OPENCODE_PLUGIN_MARKERS.some((marker) => raw.includes(marker))) {
    return false;
  }

  try {
    await rm(pluginPath, { force: true });
    return true;
  } catch (error) {
    logger?.warn(
      { err: error, provider: "opencode", pluginPath },
      "Failed to remove legacy OpenCode terminal hook plugin during cleanup",
    );
    return false;
  }
}

function isNotFoundError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
