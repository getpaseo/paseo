import { realpath as realpathCallback } from "node:fs";
import { promisify } from "node:util";
import { realpath } from "node:fs/promises";

import {
  areEquivalentPaths,
  isPathInsideRoot,
  normalizePathForIdentityAsync,
  selfAndAncestors,
} from "../../../utils/path.js";
import {
  compareWorkspaceAge,
  type PersistedWorkspaceRecord,
  type WorkspaceRegistry,
} from "../../workspace-registry.js";

const fallbackRealpath = promisify(realpathCallback);

async function resolveSavedPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    // Node's component-wise resolver can traverse links beyond the native limit.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "ENOSYS" || code === "EINVAL") {
      return fallbackRealpath(path);
    }
    throw error;
  }
}

type CheckoutRegistry = Pick<WorkspaceRegistry, "listActive" | "listNearDirectories">;

async function readCandidates(
  registry: CheckoutRegistry,
  cwd: string,
  options?: { oldestPerPlace: boolean },
): Promise<PersistedWorkspaceRecord[]> {
  const resolved = await resolveSavedPath(cwd).catch(() => cwd);
  const directories = new Set([cwd, resolved].flatMap(selfAndAncestors));
  const [active, saved] = await Promise.all([
    registry.listActive(),
    registry.listNearDirectories([...directories], options),
  ]);
  const byId = new Map([...active, ...saved].map((record) => [record.workspaceId, record]));
  return [...byId.values()].sort(compareWorkspaceAge);
}

/**
 * Every record that can own the checkout at `cwd`, oldest first: each active one, and any saved at
 * `cwd`, its resolved path, or a directory above either, through links.
 */
export async function listCheckoutCandidates(
  registry: CheckoutRegistry,
  cwd: string,
): Promise<PersistedWorkspaceRecord[]> {
  return readCandidates(registry, cwd);
}

/** The workspace whose checkout holds `cwd`, if any. */
export async function findCheckoutWorkspace(
  registry: CheckoutRegistry,
  cwd: string,
): Promise<PersistedWorkspaceRecord | undefined> {
  // The match takes the oldest record at a place, so the younger ones need not be read.
  const workspaces = await readCandidates(registry, cwd, { oldestPerPlace: true });
  return findCheckoutMatchingWorkspace({ normalizedCwd: cwd, workspaces });
}

interface CheckoutScan<T> {
  workspaces: readonly T[];
  normalizedCwd: string;
  resolveRealpath?: (path: string) => Promise<string>;
}

export async function findCheckoutMatchingWorkspace<
  T extends Pick<PersistedWorkspaceRecord, "cwd" | "worktreeRoot">,
>({
  workspaces,
  normalizedCwd,
  resolveRealpath = resolveSavedPath,
}: CheckoutScan<T>): Promise<T | undefined> {
  const paths = new Map<string, Promise<string | null>>();
  function lookup(path: string): Promise<string | null> {
    let pending = paths.get(path);
    if (!pending) {
      // As on the synchronous path, an inaccessible archive can still match by spelling.
      pending = resolveRealpath(path).catch(() => null);
      paths.set(path, pending);
    }
    return pending;
  }

  async function variants(path: string): Promise<string[]> {
    const resolved = await lookup(path);
    return resolved && resolved !== path ? [path, resolved] : [path];
  }

  const directories = new Map<string, T>();
  const roots = new Map<string, T>();
  for (const workspace of workspaces) {
    if (!directories.has(workspace.cwd)) {
      directories.set(workspace.cwd, workspace);
    }
    if (workspace.cwd === normalizedCwd) {
      break;
    }
    const root = workspace.worktreeRoot;
    if (root !== null && !roots.has(root)) {
      roots.set(root, workspace);
    }
  }

  const targets = await variants(normalizedCwd);
  // Start a bounded batch, but consume it in registry order. An earlier alias wins
  // and a later slow mount cannot hold up a match already found.
  function* scan(entries: Map<string, T>) {
    const batchSize = 8;
    const keys = [...entries.keys()];
    for (let i = 0; i < keys.length; i += batchSize) {
      yield* keys.slice(i, i + batchSize).map((path) => ({ path, candidates: variants(path) }));
    }
  }

  for (const { path, candidates } of scan(directories)) {
    if (
      (await candidates).some((cwd) => targets.some((target) => areEquivalentPaths(cwd, target)))
    ) {
      return directories.get(path);
    }
  }

  let best: T | undefined;
  let bestDepth = -1;
  for (const { path, candidates } of scan(roots)) {
    if (
      !(await candidates).some((root) => targets.some((target) => isPathInsideRoot(root, target)))
    ) {
      continue;
    }
    const depth = (await normalizePathForIdentityAsync({ value: path, lookup })).length;
    if (depth > bestDepth) {
      bestDepth = depth;
      best = roots.get(path);
    }
  }
  return best;
}
