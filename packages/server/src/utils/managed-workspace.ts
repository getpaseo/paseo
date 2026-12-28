import { realpath as realpathCb } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ProcessEnvRecord } from "../server/paseo-env.js";
import {
  getRealpathAwareRelativePath,
  getRealpathAwareRelativePathAsync,
  getRelativePathInsideRoot,
} from "./path.js";
import type { RunGitCommand } from "./run-git-command.js";

const realpathNative = promisify(realpathCb.native);

const MANAGED_WORKSPACES_DIR = "workspaces";
const MANAGED_WORKSPACE_ID_PATTERN = /^wks_[a-f0-9]{16}$/;
const MAX_CACHED_WORKSPACES_ROOTS = 64;

interface CachedWorkspacesRootPaths {
  resolved: string;
  ceilingDirectories: string[];
}

// Positive-only bounded cache for `<paseoHome>/workspaces` realpath resolution.
// Avoids repeated `realpath(workspacesRoot)` syscalls on every git spawn while
// never caching ENOENT so a newly created workspaces directory is seen immediately.
const workspacesRootRealpathCache = new Map<string, CachedWorkspacesRootPaths>();
const managedCeilingWrappedHome = new WeakMap<RunGitCommand, string>();

async function resolveCachedWorkspacesRootPaths(
  workspacesRoot: string,
): Promise<CachedWorkspacesRootPaths | null> {
  const normalizedRoot = resolve(workspacesRoot);
  const cached = workspacesRootRealpathCache.get(normalizedRoot);
  if (cached) {
    return cached;
  }

  let resolved: string;
  try {
    resolved = await realpath(normalizedRoot);
  } catch {
    return null;
  }

  const variants = new Set<string>([normalizedRoot, resolved]);
  try {
    variants.add(await realpathNative(normalizedRoot));
  } catch {
    // Platform may lack native variant.
  }

  const entry: CachedWorkspacesRootPaths = {
    resolved,
    ceilingDirectories: Array.from(variants),
  };
  if (workspacesRootRealpathCache.size >= MAX_CACHED_WORKSPACES_ROOTS) {
    const oldestKey = workspacesRootRealpathCache.keys().next().value;
    if (oldestKey !== undefined) {
      workspacesRootRealpathCache.delete(oldestKey);
    }
  }
  workspacesRootRealpathCache.set(normalizedRoot, entry);
  return entry;
}

export interface ManagedWorkspaceScope {
  workspacesRoot: string;
  managedRoot: string;
  isExactManagedRoot: boolean;
}

export function resolveManagedWorkspacesRoot(paseoHome: string): string {
  return join(resolve(paseoHome), MANAGED_WORKSPACES_DIR);
}

export function validateManagedWorkspaceId(workspaceId: string): string {
  if (!MANAGED_WORKSPACE_ID_PATTERN.test(workspaceId)) {
    throw new Error(`Invalid managed workspace id: ${workspaceId}`);
  }
  return workspaceId;
}

export function resolveManagedWorkspaceDirectory(paseoHome: string, workspaceId: string): string {
  validateManagedWorkspaceId(workspaceId);
  return join(resolveManagedWorkspacesRoot(paseoHome), workspaceId);
}

function toManagedWorkspaceScope(
  workspacesRoot: string,
  relative: string | null,
): ManagedWorkspaceScope | null {
  if (!relative) return null;
  const segments = relative.split(/[\\/]/u).filter((segment) => segment.length > 0);
  const firstSegment = segments[0];
  if (!firstSegment) return null;
  return {
    workspacesRoot,
    managedRoot: join(workspacesRoot, firstSegment),
    isExactManagedRoot: segments.length === 1,
  };
}

/**
 * Identifies paths inside `<paseoHome>/workspaces/<workspaceId>` and returns the
 * workspace's isolated root plus its parent `workspaces/` directory.
 */
export function resolveManagedWorkspaceScope(
  cwd: string,
  paseoHome: string | undefined,
): ManagedWorkspaceScope | null {
  if (!paseoHome) return null;
  const workspacesRoot = resolveManagedWorkspacesRoot(paseoHome);
  return toManagedWorkspaceScope(
    workspacesRoot,
    getRealpathAwareRelativePath(workspacesRoot, resolve(cwd)),
  );
}

