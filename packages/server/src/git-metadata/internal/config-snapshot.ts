import { readdir } from "node:fs/promises";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Logger } from "pino";
import { INJECTED_GIT_CONFIG_ENTRIES } from "../../utils/git-repository-discovery.js";
import type { GitCommandResult, RunGitCommand } from "../../utils/run-git-command.js";
import { resolveIncludeConfigPath } from "./config-include-parser.js";
import { ownRetainedString } from "./own-retained-string.js";
import { READ_ONLY_GIT_ENV } from "./read-only-git-env.js";
import { sortGitRemoteNames } from "./ref-name.js";

export type GitConfigLogger = Pick<Logger, "trace" | "warn"> & Partial<Pick<Logger, "debug">>;

/**
 * Normalizes a Git config key to match `git config --list -z` canonicalization:
 * section and variable name are lowercased while the subsection (everything between
 * the first and last dot, if any) keeps its exact case.
 */
export function normalizeGitConfigKey(key: string): string {
  const firstDot = key.indexOf(".");
  if (firstDot === -1) {
    return ownRetainedString(key.toLowerCase());
  }
  const lastDot = key.lastIndexOf(".");
  if (firstDot === lastDot) {
    return ownRetainedString(key.toLowerCase());
  }
  const section = key.slice(0, firstDot).toLowerCase();
  const subsection = key.slice(firstDot + 1, lastDot);
  const variable = key.slice(lastDot + 1).toLowerCase();
  return ownRetainedString(`${section}.${subsection}.${variable}`);
}

/**
 * Immutable snapshot of one `git config --list --show-origin -z` invocation.
 * Preserves Git's last-value-wins semantics, valueless boolean keys, case-sensitive
 * subsections (`branch.<name>.*`, `remote.<name>.*`), `includeIf`, `~/.gitconfig`,
 * and `config.worktree` because Git itself produces the listing.
 */
export class GitConfigSnapshot {
  private readonly values: ReadonlyMap<string, string | null>;
  private readonly sortedRemotes: readonly string[];

  constructor(values: ReadonlyMap<string, string | null>, remotes: Iterable<string>) {
    this.values = values;
    this.sortedRemotes = sortGitRemoteNames(remotes);
  }

