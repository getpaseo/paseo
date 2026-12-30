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

interface LegacyConfigTarget {
  provider: "claude" | "codex";
  configDir: string;
  configFile: string;
  configDirEnvOverride: string;
  shellCommandPatterns: readonly RegExp[];
  windowsCommandPatterns: readonly RegExp[];
}

function buildShellCommandPatterns(provider: "claude" | "codex"): readonly RegExp[] {
  const hookCommand = `"\\$\\{PASEO_HOOK_CLI:-paseo\\}" hooks ${provider} [A-Za-z0-9_./:-]+`;
  return [
    new RegExp(`^if \\[ -n "\\$PASEO_TERMINAL_ID" \\]; then ${hookCommand}; fi$`),
    new RegExp(`^\\[ -n "\\$PASEO_TERMINAL_ID" \\] && ${hookCommand}$`),
  ];
}

function buildWindowsCommandPatterns(provider: "claude" | "codex"): readonly RegExp[] {
  const hookArgs = `hooks ${provider} [A-Za-z0-9_./:-]+`;
  const inner = `if defined PASEO_TERMINAL_ID \\(if defined PASEO_HOOK_CLI \\("%PASEO_HOOK_CLI%" ${hookArgs}\\) else \\(paseo ${hookArgs}\\)\\)`;
  return [new RegExp(`^${inner} else \\(exit /b 0\\)$`), new RegExp(`^${inner}$`)];
}

const LEGACY_CONFIG_TARGETS: readonly LegacyConfigTarget[] = [
  {
    provider: "claude",
    configDir: ".claude",
    configFile: "settings.json",
    configDirEnvOverride: "CLAUDE_CONFIG_DIR",
    shellCommandPatterns: buildShellCommandPatterns("claude"),
    windowsCommandPatterns: [],
  },
  {
    provider: "codex",
    configDir: ".codex",
    configFile: "hooks.json",
    configDirEnvOverride: "CODEX_HOME",
    shellCommandPatterns: buildShellCommandPatterns("codex"),
    windowsCommandPatterns: buildWindowsCommandPatterns("codex"),
  },
];

const LEGACY_OPENCODE_PLUGIN_FILE = "plugins/paseo-terminal-activity.js";

// Exact generated OpenCode plugin files ever shipped by Paseo (v1 and v1+v2).
const LEGACY_OPENCODE_PLUGIN_SOURCES = new Set([
  [
    "const STATUS_EVENTS = {",
    '  busy: "session.status.busy",',
    '  retry: "session.status.retry",',
    '  idle: "session.status.idle",',
    "};",
    "",
    "function paseoEventFor(event) {",
    '  if (event?.type === "permission.asked") return "permission.asked";',
    '  if (event?.type === "permission.replied") return "permission.replied";',
    '  if (event?.type !== "session.status") return null;',
    "  return STATUS_EVENTS[event?.properties?.status?.type] ?? null;",
    "}",
    "",
    "function runPaseoHook(event) {",
    "  if (!process.env.PASEO_TERMINAL_ID) return;",
    "  try {",
    '    const child = Bun.spawn(["paseo", "hooks", "opencode", event], {',
    '      stdin: "ignore",',
    '      stdout: "ignore",',
    '      stderr: "ignore",',
    "    });",
    "    void child.exited.catch(() => {});",
    "  } catch {}",
    "}",
    "",
    "export default async () => ({",
    "  event: async ({ event }) => {",
    "    const paseoEvent = paseoEventFor(event);",
    "    if (paseoEvent) runPaseoHook(paseoEvent);",
    "  },",
    "});",
    "",
  ].join("\n"),
  [
    "const V1_STATUS_EVENTS = {",
    '  busy: "session.status.busy",',
    '  retry: "session.status.retry",',
    '  idle: "session.status.idle",',
    "};",
    "",
    "const V2_EVENTS = {",
    '  "session.execution.started": "session.status.busy",',
    '  "session.execution.succeeded": "session.status.idle",',
    '  "session.execution.failed": "session.status.idle",',
    '  "session.execution.interrupted": "session.status.idle",',
    '  "permission.asked": "permission.asked",',
    '  "permission.replied": "permission.replied",',
    "};",
    "",
    "function paseoEventForV1(event) {",
    "  const type = event.type;",
    '  if (type === "permission.asked") return "permission.asked";',
    '  if (type === "permission.replied") return "permission.replied";',
    '  if (type !== "session.status") return null;',
    "  return V1_STATUS_EVENTS[event.properties.status.type] ?? null;",
    "}",
    "",
    "let pendingHook = Promise.resolve();",
    "",
    "function runPaseoHook(event) {",
    "  if (!process.env.PASEO_TERMINAL_ID) return;",
    "  pendingHook = pendingHook.then(async () => {",
    "    try {",
    '      const child = Bun.spawn(["paseo", "hooks", "opencode", event], {',
    '        stdin: "ignore",',
    '        stdout: "ignore",',
    '        stderr: "ignore",',
    "      });",
    "      await child.exited;",
    "    } catch {}",
    "  });",
    "  return pendingHook;",
    "}",
    "",
    "export default {",
    '  id: "paseo-terminal-activity",',
    "  server() {",
    "    return {",
    "      event: async ({ event }) => {",
    "        const paseoEvent = paseoEventForV1(event);",
    "        if (paseoEvent) await runPaseoHook(paseoEvent);",
    "      },",
    "    };",
    "  },",
    "  setup(ctx) {",
    "    const controller = new AbortController();",
    "    void (async () => {",
    "      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {",
    "        const paseoEvent = V2_EVENTS[event.type];",
    "        if (paseoEvent) await runPaseoHook(paseoEvent);",
    "      }",
    "    })().catch(() => {});",
    "    return () => controller.abort();",
    "  },",
    "};",
    "",
  ].join("\n"),
]);

