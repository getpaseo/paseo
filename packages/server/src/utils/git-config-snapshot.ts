import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "pino";
import { READ_ONLY_GIT_ENV } from "../server/checkout-git-utils.js";
import type { RunGitCommand } from "./run-git-command.js";

/**
 * Normalizes a Git config key to match `git config --list -z` canonicalization:
 * section and variable name are lowercased while the subsection (everything between
 * the first and last dot, if any) keeps its exact case.
 */
export function normalizeGitConfigKey(key: string): string {
  const firstDot = key.indexOf(".");
  if (firstDot === -1) {
    return key.toLowerCase();
  }
  const lastDot = key.lastIndexOf(".");
  if (firstDot === lastDot) {
    return key.toLowerCase();
  }
  const section = key.slice(0, firstDot).toLowerCase();
  const subsection = key.slice(firstDot + 1, lastDot);
  const variable = key.slice(lastDot + 1).toLowerCase();
  return `${section}.${subsection}.${variable}`;
}

/**
 * Immutable snapshot of one `git config --list -z` invocation.
 * Preserves Git's last-value-wins semantics, valueless boolean keys, case-sensitive
 * subsections (`branch.<name>.*`, `remote.<name>.*`), `includeIf`, `~/.gitconfig`,
 * and `config.worktree` because Git itself produces the listing.
 */
export class GitConfigSnapshot {
  private readonly values: ReadonlyMap<string, string | null>;
  private readonly sortedRemotes: readonly string[];

  constructor(values: ReadonlyMap<string, string | null>, remotes: Iterable<string>) {
    this.values = values;
    this.sortedRemotes = Array.from(new Set(remotes)).sort(
      (a, b) => b.length - a.length || a.localeCompare(b),
    );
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
   * Configured remote names sorted longest-first (then lexicographically), matching
   * `readRemotes` in `worktree-base-ref.ts`.
   */
  getRemotes(): string[] {
    return [...this.sortedRemotes];
  }
}

/**
 * Parses `git config --list -z` output where entries are NUL-terminated and each entry
 * is either `key\nvalue` (value may contain newlines) or `key` (valueless boolean).
 */
export function parseGitConfigListZ(stdout: string): GitConfigSnapshot {
  const values = new Map<string, string | null>();
  const remotes = new Set<string>();

  let start = 0;
  while (start < stdout.length) {
    const end = stdout.indexOf("\0", start);
    const entry = end === -1 ? stdout.slice(start) : stdout.slice(start, end);
    start = end === -1 ? stdout.length : end + 1;
    if (!entry) {
      continue;
    }

    const newlineIndex = entry.indexOf("\n");
    const rawKey = newlineIndex === -1 ? entry : entry.slice(0, newlineIndex);
    const value = newlineIndex === -1 ? null : entry.slice(newlineIndex + 1);
    const canonicalKey = normalizeGitConfigKey(rawKey);
    values.set(canonicalKey, value);

    const firstDot = canonicalKey.indexOf(".");
    const lastDot = canonicalKey.lastIndexOf(".");
    if (firstDot > 0 && lastDot > firstDot && canonicalKey.slice(0, firstDot) === "remote") {
      const remoteName = canonicalKey.slice(firstDot + 1, lastDot);
      if (remoteName.length > 0) {
        remotes.add(remoteName);
      }
    }
  }

  return new GitConfigSnapshot(values, remotes);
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

export async function readGitConfigSnapshot(
  cwd: string,
  runGit: RunGitCommand,
  logger?: Pick<Logger, "trace" | "warn">,
): Promise<GitConfigSnapshot | null> {
  try {
    const { stdout } = await runGit(["config", "--list", "-z"], {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
      logger,
    });
    return parseGitConfigListZ(stdout);
  } catch {
    return null;
  }
}