  /**
   * Matches `readGitConfigValue` (`git config --get <key>` trimmed, empty -> null).
   */
  get(key: string): string | null {
    const raw = this.values.get(normalizeGitConfigKey(key));
    if (raw === undefined || raw === null) {
      return null;
    }
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  has(key: string): boolean {
    return this.values.has(normalizeGitConfigKey(key));
  }

  /**
   * Returns the raw stored value without collapsing `""` to `null`:
   * `undefined` when absent, `null` for valueless keys, and `string` (including `""`) when set.
   */
  getRaw(key: string): string | null | undefined {
    return this.values.get(normalizeGitConfigKey(key));
  }

  /**
   * Configured remote names sorted longest-first (then lexicographically), matching
   * `readRemotes` in `worktree-base-ref.ts`.
   */
  getRemotes(): string[] {
    return [...this.sortedRemotes];
  }
}

/**
 * Evaluates a boolean Git config key following Git's `git_config_bool` semantics:
 * valueless keys (`getRaw(key) === null`), `"true"`, `"yes"`, `"on"`,
 * and non-zero integers are true; absent, `"false"`, `"no"`, `"off"`, `"0"`, and `""`
 * are false. Unrecognized values return `defaultOnUnknown` (default `true` to fail safe).
 */
export function isGitConfigBoolEnabled(input: {
  readonly config: GitConfigSnapshot;
  readonly key: string;
  readonly defaultOnUnknown?: boolean;
}): boolean {
  const { config, key, defaultOnUnknown = true } = input;
  const raw = config.getRaw(key);
  if (raw === undefined) {
    return false;
  }
  if (raw === null) {
    // Valueless boolean key (e.g. `[extensions]\n\tworktreeConfig`) is true in Git.
    return true;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "" || normalized === "false" || normalized === "no" || normalized === "off") {
    return false;
  }
  if (normalized === "true" || normalized === "yes" || normalized === "on") {
    return true;
  }
  if (/^-?\d+$/.test(normalized)) {
    return Number(normalized) !== 0;
  }
  return defaultOnUnknown;
}

export interface ParsedGitConfigWithOrigin {
  readonly snapshot: GitConfigSnapshot;
  /** Resolved file paths for every `file:` origin reported by Git, in Git's read order. */
  readonly originFiles: readonly string[];
  /** Resolved paths of `[include]` targets (`include.path`). */
  readonly includeTargets: readonly string[];
  /** Resolved paths of `[includeIf ...]` targets (`includeif.*.path`). */
  readonly conditionalIncludeTargets: readonly string[];
  /** True if any `includeif.*` key appeared in Git's output. */
  readonly hasConditionalInclude: boolean;
  /** True if any `includeif.onbranch:*` key appeared in Git's output. */
  readonly hasOnBranchInclude: boolean;
  /** True if any entry came from a non-file origin (`command line:`, `blob:`, `standard input:`). */
  readonly hasNonFileOrigin: boolean;
  /** True if an include path used unsupported `~user/` expansion. */
  readonly hasUnsupportedInclude: boolean;
}

interface RecordedConfigEntry {
  readonly canonicalKey: string;
  readonly value: string | null;
}

function recordConfigEntry(input: {
  readonly entry: string;
  readonly values: Map<string, string | null>;
  readonly remotes: Set<string>;
}): RecordedConfigEntry {
  const { entry, values, remotes } = input;
  const newlineIndex = entry.indexOf("\n");
  const rawKey = newlineIndex === -1 ? entry : entry.slice(0, newlineIndex);
  const rawValue = newlineIndex === -1 ? null : entry.slice(newlineIndex + 1);
  const canonicalKey = normalizeGitConfigKey(rawKey);
  const ownedValue = rawValue === null ? null : ownRetainedString(rawValue);
  values.set(canonicalKey, ownedValue);

  const firstDot = canonicalKey.indexOf(".");
  const lastDot = canonicalKey.lastIndexOf(".");
  if (firstDot > 0 && lastDot > firstDot && canonicalKey.slice(0, firstDot) === "remote") {
    const remoteName = canonicalKey.slice(firstDot + 1, lastDot);
    if (remoteName.length > 0) {
      remotes.add(ownRetainedString(remoteName));
    }
  }
  return { canonicalKey, value: ownedValue };
}

/**
 * Constant `-c` overrides injected by `runGitCommand` (`resolveGitLaunch`) on every Git
 * subprocess. They are identical across every call and worktree, so they do not represent
 * caller-specific or environment-specific `command line:` overrides.
 */
const PASEO_INJECTED_COMMAND_LINE_CONFIG: ReadonlyMap<string, string> = new Map(
  INJECTED_GIT_CONFIG_ENTRIES.map(([key, value]) => [normalizeGitConfigKey(key), value]),
);

function isPaseoInjectedCommandLineEntry(input: {
  readonly origin: string;
  readonly canonicalKey: string;
  readonly value: string | null;
}): boolean {
  if (input.origin !== "command line:") {
    return false;
  }
  const expected = PASEO_INJECTED_COMMAND_LINE_CONFIG.get(input.canonicalKey);
  return expected !== undefined && input.value === expected;
}

function isOnBranchIncludeKey(canonicalKey: string): boolean {
  if (!canonicalKey.startsWith("includeif.")) {
    return false;
  }
  return canonicalKey.slice("includeif.".length).toLowerCase().startsWith("onbranch:");
}

function addUniquePath(list: string[], seen: Set<string>, pathValue: string): void {
  if (!seen.has(pathValue)) {
    seen.add(pathValue);
    list.push(pathValue);
  }
}

function classifyOriginField(input: {
  readonly origin: string;
  readonly canonicalKey: string;
  readonly value: string | null;
  readonly cwd: string;
}): { readonly originFile: string | null; readonly isNonFileOrigin: boolean } {
  const { origin, canonicalKey, value, cwd } = input;
  if (origin.startsWith("file:")) {
    const rawOriginPath = origin.slice("file:".length);
    if (rawOriginPath.length > 0) {
      return { originFile: ownRetainedString(resolve(cwd, rawOriginPath)), isNonFileOrigin: false };
    }
    return { originFile: null, isNonFileOrigin: true };
  }
  return {
    originFile: null,
    isNonFileOrigin: !isPaseoInjectedCommandLineEntry({ origin, canonicalKey, value }),
  };
}

export interface ParseGitConfigListWithOriginOptions {
  readonly stdout: string;
  readonly cwd: string;
  readonly home: string;
}

/**
 * Parses `git config --list --show-origin -z` output where each record is two NUL-terminated
 * fields (`<origin>\0<key>\n<value>\0` or `<origin>\0<key>\0`). Detaches all retained strings
 * via `ownRetainedString` so multi-hundred-KB `.git/config` stdout buffers are never pinned in V8.
 */
export function parseGitConfigListWithOriginZ(
  input: ParseGitConfigListWithOriginOptions,
): ParsedGitConfigWithOrigin {
  const { stdout, cwd, home } = input;
  const values = new Map<string, string | null>();
  const remotes = new Set<string>();
  const originFiles: string[] = [];
  const seenOriginFiles = new Set<string>();
  const includeTargets: string[] = [];
  const seenIncludeTargets = new Set<string>();
  const conditionalIncludeTargets: string[] = [];
  const seenConditionalIncludeTargets = new Set<string>();
  let hasConditionalInclude = false;
  let hasOnBranchInclude = false;
  let hasNonFileOrigin = false;
  let hasUnsupportedInclude = false;

  let cursor = 0;
  while (cursor < stdout.length) {
    const originEnd = stdout.indexOf("\0", cursor);
    if (originEnd === -1) {
      break;
    }
    const origin = stdout.slice(cursor, originEnd);
    cursor = originEnd + 1;

    const entryEnd = stdout.indexOf("\0", cursor);
    const entry = entryEnd === -1 ? stdout.slice(cursor) : stdout.slice(cursor, entryEnd);
    cursor = entryEnd === -1 ? stdout.length : entryEnd + 1;

    if (!entry) {
      continue;
    }

    const { canonicalKey, value } = recordConfigEntry({ entry, values, remotes });
    const { originFile, isNonFileOrigin } = classifyOriginField({
      origin,
      canonicalKey,
      value,
      cwd,
    });
    if (originFile) {
      addUniquePath(originFiles, seenOriginFiles, originFile);
    }
    hasNonFileOrigin ||= isNonFileOrigin;

    const isConditional = canonicalKey.startsWith("includeif.");
    hasConditionalInclude ||= isConditional;
    hasOnBranchInclude ||= isConditional && isOnBranchIncludeKey(canonicalKey);

    const isIncludePath = canonicalKey === "include.path";
    const isConditionalIncludePath = isConditional && canonicalKey.endsWith(".path");
    if ((isIncludePath || isConditionalIncludePath) && value) {
      const target = resolveIncludeConfigPath({
        includePath: value,
        baseDir: originFile ? dirname(originFile) : cwd,
        home,
      });
      if (target === null) {
        hasUnsupportedInclude = true;
      } else if (isIncludePath) {
        addUniquePath(includeTargets, seenIncludeTargets, target);
      } else {
        addUniquePath(conditionalIncludeTargets, seenConditionalIncludeTargets, target);
      }
    }
  }

  return {
    snapshot: new GitConfigSnapshot(values, remotes),
    originFiles,
    includeTargets,
    conditionalIncludeTargets,
    hasConditionalInclude,
    hasOnBranchInclude,
    hasNonFileOrigin,
    hasUnsupportedInclude,
  };
}

/**
 * Legacy Git repositories can define remotes as files inside `<commonDir>/remotes/` or
 * `<commonDir>/branches/` instead of `.git/config`. Both directories are absent in modern
 * repos (`ENOENT`), so checking them costs zero subprocesses and preserves full `git remote`
 * compatibility if present.
 */
export async function hasLegacyGitRemotesDir(gitCommonDir: string | null): Promise<boolean> {
  if (!gitCommonDir) {
    return false;
  }
  for (const subdir of ["remotes", "branches"]) {
    try {
      const entries = await readdir(join(gitCommonDir, subdir));
      if (entries.some((entry) => !entry.startsWith("."))) {
        return true;
      }
    } catch {
      // Directory absent or unreadable; modern repos have neither directory.
    }
  }
  return false;
}

export interface ReadGitConfigListWithOriginOptions {
  readonly cwd: string;
  readonly runGit: RunGitCommand;
  readonly home: string;
  readonly logger?: GitConfigLogger;
}

export async function readGitConfigListWithOrigin(
  options: ReadGitConfigListWithOriginOptions,
): Promise<ParsedGitConfigWithOrigin | null> {
  let result: GitCommandResult;
  try {
    result = await options.runGit(["config", "--list", "--show-origin", "-z"], {
      cwd: options.cwd,
      envOverlay: READ_ONLY_GIT_ENV,
      logger: options.logger,
    });
  } catch {
    return null;
  }
  if (result.truncated) {
    return null;
  }
  return parseGitConfigListWithOriginZ({
    stdout: result.stdout,
    cwd: options.cwd,
    home: options.home,
  });
}

export async function readGitConfigSnapshot(
  cwd: string,
  runGit: RunGitCommand,
  logger?: GitConfigLogger,
): Promise<GitConfigSnapshot | null> {
  const parsed = await readGitConfigListWithOrigin({
    cwd,
    runGit,
    home: os.homedir(),
    logger,
  });
  return parsed ? parsed.snapshot : null;
}
