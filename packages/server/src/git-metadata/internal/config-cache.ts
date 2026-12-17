import { resolve } from "node:path";
import { readRepositoryRootGitDir } from "../../utils/git-repository-discovery.js";
import { withManagedGitDiscoveryCeiling } from "../../utils/managed-workspace.js";
import { areEquivalentPaths } from "../../utils/path.js";
import type { RunGitCommand } from "../../utils/run-git-command.js";
import {
  areAllConfigPathsStamped,
  type ConfigSignatureResult,
  type ConfigSigner,
  hasWorktreeScopedConfigInput,
} from "./config-signature.js";
import {
  type GitConfigLogger,
  type GitConfigSnapshot,
  readGitConfigListWithOrigin,
} from "./config-snapshot.js";
import type { ValidatedGitDirs } from "./git-dir-layout.js";
import {
  hasUnsignableGitConfigEnv,
  normalizeConfigContainmentKey,
  resolveGitHomeDirectories,
} from "./global-config-signature.js";

const DEFAULT_MAX_CONFIG_ENTRIES = 512;

interface CachedConfigEntry {
  readonly scope: "shared" | "worktree";
  readonly commonDir: string;
  readonly gitDir: string;
  readonly worktreeRoot: string;
  readonly snapshot: GitConfigSnapshot;
  readonly stamp: string;
  readonly stampedAtMs: number;
  readonly hasRacyHash: boolean;
  readonly forceOnBranchHead: boolean;
}

export interface ConfigCacheOptions {
  readonly paseoHome?: string;
  readonly logger?: GitConfigLogger;
  readonly getEnv: () => NodeJS.ProcessEnv;
  readonly configSigner: ConfigSigner;
  readonly maxEntries?: number;
}

export interface ConfigReadOptions {
  readonly runGit: RunGitCommand;
  readonly force?: boolean;
}

export interface ConfigCache {
  readConfig(
    cwd: string,
    dirs: ValidatedGitDirs,
    options: ConfigReadOptions,
  ): Promise<GitConfigSnapshot | null>;
  getRepoConfigRevision(commonDir: string): number;
  isSnapshotCurrentForStamp(
    dirs: ValidatedGitDirs,
    snapshot: GitConfigSnapshot,
    configStamp: string,
  ): boolean;
  invalidateRepo(commonDir: string): void;
  invalidateWorktree(cwdOrGitDir: string): void;
  clear(): void;
}

function makeRepoKey(commonDir: string): string {
  return normalizeConfigContainmentKey(commonDir);
}

function makeWorktreeKey(commonDir: string, gitDir: string): string {
  return `${normalizeConfigContainmentKey(commonDir)}\0${normalizeConfigContainmentKey(gitDir)}`;
}

interface InFlightWorktreeRead {
  readonly promise: Promise<GitConfigSnapshot | null>;
  readonly worktreeRoot: string;
  readonly gitDir: string;
}

