import { realpath, lstat, readFile, rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import pLimit from "p-limit";
import { writeFileAtomic } from "../server/atomic-file.js";
import { areEquivalentPaths, getRelativePathInsideRoot } from "./path.js";

async function normalizeAbsolute(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

// Resolve a path that does not exist yet (the normal case for a worktree
// destination): realpath the nearest existing ancestor, then append the
// missing tail. A plain resolve() would let a symlinked parent smuggle
// the destination past the denylist — e.g. <repo>/alias -> <repo>/.git.
async function normalizeCandidatePath(path: string): Promise<string> {
  let current = resolve(path);
  const missing: string[] = [];
  while (!(await pathExists(current))) {
    missing.unshift(basename(current));
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  const resolvedAncestor = await normalizeAbsolute(current);
  return missing.length > 0 ? join(resolvedAncestor, ...missing) : resolvedAncestor;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// A plugin archive must record ownership before a sibling archive tests whether it can prune.
const updateProjectDirectory = pLimit(1);

async function inspectWorktreeProjectDirectory(worktreePath: string, worktreesBaseRoot: string) {
  const parent = dirname(worktreePath);
  const info = await lstat(parent, { bigint: true });
  if (!info.isDirectory()) return null;

  const [directory, base] = await Promise.all([realpath(parent), realpath(worktreesBaseRoot)]);
  if (!areEquivalentPaths(dirname(directory), base)) return null;

  return {
    directory,
    // Keep ownership outside the directory so a plugin can still remove it when empty.
    ownershipFile: join(base, `.${basename(directory)}.paseo-worktree-owner`),
    // A replacement directory at the same path has its own ownership.
    identity: `${info.dev}:${info.ino}:${info.birthtimeNs}`,
  };
}

export async function preserveWorktreeProjectDirectory(
  worktreePath: string,
  worktreesBaseRoot: string,
): Promise<void> {
  await updateProjectDirectory(async () => {
    const project = await inspectWorktreeProjectDirectory(worktreePath, worktreesBaseRoot).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      },
    );
    if (project) await writeFileAtomic(project.ownershipFile, project.identity);
  });
}

export async function removeEmptyWorktreeProjectDirectory(options: {
  worktreePath: string;
  projectWorktreesRoot: string;
  worktreesBaseRoot: string;
}): Promise<void> {
  const { worktreePath, projectWorktreesRoot, worktreesBaseRoot } = options;
  await updateProjectDirectory(async () => {
    try {
      if (!(await lstat(projectWorktreesRoot)).isDirectory()) return;

      const project = await inspectWorktreeProjectDirectory(worktreePath, worktreesBaseRoot);
      if (
        !project ||
        !areEquivalentPaths(project.directory, await realpath(projectWorktreesRoot))
      ) {
        return;
      }

      const owner = await readFile(project.ownershipFile, "utf8").catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        },
      );
      if (owner === project.identity) return;

      await rmdir(project.directory);
      if (owner !== null) await rm(project.ownershipFile, { force: true });
    } catch (error) {
      // An occupied or inaccessible parent does not make the completed archive fail.
      if (!(error instanceof Error && "code" in error && typeof error.code === "string")) {
        throw error;
      }
    }
  });
}

/**
 * Validate a worktree destination. Throws
 * with the reason on any violation; returns the normalized absolute path.
 */
export async function validateWorktreePath(options: {
  candidate: string;
  repoPath: string;
  /** The worktree manager already created the destination, so it is expected to exist. */
  allowExistingPath?: boolean;
}): Promise<string> {
  const { candidate, repoPath, allowExistingPath = false } = options;
  if (!isAbsolute(candidate)) {
    throw new Error(`The returned path is relative: ${candidate}. Use an absolute path.`);
  }
  const normalized = await normalizeCandidatePath(candidate);
  const normalizedRepoPath = await normalizeAbsolute(repoPath);

  if (normalized === parse(normalized).root) {
    throw new Error("The filesystem root cannot be a worktree destination");
  }
  if (normalized === (await normalizeAbsolute(homedir()))) {
    throw new Error("The user's home directory cannot be a worktree destination");
  }
  if (normalized === normalizedRepoPath) {
    throw new Error("The repository root cannot be a worktree destination");
  }
  if (
    [normalized, resolve(candidate)].some((path) =>
      path
        .split(sep)
        .some((part) => (process.platform === "win32" ? part.toLowerCase() : part) === ".git"),
    )
  ) {
    throw new Error(`The returned path is inside a .git directory: ${normalized}`);
  }
  const relativeToCandidate = getRelativePathInsideRoot(normalized, normalizedRepoPath);
  if (relativeToCandidate !== null && relativeToCandidate !== "") {
    throw new Error(`The returned path is an ancestor of the repository: ${normalized}`);
  }
  if (!allowExistingPath && ((await pathExists(normalized)) || (await pathExists(candidate)))) {
    throw new Error(
      `The returned path already exists: ${normalized}. Paseo creates the returned path.`,
    );
  }
  return normalized;
}