/**
 * Async variant of {@link resolveManagedWorkspaceScope} using `fs.promises` so
 * high-frequency git refresh paths perform zero synchronous filesystem IO.
 */
export async function resolveManagedWorkspaceScopeAsync(
  cwd: string,
  paseoHome: string | undefined,
): Promise<ManagedWorkspaceScope | null> {
  if (!paseoHome) return null;
  const workspacesRoot = resolveManagedWorkspacesRoot(paseoHome);
  const resolvedCandidate = resolve(cwd);
  const cachedRoot = await resolveCachedWorkspacesRootPaths(workspacesRoot);
  if (!cachedRoot) {
    // When `<paseoHome>/workspaces` does not exist on disk, no symlink can resolve inside it;
    // only a lexical path under `workspacesRoot` (e.g., an uncreated workspace dir) can match.
    return toManagedWorkspaceScope(
      workspacesRoot,
      getRelativePathInsideRoot(workspacesRoot, resolvedCandidate),
    );
  }
  return toManagedWorkspaceScope(
    workspacesRoot,
    await getRealpathAwareRelativePathAsync({
      root: workspacesRoot,
      candidate: resolvedCandidate,
      resolvedRoot: cachedRoot.resolved,
    }),
  );
}

/**
 * The directory Paseo owns for a projectless workspace: exactly
 * `<paseoHome>/workspaces/<id>`, as a real directory or not yet created. Nested paths, paths
 * outside `workspaces/`, and symlinks (which could point anywhere) are not owned, so nothing
 * that deletes or recreates a managed directory ever touches them.
 */
export async function resolveOwnedManagedWorkspaceRoot(
  cwd: string,
  paseoHome: string | undefined,
): Promise<string | null> {
  const scope = await resolveManagedWorkspaceScopeAsync(cwd, paseoHome);
  if (!scope?.isExactManagedRoot) return null;
  const root = resolve(cwd);
  try {
    if ((await lstat(root)).isSymbolicLink()) return null;
  } catch (error) {
    // Only a directory that is not there yet is still ours. Anything unreadable is not proven.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }
  return root;
}

/** Recreates the empty directory of an archived projectless workspace. */
export async function recreateManagedWorkspaceRoot(
  cwd: string,
  paseoHome: string | undefined,
): Promise<void> {
  const root = await resolveOwnedManagedWorkspaceRoot(cwd, paseoHome);
  if (!root) {
    throw new Error(`Not a Paseo managed workspace directory: ${cwd}`);
  }
  await mkdir(root, { recursive: true });
}

async function resolveCeilingDirectories(workspacesRoot: string): Promise<string[]> {
  const cached = await resolveCachedWorkspacesRootPaths(workspacesRoot);
  if (cached) {
    return cached.ceilingDirectories;
  }
  return [resolve(workspacesRoot)];
}

export function mergeGitCeilingDirectories(
  baseOverlay: ProcessEnvRecord | undefined,
  ceilingDirectories: readonly string[],
): ProcessEnvRecord {
  const existingRaw = baseOverlay?.GIT_CEILING_DIRECTORIES ?? process.env.GIT_CEILING_DIRECTORIES;
  const existing = existingRaw
    ? existingRaw.split(delimiter).filter((entry) => entry.length > 0)
    : [];
  const merged = Array.from(new Set([...existing, ...ceilingDirectories]));
  return {
    ...baseOverlay,
    GIT_CEILING_DIRECTORIES: merged.join(delimiter),
  };
}

export function withManagedGitDiscoveryCeiling(
  baseRunGit: RunGitCommand,
  paseoHome: string | undefined,
): RunGitCommand {
  if (!paseoHome) return baseRunGit;
  const normalizedHome = resolve(paseoHome);
  if (managedCeilingWrappedHome.get(baseRunGit) === normalizedHome) {
    return baseRunGit;
  }
  const wrapped: RunGitCommand = async (args, options) => {
    const scope = await resolveManagedWorkspaceScopeAsync(options.cwd, normalizedHome);
    if (!scope) {
      return baseRunGit(args, options);
    }
    const ceilingDirectories = await resolveCeilingDirectories(scope.workspacesRoot);
    return baseRunGit(args, {
      ...options,
      envOverlay: mergeGitCeilingDirectories(options.envOverlay, ceilingDirectories),
    });
  };
  managedCeilingWrappedHome.set(wrapped, normalizedHome);
  return wrapped;
}
