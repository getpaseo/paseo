import type { Stats } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ownRetainedString } from "./own-retained-string.js";
import { trimGitSpace } from "./ref-name.js";
import {
  getErrnoCode,
  isMissingEntryError,
  MAX_GITFILE_BYTES,
  readSafeUtf8File,
} from "./safe-file-read.js";

const ASCII_PADDING = " \t\v\f\r";
const MAX_ANCESTOR_DEPTH = 64;

export const REFTABLE_HEAD_TARGET = "refs/heads/.invalid";

export interface ResolvedGitDirs {
  readonly gitDir: string;
  readonly commonDir: string;
}

export interface ValidatedGitDirs extends ResolvedGitDirs {
  readonly worktreeRoot: string;
}

/**
 * Matches Git's `read_gitfile_gently`: `gitdir:` must start the first line of the file,
 * and only the first line counts. Uses linear ASCII padding trimming.
 */
export function parseGitdirMarkerPayload(content: string): string | null {
  const payload = content.match(/^gitdir:([^\n]*)/i)?.[1];
  if (payload === undefined) {
    return null;
  }
  let start = 0;
  let end = payload.length;
  while (start < end && ASCII_PADDING.includes(payload[start])) {
    start += 1;
  }
  while (end > start && ASCII_PADDING.includes(payload[end - 1])) {
    end -= 1;
  }
  if (start === end) {
    return null;
  }
  return ownRetainedString(payload.slice(start, end));
}

async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolves a relative git pointer (`.git` `gitdir:` or `commondir`) trying the logical base
 * first (preserving Windows `subst` drives), then falling back to `realpath(baseDir)` so `..`
 * through a symlinked worktree matches OS/Git resolution.
 */
async function resolveRelativeGitDir(baseDir: string, pointer: string): Promise<string | null> {
  if (isAbsolute(pointer)) {
    return (await isDirectory(pointer)) ? ownRetainedString(pointer) : null;
  }
  const logical = resolve(baseDir, pointer);
  if (await isDirectory(logical)) {
    return ownRetainedString(logical);
  }
  const physicalBase = await realpath(baseDir).catch(() => null);
  if (physicalBase && physicalBase !== baseDir) {
    const physical = resolve(physicalBase, pointer);
    if (physical !== logical && (await isDirectory(physical))) {
      return ownRetainedString(physical);
    }
  }
  return null;
}

/**
 * Resolves `<gitDir>/commondir` (if present) into the repository's shared common directory.
 * Returns `gitDir` when `commondir` is absent or empty; returns `null` when unreadable or invalid.
 */
export async function resolveGitCommonDir(gitDir: string): Promise<string | null> {
  const outcome = await readSafeUtf8File(join(gitDir, "commondir"), {
    maxBytes: MAX_GITFILE_BYTES,
  });
  if (outcome.kind === "missing") {
    return ownRetainedString(gitDir);
  }
  if (outcome.kind !== "ok") {
    return null;
  }
  const pointer = trimGitSpace(outcome.text);
  if (pointer.length === 0) {
    return ownRetainedString(gitDir);
  }
  return resolveRelativeGitDir(gitDir, pointer);
}

async function resolveGitDirFromDotGitEntry(
  worktreeRoot: string,
  dotGitPath: string,
  dotGitStat: Stats,
): Promise<string | null> {
  if (dotGitStat.isDirectory()) {
    return ownRetainedString(dotGitPath);
  }
  if (!dotGitStat.isFile()) {
    return null;
  }

  const outcome = await readSafeUtf8File(dotGitPath, { maxBytes: MAX_GITFILE_BYTES });
  if (outcome.kind === "directory") {
    // Handle race or Windows EISDIR when `.git` is actually a directory.
    return ownRetainedString(dotGitPath);
  }
  if (outcome.kind === "unreadable") {
    // On Windows, opening a `.git` directory as a file can surface EPERM/EACCES.
    if (await isDirectory(dotGitPath)) {
      return ownRetainedString(dotGitPath);
    }
    return null;
  }
  if (outcome.kind !== "ok") {
    return null;
  }

  const pointer = parseGitdirMarkerPayload(outcome.text);
  if (!pointer) {
    return null;
  }
  return resolveRelativeGitDir(worktreeRoot, pointer);
}

/**
 * Resolves `{ gitDir, commonDir }` directly from a known worktree root's `.git` entry.
 * Handles `.git` directories (including symlinked `.git` dirs), `.git` gitfiles (linked
 * worktrees, submodules, `--separate-git-dir`), and `<gitDir>/commondir`.
 */
export async function resolveGitDirsFromWorktreeRoot(
  worktreeRoot: string,
): Promise<ResolvedGitDirs | null> {
  const normalizedRoot = resolve(worktreeRoot);
  const dotGitPath = join(normalizedRoot, ".git");
  let dotGitStat: Stats;
  try {
    dotGitStat = await stat(dotGitPath);
  } catch (error) {
    const code = getErrnoCode(error);
    if (isMissingEntryError(error) || code === "EISDIR") {
      return null;
    }
    return null;
  }

  const gitDir = await resolveGitDirFromDotGitEntry(normalizedRoot, dotGitPath, dotGitStat);
  if (!gitDir) {
    return null;
  }
  const commonDir = await resolveGitCommonDir(gitDir);
  if (!commonDir) {
    return null;
  }
  return { gitDir, commonDir };
}

/**
 * Walks upward from `startDir` (resolving symlinks via `realpath` with logical fallback)
 * to locate an enclosing `.git` worktree root. Stops immediately on a broken `.git` marker
 * so an outer repository is never misattributed.
 */
export async function resolveGitDirsFromAncestors(
  startDir: string,
): Promise<ValidatedGitDirs | null> {
  let current: string;
  try {
    current = await realpath(startDir);
  } catch {
    current = resolve(startDir);
  }

  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    const dotGitPath = join(current, ".git");
    let dotGitExists = false;
    try {
      await lstat(dotGitPath);
      dotGitExists = true;
    } catch (error) {
      if (!isMissingEntryError(error)) {
        return null;
      }
    }

    if (dotGitExists) {
      const resolved = await resolveGitDirsFromWorktreeRoot(current);
      if (!resolved) {
        return null;
      }
      return {
        worktreeRoot: ownRetainedString(current),
        gitDir: resolved.gitDir,
        commonDir: resolved.commonDir,
      };
    }

    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }

  return null;
}

/**
 * Checks whether a repository uses Git's `reftable` ref backend by probing `<commonDir>/reftable`
 * (and `<gitDir>/reftable` when distinct). Fails closed (`"unreadable"`) on transient stat errors.
 */
export async function detectReftableStorage(
  dirs: ResolvedGitDirs,
): Promise<"reftable" | "files" | "unreadable"> {
  const candidates =
    dirs.gitDir === dirs.commonDir
      ? [join(dirs.commonDir, "reftable")]
      : [join(dirs.commonDir, "reftable"), join(dirs.gitDir, "reftable")];

  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (info.isDirectory()) {
        return "reftable";
      }
    } catch (error) {
      if (!isMissingEntryError(error)) {
        return "unreadable";
      }
    }
  }
  return "files";
}
