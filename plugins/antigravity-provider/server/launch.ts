import { homedir } from "node:os";
import path from "node:path";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";

const GEMINI_DIR_FLAGS = ["--gemini-dir", "--gemini_dir"] as const;
const APP_DATA_DIR_FLAGS = ["--app-data-dir", "--app_data_dir"] as const;
const DIRECTORY_VALUE_FLAGS = new Set<string>([...GEMINI_DIR_FLAGS, ...APP_DATA_DIR_FLAGS]);
const DEFAULT_APP_DATA_DIR_NAME = "antigravity-cli";

function readCliFlagValue(args: readonly string[], names: readonly string[]): string | undefined {
  let result: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (names.includes(arg)) {
      if (index + 1 < args.length) {
        result = args[index + 1]!;
        index += 1;
      }
      continue;
    }
    for (const name of names) {
      const prefix = `${name}=`;
      if (arg.startsWith(prefix)) {
        result = arg.slice(prefix.length);
      }
    }
  }
  return result;
}

function hasRemoteAgentFlag(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--remote-agent" || arg === "--remote_agent") return true;
    if (arg.startsWith("--remote-agent=") || arg.startsWith("--remote_agent=")) {
      const value = arg
        .slice(arg.indexOf("=") + 1)
        .trim()
        .toLowerCase();
      if (value !== "false" && value !== "0") return true;
    }
  }
  return false;
}

function resolveGeminiDir(home: string, geminiDirFlag: string | undefined): string {
  if (!geminiDirFlag) return path.resolve(home, ".gemini");
  return path.isAbsolute(geminiDirFlag)
    ? path.resolve(geminiDirFlag)
    : path.resolve(home, geminiDirFlag);
}

/**
 * Finds the index of the `acp` subcommand while skipping values passed to known directory flags.
 */
export function findAcpSubcommandIndex(args: readonly string[]): number {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (DIRECTORY_VALUE_FLAGS.has(arg)) {
      index += 1;
      continue;
    }
    if (arg === "acp") return index;
  }
  return -1;
}

/**
 * Resolves Antigravity's local app data directory from launch flags and environment, matching
 * `agy acp` defaults (`~/.gemini/antigravity-cli`). Returns `null` for `--remote-agent` launches.
 */
export function resolveAntigravityAppDataDir(
  launch: Pick<ProviderLaunch, "args" | "env">,
): string | null {
  if (hasRemoteAgentFlag(launch.args)) return null;
  const geminiDirFlag = readCliFlagValue(launch.args, GEMINI_DIR_FLAGS)?.trim();
  const appDataDirFlag = readCliFlagValue(launch.args, APP_DATA_DIR_FLAGS)?.trim();
  const home = launch.env.HOME || launch.env.USERPROFILE || homedir();

  if (appDataDirFlag && path.isAbsolute(appDataDirFlag)) {
    return path.resolve(appDataDirFlag);
  }
  const geminiDir = resolveGeminiDir(home, geminiDirFlag);

  if (appDataDirFlag) {
    return path.resolve(geminiDir, appDataDirFlag);
  }
  const rawHome = launch.env.ANTIGRAVITY_HOME?.trim();
  if (!geminiDirFlag && rawHome) {
    const resolved = path.resolve(rawHome);
    return path.dirname(resolved) === resolved
      ? path.resolve(resolved, DEFAULT_APP_DATA_DIR_NAME)
      : resolved;
  }
  return path.resolve(geminiDir, DEFAULT_APP_DATA_DIR_NAME);
}

/**
 * Translates `ANTIGRAVITY_HOME` (the app data directory) into `agy`'s `--gemini_dir` (and
 * relative `--app_data_dir` when the folder name is not `antigravity-cli`), because `agy` ignores
 * `ANTIGRAVITY_HOME`. Returns an empty array when any explicit `--gemini_dir` / `--gemini-dir` or
 * `--app_data_dir` / `--app-data-dir` value is already present or `ANTIGRAVITY_HOME` is unset,
 * matching `resolveAntigravityAppDataDir` precedence.
 */
export function resolveAntigravityHomeFlags(
  launch: Pick<ProviderLaunch, "args" | "env">,
): string[] {
  const explicitGeminiDir = readCliFlagValue(launch.args, GEMINI_DIR_FLAGS)?.trim();
  const explicitAppDataDir = readCliFlagValue(launch.args, APP_DATA_DIR_FLAGS)?.trim();
  if (explicitGeminiDir || explicitAppDataDir) return [];
  const rawHome = launch.env.ANTIGRAVITY_HOME?.trim();
  if (!rawHome) return [];
  const appDataDir = path.resolve(rawHome);
  const parentDir = path.dirname(appDataDir);
  const baseName = path.basename(appDataDir);
  if (!baseName || parentDir === appDataDir) {
    return [`--gemini_dir=${appDataDir}`];
  }
  const flags = [`--gemini_dir=${parentDir}`];
  if (baseName !== DEFAULT_APP_DATA_DIR_NAME) {
    flags.push(`--app_data_dir=${baseName}`);
  }
  return flags;
}

/**
 * Inserts `ANTIGRAVITY_HOME`-derived flags before the `acp` subcommand so both `agy acp` and
 * `agy -p /usage` share the same top-level prefix, while preserving any leading runtime wrapper
 * args such as `[script.cjs, "acp"]`. Top-level flags before the subcommand only accept underscore
 * spellings (`--gemini_dir`, `--app_data_dir`), whereas `acp` also accepts hyphenated spellings
 * after the subcommand.
 */
export function resolveAntigravityLaunchArgs(
  launch: Pick<ProviderLaunch, "args" | "env">,
): string[] {
  const flags = resolveAntigravityHomeFlags(launch);
  if (flags.length === 0) return [...launch.args];
  const acpIndex = findAcpSubcommandIndex(launch.args);
  if (acpIndex < 0) return [...flags, ...launch.args];
  return [...launch.args.slice(0, acpIndex), ...flags, ...launch.args.slice(acpIndex)];
}

/**
 * Builds the `agy -p /usage --output-format json` argument list for a provider launch. Preserves
 * pre-`acp` arguments (including any `ANTIGRAVITY_HOME`-derived flags) and hoists explicit
 * directory flags passed after `acp` into top-level underscore form before `-p`. Returns `null`
 * if the launch does not contain the `acp` subcommand.
 */
export function resolveAntigravityUsageArgs(
  launch: Pick<ProviderLaunch, "args" | "env">,
): string[] | null {
  const resolvedArgs = resolveAntigravityLaunchArgs(launch);
  const acpIndex = findAcpSubcommandIndex(resolvedArgs);
  if (acpIndex < 0) return null;
  const preAcpArgs = resolvedArgs.slice(0, acpIndex);
  const postAcpArgs = resolvedArgs.slice(acpIndex + 1);
  const hoistedFlags: string[] = [];
  const postGeminiDir = readCliFlagValue(postAcpArgs, GEMINI_DIR_FLAGS)?.trim();
  const postAppDataDir = readCliFlagValue(postAcpArgs, APP_DATA_DIR_FLAGS)?.trim();
  if (postGeminiDir) hoistedFlags.push(`--gemini_dir=${postGeminiDir}`);
  if (postAppDataDir) hoistedFlags.push(`--app_data_dir=${postAppDataDir}`);
  return [...preAcpArgs, ...hoistedFlags, "-p", "/usage", "--output-format", "json"];
}
