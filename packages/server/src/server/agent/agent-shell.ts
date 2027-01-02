import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

const PREFERRED_POSIX_SHELL_ORDER = [
  "bash",
  "sh",
  "dash",
  "zsh",
  "fish",
  "nu",
  "ksh",
  "mksh",
  "ash",
  "tcsh",
  "csh",
] as const;

const PREFERRED_POSIX_RANK = new Map<string, number>(
  PREFERRED_POSIX_SHELL_ORDER.map((name, index) => [name, index]),
);

const EXCLUDED_POSIX_SHELL_NAMES = new Set([
  "false",
  "git-shell",
  "nologin",
  "rbash",
  "rksh",
  "rzsh",
  "screen",
  "systemd-home-fallback-shell",
  "tmux",
  "true",
]);

const FALLBACK_POSIX_SHELLS = [
  "/bin/bash",
  "/usr/bin/bash",
  "/opt/homebrew/bin/bash",
  "/bin/sh",
  "/usr/bin/sh",
  "/bin/dash",
  "/usr/bin/dash",
  "/bin/zsh",
  "/usr/bin/zsh",
  "/opt/homebrew/bin/zsh",
  "/usr/bin/fish",
  "/bin/fish",
  "/opt/homebrew/bin/fish",
] as const;

const WINDOWS_FALLBACK_SHELLS = [
  "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
  "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  "C:\\Windows\\System32\\cmd.exe",
  "C:\\Program Files\\Git\\bin\\bash.exe",
  "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
] as const;

/** Normalize a configured agent shell path; empty or whitespace values clear the override. */
export function normalizeAgentShell(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Resolve the shell inherited from the daemon environment when no override is configured. */
export function resolveInheritedAgentShell(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform === "win32") {
    return (
      normalizeAgentShell(env.SHELL) ??
      normalizeAgentShell(env.COMSPEC) ??
      normalizeAgentShell(env.ComSpec) ??
      null
    );
  }
  return normalizeAgentShell(env.SHELL) ?? "/bin/sh";
}

export interface DiscoverAvailableAgentShellsOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  etcShellsPath?: string;
  readFile?: (filePath: string) => Promise<string>;
  isExecutable?: (filePath: string) => Promise<boolean>;
  resolveRealpath?: (filePath: string) => Promise<string>;
}