export function createConfigCache(options: ConfigCacheOptions): ConfigCache {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_CONFIG_ENTRIES;
  const entries = new Map<string, CachedConfigEntry>();
  const sharedInFlight = new Map<string, Promise<GitConfigSnapshot | null>>();
  const worktreeInFlight = new Map<string, InFlightWorktreeRead>();
  const repoConfigRevisions = new Map<string, number>();
  let invalidationGeneration = 0;

  const bumpRepoConfigRevision = (repoKey: string): void => {
    repoConfigRevisions.set(repoKey, (repoConfigRevisions.get(repoKey) ?? 0) + 1);
  };

  const touchEntry = (key: string, entry: CachedConfigEntry): void => {
    if (maxEntries <= 0) {
      return;
    }
    if (entries.has(key)) {
      entries.delete(key);
    } else if (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey !== undefined) {
        entries.delete(oldestKey);
      }
    }
    entries.set(key, entry);
  };

  const getEffectiveRunGit = (runGit: RunGitCommand): RunGitCommand =>
    options.paseoHome ? withManagedGitDiscoveryCeiling(runGit, options.paseoHome) : runGit;

  const revalidateEntryWithRacyAnchor = async (
    key: string,
    entry: CachedConfigEntry,
    dirs: ValidatedGitDirs,
    currentSig: ConfigSignatureResult,
    computeOptions: {
      readonly requireWorktreeScope?: boolean;
      readonly forceOnBranchHead?: boolean;
    },
  ): Promise<GitConfigSnapshot | null> => {
    if (entry.stamp === currentSig.stamp) {
      touchEntry(key, entry);
      return entry.snapshot;
    }
    if (!entry.hasRacyHash) {
      entries.delete(key);
      return null;
    }
    const anchoredSig = await options.configSigner.computeSignature(dirs, {
      ...computeOptions,
      racyAnchorMs: entry.stampedAtMs,
    });
    if (anchoredSig !== null && anchoredSig.stamp === entry.stamp) {
      // Content hash matched at the earlier racy anchor; upgrade to the aged stamp so
      // future reads no longer need racy hashing.
      touchEntry(key, {
        ...entry,
        stamp: currentSig.stamp,
        stampedAtMs: currentSig.stampedAtMs,
        hasRacyHash: currentSig.hasRacyHash,
      });
      return entry.snapshot;
    }
    entries.delete(key);
    return null;
  };

  const tryMatchCachedEntry = async (
    dirs: ValidatedGitDirs,
    repoKey: string,
    worktreeKey: string,
    currentSig: ConfigSignatureResult,
  ): Promise<GitConfigSnapshot | null> => {
    const sharedKey = `repo:${repoKey}`;
    const wtKey = `wt:${worktreeKey}`;

    if (currentSig.scope === "shared") {
      const sharedEntry = entries.get(sharedKey);
      if (sharedEntry) {
        const matched = await revalidateEntryWithRacyAnchor(
          sharedKey,
          sharedEntry,
          dirs,
          currentSig,
          {},
        );
        if (matched !== null) {
          return matched;
        }
      }
    }

    const wtEntry = entries.get(wtKey);
    if (wtEntry) {
      const wtSig =
        currentSig.scope === "worktree" && !wtEntry.forceOnBranchHead
          ? currentSig
          : await options.configSigner.computeSignature(dirs, {
              requireWorktreeScope: true,
              forceOnBranchHead: wtEntry.forceOnBranchHead,
            });
      if (wtSig !== null) {
        return revalidateEntryWithRacyAnchor(wtKey, wtEntry, dirs, wtSig, {
          requireWorktreeScope: true,
          forceOnBranchHead: wtEntry.forceOnBranchHead,
        });
      }
      entries.delete(wtKey);
    }

    return null;
  };

  const resolveBeforeSignature = async (
    dirs: ValidatedGitDirs,
    effectiveCanCache: boolean,
    precomputedBeforeSig: ConfigSignatureResult | null | undefined,
  ): Promise<ConfigSignatureResult | null> => {
    if (!effectiveCanCache) {
      return null;
    }
    if (precomputedBeforeSig !== undefined) {
      return precomputedBeforeSig;
    }
    return options.configSigner.computeSignature(dirs);
  };

  const tryStoreValidatedConfig = async (input: {
    readonly dirs: ValidatedGitDirs;
    readonly repoKey: string;
    readonly worktreeKey: string;
    readonly beforeSig: ConfigSignatureResult;
    readonly parsed: NonNullable<Awaited<ReturnType<typeof readGitConfigListWithOrigin>>>;
    readonly generationBefore: number;
  }): Promise<void> => {
    const { dirs, repoKey, worktreeKey, beforeSig, parsed, generationBefore } = input;
    if (parsed.hasNonFileOrigin || parsed.hasUnsupportedInclude) {
      return;
    }
    const allReportedPaths = [
      ...parsed.originFiles,
      ...parsed.includeTargets,
      ...parsed.conditionalIncludeTargets,
    ];
    const [allStamped, hasWorktreeInput] = await Promise.all([
      areAllConfigPathsStamped(allReportedPaths, beforeSig.visitedKeys),
      hasWorktreeScopedConfigInput(parsed, dirs),
    ]);
    if (!allStamped || invalidationGeneration !== generationBefore) {
      return;
    }

    const canShareAcrossWorktrees =
      beforeSig.scope === "shared" &&
      !beforeSig.worktreeConfigPresent &&
      !beforeSig.hasConditionalInclude &&
      !parsed.hasConditionalInclude &&
      !hasWorktreeInput;

    const afterSig = await options.configSigner.computeSignature(dirs, {
      requireWorktreeScope: !canShareAcrossWorktrees,
      forceOnBranchHead: parsed.hasOnBranchInclude,
      ...(beforeSig.hasRacyHash ? { racyAnchorMs: beforeSig.stampedAtMs } : {}),
    });
    if (
      afterSig === null ||
      afterSig.stamp !== beforeSig.stamp ||
      invalidationGeneration !== generationBefore
    ) {
      return;
    }

    if (canShareAcrossWorktrees && afterSig.scope === "shared") {
      touchEntry(`repo:${repoKey}`, {
        scope: "shared",
        commonDir: dirs.commonDir,
        gitDir: dirs.gitDir,
        worktreeRoot: dirs.worktreeRoot,
        snapshot: parsed.snapshot,
        stamp: afterSig.stamp,
        stampedAtMs: beforeSig.stampedAtMs,
        hasRacyHash: afterSig.hasRacyHash,
        forceOnBranchHead: false,
      });
      return;
    }
    if (afterSig.scope === "worktree") {
      touchEntry(`wt:${worktreeKey}`, {
        scope: "worktree",
        commonDir: dirs.commonDir,
        gitDir: dirs.gitDir,
        worktreeRoot: dirs.worktreeRoot,
        snapshot: parsed.snapshot,
        stamp: afterSig.stamp,
        stampedAtMs: beforeSig.stampedAtMs,
        hasRacyHash: afterSig.hasRacyHash,
        forceOnBranchHead: parsed.hasOnBranchInclude,
      });
    }
  };

  const readCold = async (
    cwd: string,
    dirs: ValidatedGitDirs,
    repoKey: string,
    worktreeKey: string,
    readOptions: ConfigReadOptions,
    precomputedBeforeSig: ConfigSignatureResult | null | undefined,
    canCache: boolean,
  ): Promise<GitConfigSnapshot | null> => {
    const effectiveCanCache = canCache && maxEntries > 0;
    const generationBefore = invalidationGeneration;
    const beforeSig = await resolveBeforeSignature(dirs, effectiveCanCache, precomputedBeforeSig);

    const home = beforeSig?.home ?? resolveGitHomeDirectories(options.getEnv()).home;
    const parsed = await readGitConfigListWithOrigin(
      cwd,
      getEffectiveRunGit(readOptions.runGit),
      home,
      options.logger,
    );
    if (!parsed) {
      return null;
    }
    // Bump per-repo config revision whenever a fresh `git config` listing is loaded
    // (including edits to `~/.gitconfig` or external `[include]` files outside `.git`)
    // so watch-epoch `RepoRefsSnapshot` hits invalidate immediately with 0 extra stat calls.
    bumpRepoConfigRevision(repoKey);

    if (beforeSig !== null) {
      options.configSigner.recordDiscoveredSystemConfigFiles({
        parsed,
        candidateKeys: beforeSig.candidateKeys,
        dirs,
      });
    }

    if (effectiveCanCache && beforeSig !== null && invalidationGeneration === generationBefore) {
      await tryStoreValidatedConfig({
        dirs,
        repoKey,
        worktreeKey,
        beforeSig,
        parsed,
        generationBefore,
      });
    }

    return parsed.snapshot;
  };

  return {
    async readConfig(
      cwd: string,
      dirs: ValidatedGitDirs,
      readOptions: ConfigReadOptions,
    ): Promise<GitConfigSnapshot | null> {
      const normalizedCwd = resolve(cwd);
      const env = options.getEnv();
      const repoKey = makeRepoKey(dirs.commonDir);
      const worktreeKey = makeWorktreeKey(dirs.commonDir, dirs.gitDir);

      if (
        maxEntries <= 0 ||
        hasUnsignableGitConfigEnv(env) ||
        readRepositoryRootGitDir(normalizedCwd) !== null
      ) {
        return readCold(normalizedCwd, dirs, repoKey, worktreeKey, readOptions, null, false);
      }

      if (readOptions.force) {
        entries.delete(`repo:${repoKey}`);
        entries.delete(`wt:${worktreeKey}`);
        return readCold(normalizedCwd, dirs, repoKey, worktreeKey, readOptions, undefined, true);
      }

      const initialSig = await options.configSigner.computeSignature(dirs);
      if (initialSig !== null) {
        const hit = await tryMatchCachedEntry(dirs, repoKey, worktreeKey, initialSig);
        if (hit !== null) {
          return hit;
        }
      }

      let activeSig = initialSig;
      let waitedForShared = false;
      if (activeSig !== null && activeSig.scope === "shared") {
        const existingShared = sharedInFlight.get(repoKey);
        if (existingShared) {
          waitedForShared = true;
          await existingShared;
          activeSig = await options.configSigner.computeSignature(dirs);
          if (activeSig !== null) {
            const hitAfterWait = await tryMatchCachedEntry(dirs, repoKey, worktreeKey, activeSig);
            if (hitAfterWait !== null) {
              return hitAfterWait;
            }
          }
        }
      }

      const existingWorktree = worktreeInFlight.get(worktreeKey);
      if (existingWorktree) {
        return existingWorktree.promise;
      }

      const registerShared =
        activeSig !== null && activeSig.scope === "shared" && !sharedInFlight.has(repoKey);
      const beforeSigForRead = waitedForShared ? undefined : activeSig;

      const promise = readCold(
        normalizedCwd,
        dirs,
        repoKey,
        worktreeKey,
        readOptions,
        beforeSigForRead,
        true,
      ).finally(() => {
        if (worktreeInFlight.get(worktreeKey)?.promise === promise) {
          worktreeInFlight.delete(worktreeKey);
        }
        if (registerShared && sharedInFlight.get(repoKey) === promise) {
          sharedInFlight.delete(repoKey);
        }
      });

      worktreeInFlight.set(worktreeKey, {
        promise,
        worktreeRoot: dirs.worktreeRoot,
        gitDir: dirs.gitDir,
      });
      if (registerShared) {
        sharedInFlight.set(repoKey, promise);
      }
      return promise;
    },

    getRepoConfigRevision(commonDir: string): number {
      return repoConfigRevisions.get(makeRepoKey(commonDir)) ?? 0;
    },

    isSnapshotCurrentForStamp(
      dirs: ValidatedGitDirs,
      snapshot: GitConfigSnapshot,
      configStamp: string,
    ): boolean {
      const repoKey = makeRepoKey(dirs.commonDir);
      const sharedEntry = entries.get(`repo:${repoKey}`);
      if (sharedEntry && sharedEntry.snapshot === snapshot && sharedEntry.stamp === configStamp) {
        return true;
      }
      const wtEntry = entries.get(`wt:${makeWorktreeKey(dirs.commonDir, dirs.gitDir)}`);
      return Boolean(wtEntry && wtEntry.snapshot === snapshot && wtEntry.stamp === configStamp);
    },

    invalidateRepo(commonDir: string): void {
      invalidationGeneration += 1;
      const normalized = resolve(commonDir);
      const repoKey = makeRepoKey(normalized);
      bumpRepoConfigRevision(repoKey);
      entries.delete(`repo:${repoKey}`);
      sharedInFlight.delete(repoKey);
      for (const [key, entry] of entries) {
        if (areEquivalentPaths(entry.commonDir, normalized)) {
          entries.delete(key);
        }
      }
      for (const key of worktreeInFlight.keys()) {
        if (key.startsWith(`${repoKey}\0`)) {
          worktreeInFlight.delete(key);
        }
      }
    },

    invalidateWorktree(cwdOrGitDir: string): void {
      invalidationGeneration += 1;
      const normalized = resolve(cwdOrGitDir);
      for (const [key, entry] of entries) {
        if (
          entry.scope === "worktree" &&
          (areEquivalentPaths(entry.worktreeRoot, normalized) ||
            areEquivalentPaths(entry.gitDir, normalized))
        ) {
          bumpRepoConfigRevision(makeRepoKey(entry.commonDir));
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
    },

    clear(): void {
      invalidationGeneration += 1;
      entries.clear();
      sharedInFlight.clear();
      worktreeInFlight.clear();
      repoConfigRevisions.clear();
    },
  };
}
