import { realpath as realpathCallback } from "node:fs";
import { promisify } from "node:util";
import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import {
  areEquivalentPaths,
  isPathInsideRoot,
  looksLikeDefiniteWindowsPath,
  normalizePathForComparison,
} from "../../../utils/path.js";
import type { PersistedWorkspaceRecord } from "../../workspace-registry.js";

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
  const paths = new Map<string, string | null>();
  async function lookup(path: string): Promise<string | null> {
    const cached = paths.get(path);
    if (cached !== undefined) {
      return cached;
    }
    // Archived directories may no longer exist. Keep the saved spelling for comparison.
    const resolved = await resolveRealpath(path).catch(() => null);
    paths.set(path, resolved);
    return resolved;
  }

  async function variants(path: string): Promise<string[]> {
    const resolved = await lookup(path);
    return resolved && resolved !== path ? [path, resolved] : [path];
  }

  async function rootDepth(root: string): Promise<number> {
    let current = root;
    const tail: string[] = [];
    let canonical = root;
    while (true) {
      const resolved = await lookup(current);
      if (resolved) {
        canonical = join(resolved, ...tail.toReversed());
        break;
      }
      const parent = dirname(current);
      if (parent === current) {
        break;
      }
      tail.push(basename(current));
      current = parent;
    }
    return normalizePathForComparison(canonical, looksLikeDefiniteWindowsPath(canonical)).length;
  }

  const targets = await variants(normalizedCwd);
  const roots = new Map<string, T>();
  const seen = new Set<string>();
  // An earlier alias takes precedence over a later literal match.
  for (const workspace of workspaces) {
    if (!seen.has(workspace.cwd)) {
      const candidates = await variants(workspace.cwd);
      if (candidates.some((path) => targets.some((target) => areEquivalentPaths(path, target)))) {
        return workspace;
      }
      seen.add(workspace.cwd);
    }
    const root = workspace.worktreeRoot;
    if (root !== null && !roots.has(root)) {
      roots.set(root, workspace);
    }
  }

  let best: T | undefined;
  let bestDepth = -1;
  for (const [root, workspace] of roots) {
    const candidates = await variants(root);
    if (!candidates.some((path) => targets.some((target) => isPathInsideRoot(path, target)))) {
      continue;
    }
    const depth = await rootDepth(root);
    if (depth > bestDepth) {
      bestDepth = depth;
      best = workspace;
    }
  }
  return best;
}