async function defaultIsExecutable(filePath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    if (platform !== "win32") {
      await access(filePath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

async function defaultResolveRealpath(filePath: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch {
    return filePath;
  }
}

function parseEtcShells(content: string): string[] {
  const shells: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("/")) shells.push(line);
  }
  return shells;
}

function shellPathPreference(shellPath: string): number {
  if (shellPath.startsWith("/bin/")) return 0;
  if (shellPath.startsWith("/usr/bin/")) return 1;
  if (shellPath.startsWith("/usr/local/bin/")) return 2;
  if (shellPath.startsWith("/opt/homebrew/bin/")) return 3;
  return 4;
}

function comparePosixShells(a: string, b: string): number {
  const baseA = path.posix.basename(a);
  const baseB = path.posix.basename(b);
  const rankA = PREFERRED_POSIX_RANK.get(baseA) ?? Number.MAX_SAFE_INTEGER;
  const rankB = PREFERRED_POSIX_RANK.get(baseB) ?? Number.MAX_SAFE_INTEGER;
  if (rankA !== rankB) return rankA - rankB;
  if (baseA !== baseB) return baseA.localeCompare(baseB);
  const prefDiff = shellPathPreference(a) - shellPathPreference(b);
  if (prefDiff !== 0) return prefDiff;
  return a.localeCompare(b);
}

async function discoverWindowsAgentShells(
  env: NodeJS.ProcessEnv,
  isExecutable: (filePath: string) => Promise<boolean>,
  resolveRealpath: (filePath: string) => Promise<string>,
): Promise<string[]> {
  const candidates = new Set<string>();
  for (const candidate of [
    normalizeAgentShell(env.SHELL),
    normalizeAgentShell(env.COMSPEC),
    normalizeAgentShell(env.ComSpec),
    ...WINDOWS_FALLBACK_SHELLS,
  ]) {
    if (candidate) candidates.add(candidate);
  }
  const deduped = new Map<string, string>();
  for (const candidate of candidates) {
    if (!(await isExecutable(candidate))) continue;
    const key = (await resolveRealpath(candidate)).toLowerCase();
    if (!deduped.has(key)) deduped.set(key, candidate);
  }
  return Array.from(deduped.values());
}

async function readEtcShellsEntries(
  etcShellsPath: string,
  readText: (filePath: string) => Promise<string>,
): Promise<string[]> {
  try {
    return parseEtcShells(await readText(etcShellsPath));
  } catch {
    return [];
  }
}

async function discoverPosixAgentShells(
  env: NodeJS.ProcessEnv,
  etcShellsPath: string,
  readText: (filePath: string) => Promise<string>,
  isExecutable: (filePath: string) => Promise<boolean>,
  resolveRealpath: (filePath: string) => Promise<string>,
): Promise<string[]> {
  const etcEntries = await readEtcShellsEntries(etcShellsPath, readText);
  const candidates = new Set<string>();
  const inherited = normalizeAgentShell(env.SHELL);
  if (inherited?.startsWith("/")) candidates.add(inherited);
  for (const entry of etcEntries) candidates.add(entry);
  for (const fallback of FALLBACK_POSIX_SHELLS) candidates.add(fallback);

  const byIdentity = new Map<string, string>();
  for (const candidate of candidates) {
    const basename = path.posix.basename(candidate);
    if (EXCLUDED_POSIX_SHELL_NAMES.has(basename)) continue;
    if (!(await isExecutable(candidate))) continue;
    const identity = `${basename}\0${await resolveRealpath(candidate)}`;
    const existing = byIdentity.get(identity);
    if (!existing || comparePosixShells(candidate, existing) < 0) {
      byIdentity.set(identity, candidate);
    }
  }

  return Array.from(byIdentity.values()).sort(comparePosixShells);
}

/**
 * Discover executable shells installed on this host for the agent shell setting.
 * Deduplicates aliases that share both basename and realpath (such as `/bin/bash` and
 * `/usr/bin/bash` on usr-merged Linux) while keeping distinct names like `/bin/sh` separate.
 */
export async function discoverAvailableAgentShells(
  options: DiscoverAvailableAgentShellsOptions = {},
): Promise<string[]> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const isExecutable =
    options.isExecutable ?? ((filePath: string) => defaultIsExecutable(filePath, platform));
  const resolveRealpath = options.resolveRealpath ?? defaultResolveRealpath;

  if (platform === "win32") {
    return discoverWindowsAgentShells(env, isExecutable, resolveRealpath);
  }

  const etcShellsPath = options.etcShellsPath ?? "/etc/shells";
  const readText = options.readFile ?? ((filePath: string) => readFile(filePath, "utf8"));
  return discoverPosixAgentShells(env, etcShellsPath, readText, isExecutable, resolveRealpath);
}

/** Check whether an env record defines `key` (case-insensitively on Windows). */
export function hasEnvKey(
  env: Readonly<Record<string, string | undefined>> | undefined,
  key: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!env) return false;
  if (platform !== "win32") {
    return env[key] !== undefined;
  }
  const lower = key.toLowerCase();
  return Object.entries(env).some(([k, v]) => k.toLowerCase() === lower && v !== undefined);
}

interface ProviderShellOverrideEntry {
  extends?: string;
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Returns true if the provider (or an ancestor via `extends`) explicitly sets `SHELL` in its
 * configured environment overrides.
 */
export function hasExplicitProviderShell(
  providerId: string,
  providers: Readonly<Record<string, ProviderShellOverrideEntry>> | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!providers) return false;
  const visited = new Set<string>();
  let current: string | undefined = providerId;
  while (current && !visited.has(current)) {
    visited.add(current);
    const entry: ProviderShellOverrideEntry | undefined = providers[current];
    if (!entry) break;
    if (hasEnvKey(entry.env, "SHELL", platform)) return true;
    current = entry.extends;
  }
  return false;
}