/**
 * Removes legacy terminal agent hook entries and plugin files left behind by
 * earlier Paseo versions before native OSC 7501 status replaced them.
 */
export async function cleanupLegacyTerminalAgentHooks(
  options: LegacyHookCleanupOptions = {},
): Promise<void> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const logger = options.logger;

  for (const target of LEGACY_CONFIG_TARGETS) {
    const configDir = env[target.configDirEnvOverride] || path.join(homeDir, target.configDir);
    const configPath = path.join(configDir, target.configFile);
    await stripLegacyHookEntries(target, configPath, logger);
  }

  const opencodeConfigDir =
    env.OPENCODE_CONFIG_DIR ||
    path.join(env.XDG_CONFIG_HOME || path.join(homeDir, ".config"), "opencode");
  const opencodePluginPath = path.join(opencodeConfigDir, LEGACY_OPENCODE_PLUGIN_FILE);
  await removeLegacyOpenCodePlugin(opencodePluginPath, logger);
}

async function stripLegacyHookEntries(
  target: LegacyConfigTarget,
  configPath: string,
  logger: LegacyHookCleanupLogger | undefined,
): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(configPath, "utf8");
  } catch (error) {
    if (isNotFoundError(error)) {
      return;
    }
    logger?.warn(
      { err: error, provider: target.provider, configPath },
      "Failed to read legacy terminal agent hook config during cleanup",
    );
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    logger?.warn(
      { err: error, provider: target.provider, configPath },
      "Skipping malformed legacy terminal agent hook config during cleanup",
    );
    return;
  }

  if (!isRecord(parsed) || !isRecord(parsed.hooks)) {
    return;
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
    return;
  }

  const nextConfig: Record<string, unknown> = { ...parsed };
  if (Object.keys(nextHooks).length > 0) {
    nextConfig.hooks = nextHooks;
  } else {
    delete nextConfig.hooks;
  }

  try {
    await writePrivateFileAtomic(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`);
  } catch (error) {
    logger?.warn(
      { err: error, provider: target.provider, configPath },
      "Failed to update legacy terminal agent hook config during cleanup",
    );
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
  if (target.windowsCommandPatterns.length === 0) {
    return matchesAnyPattern(hook.command, target.shellCommandPatterns);
  }

  let matchedAny = false;
  if (hook.command !== undefined) {
    if (!matchesAnyPattern(hook.command, target.shellCommandPatterns)) {
      return false;
    }
    matchedAny = true;
  }
  for (const field of [hook.commandWindows, hook.command_windows]) {
    if (field === undefined) {
      continue;
    }
    if (!matchesAnyPattern(field, target.windowsCommandPatterns)) {
      return false;
    }
    matchedAny = true;
  }
  return matchedAny;
}

function matchesAnyPattern(value: unknown, patterns: readonly RegExp[]): boolean {
  return typeof value === "string" && patterns.some((pattern) => pattern.test(value));
}

async function removeLegacyOpenCodePlugin(
  pluginPath: string,
  logger: LegacyHookCleanupLogger | undefined,
): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(pluginPath, "utf8");
  } catch (error) {
    if (isNotFoundError(error)) {
      return;
    }
    logger?.warn(
      { err: error, provider: "opencode", pluginPath },
      "Failed to read legacy OpenCode terminal hook plugin during cleanup",
    );
    return;
  }

  const normalized = normalizePluginSource(raw);
  if (!LEGACY_OPENCODE_PLUGIN_SOURCES.has(normalized)) {
    return;
  }

  try {
    await rm(pluginPath, { force: true });
  } catch (error) {
    logger?.warn(
      { err: error, provider: "opencode", pluginPath },
      "Failed to remove legacy OpenCode terminal hook plugin during cleanup",
    );
  }
}

function normalizePluginSource(raw: string): string {
  const lf = raw.replaceAll("\r\n", "\n");
  return lf.endsWith("\n") ? lf : `${lf}\n`;
}

function isNotFoundError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
