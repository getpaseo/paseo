import { resolve } from "node:path";
import { withManagedGitDiscoveryCeiling } from "../../utils/managed-workspace.js";
import { areEquivalentPaths } from "../../utils/path.js";
import type { RunGitCommand } from "../../utils/run-git-command.js";
import { normalizeConfigContainmentKey } from "./global-config-signature.js";

export interface ScopedCacheEntry {
  readonly scope: "shared" | "worktree";
  readonly commonDir: string;
  readonly gitDir: string;
  readonly worktreeRoot: string;
}

export interface InFlightWorktreeEntry<T = unknown> {
  readonly promise: Promise<T>;
  readonly worktreeRoot: string;
  readonly gitDir: string;
}

export interface BoundedLruCache<V> {
  readonly maxEntries: number;
  get(key: string): V | undefined;
  touch(key: string, value: V): void;
  delete(key: string): boolean;
  clear(): void;
  entries(): IterableIterator<[string, V]>;
}

export function makeRepoKey(commonDir: string): string {
  return normalizeConfigContainmentKey(commonDir);
}

export function makeWorktreeKey(commonDir: string, gitDir: string): string {
  return `${normalizeConfigContainmentKey(commonDir)}\0${normalizeConfigContainmentKey(gitDir)}`;
}

export function sharedEntryKey(repoKey: string): string {
  return `repo:${repoKey}`;
}

export function worktreeEntryKey(worktreeKey: string): string {
  return `wt:${worktreeKey}`;
}

export function withOptionalManagedCeiling(
  runGit: RunGitCommand,
  paseoHome: string | undefined,
): RunGitCommand {
  return paseoHome ? withManagedGitDiscoveryCeiling(runGit, paseoHome) : runGit;
}

export function registerScopedInFlight<T>(input: {
  readonly repoKey: string;
  readonly worktreeKey: string;
  readonly worktreeRoot: string;
  readonly gitDir: string;
  readonly registerShared: boolean;
  readonly repoInFlight: Map<string, Promise<T>>;
  readonly worktreeInFlight: Map<string, InFlightWorktreeEntry<T>>;
  readonly run: () => Promise<T>;
}): Promise<T> {
  const {
    repoKey,
    worktreeKey,
    worktreeRoot,
    gitDir,
    registerShared,
    repoInFlight,
    worktreeInFlight,
    run,
  } = input;
  const promise = run().finally(() => {
    if (worktreeInFlight.get(worktreeKey)?.promise === promise) {
      worktreeInFlight.delete(worktreeKey);
    }
    if (registerShared && repoInFlight.get(repoKey) === promise) {
      repoInFlight.delete(repoKey);
    }
  });
  worktreeInFlight.set(worktreeKey, { promise, worktreeRoot, gitDir });
  if (registerShared) {
    repoInFlight.set(repoKey, promise);
  }
  return promise;
}

export function evictRepoCacheEntries<V extends ScopedCacheEntry, TInFlight>(input: {
  readonly commonDir: string;
  readonly entries: BoundedLruCache<V>;
  readonly repoInFlight: Map<string, TInFlight>;
  readonly worktreeInFlight: Map<string, InFlightWorktreeEntry>;
}): string {
  const { commonDir, entries, repoInFlight, worktreeInFlight } = input;
  const normalized = resolve(commonDir);
  const repoKey = makeRepoKey(normalized);
  entries.delete(sharedEntryKey(repoKey));
  repoInFlight.delete(repoKey);
  for (const [key, entry] of entries.entries()) {
    if (areEquivalentPaths(entry.commonDir, normalized)) {
      entries.delete(key);
    }
  }
  for (const key of worktreeInFlight.keys()) {
    if (key.startsWith(`${repoKey}\0`)) {
      worktreeInFlight.delete(key);
    }
  }
  return normalized;
}

export function evictWorktreeCacheEntries<V extends ScopedCacheEntry>(input: {
  readonly cwdOrGitDir: string;
  readonly entries: BoundedLruCache<V>;
  readonly worktreeInFlight: Map<string, InFlightWorktreeEntry>;
  readonly onEntryDeleted?: (entry: V) => void;
}): readonly string[] {
  const { cwdOrGitDir, entries, worktreeInFlight, onEntryDeleted } = input;
  const normalized = resolve(cwdOrGitDir);
  const affectedCommonDirs: string[] = [];
  for (const [key, entry] of entries.entries()) {
    if (
      areEquivalentPaths(entry.worktreeRoot, normalized) ||
      areEquivalentPaths(entry.gitDir, normalized)
    ) {
      affectedCommonDirs.push(entry.commonDir);
      onEntryDeleted?.(entry);
      entries.delete(key);
    }
  }
  for (const [key, entry] of worktreeInFlight) {
    if (
      areEquivalentPaths(entry.worktreeRoot, normalized) ||
      areEquivalentPaths(entry.gitDir, normalized)
    ) {
      worktreeInFlight.delete(key);
    }
  }
  return affectedCommonDirs;
}

export function createBoundedLruCache<V>(maxEntries: number): BoundedLruCache<V> {
  const map = new Map<string, V>();
  return {
    maxEntries,
    get(key: string): V | undefined {
      return map.get(key);
    },
    touch(key: string, value: V): void {
      if (maxEntries <= 0) {
        return;
      }
      if (map.has(key)) {
        map.delete(key);
      } else if (map.size >= maxEntries) {
        const oldestKey = map.keys().next().value;
        if (oldestKey !== undefined) {
          map.delete(oldestKey);
        }
      }
      map.set(key, value);
    },
    delete(key: string): boolean {
      return map.delete(key);
    },
    clear(): void {
      map.clear();
    },
    entries(): IterableIterator<[string, V]> {
      return map.entries();
    },
  };
}
