import { resolve } from "node:path";
import { readRepositoryRootGitDir } from "../../utils/git-repository-discovery.js";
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
import { hasUnsignableGitConfigEnv, resolveGitHomeDirectories } from "./global-config-signature.js";
import {
  createBoundedLruCache,
  evictRepoCacheEntries,
  evictWorktreeCacheEntries,
  makeRepoKey,
  makeWorktreeKey,
  withOptionalManagedCeiling,
} from "./scoped-cache.js";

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
  readonly onRepoConfigChanged?: (commonDir: string) => void;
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
  isSnapshotCurrentForStamp(
    dirs: ValidatedGitDirs,
    snapshot: GitConfigSnapshot,
    configStamp: string,
  ): boolean;
  invalidateRepo(commonDir: string): void;
  invalidateWorktree(cwdOrGitDir: string): readonly string[];
  clear(): void;
}

interface InFlightWorktreeRead {
  readonly promise: Promise<GitConfigSnapshot | null>;
  readonly worktreeRoot: string;
  readonly gitDir: string;
}

function isRepoScopedConfig(input: {
  readonly beforeSig: ConfigSignatureResult;
  readonly parsed: NonNullable<Awaited<ReturnType<typeof readGitConfigListWithOrigin>>>;
  readonly hasWorktreeInput: boolean;
}): boolean {
  const { beforeSig, parsed, hasWorktreeInput } = input;
  if (beforeSig.scope !== "shared" || beforeSig.worktreeConfigPresent) {
    return false;
  }
  if (beforeSig.hasConditionalInclude || parsed.hasConditionalInclude) {
    return false;
  }
  return !hasWorktreeInput;
}

export function createConfigCache(options: ConfigCacheOptions): ConfigCache {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_CONFIG_ENTRIES;
  const entries = createBoundedLruCache<CachedConfigEntry>(maxEntries);
  const sharedInFlight = new Map<string, Promise<GitConfigSnapshot | null>>();
  const worktreeInFlight = new Map<string, InFlightWorktreeRead>();
  let invalidationGeneration = 0;

  const revalidateEntryWithRacyAnchor = async (input: {
    readonly key: string;
    readonly entry: CachedConfigEntry;
    readonly dirs: ValidatedGitDirs;
    readonly currentSig: ConfigSignatureResult;
    readonly computeOptions: {
      readonly requireWorktreeScope?: boolean;
      readonly forceOnBranchHead?: boolean;
    };
  }): Promise<GitConfigSnapshot | null> => {
    const { key, entry, dirs, currentSig, computeOptions } = input;
    if (entry.stamp === currentSig.stamp) {
      entries.touch(key, entry);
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
      entries.touch(key, {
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

  const tryMatchCachedEntry = async (input: {
    readonly dirs: ValidatedGitDirs;
    readonly repoKey: string;
    readonly worktreeKey: string;
    readonly currentSig: ConfigSignatureResult;
  }): Promise<GitConfigSnapshot | null> => {
    const { dirs, repoKey, worktreeKey, currentSig } = input;
    const sharedKey = `repo:${repoKey}`;
    const wtKey = `wt:${worktreeKey}`;

    if (currentSig.scope === "shared") {
      const sharedEntry = entries.get(sharedKey);
      if (sharedEntry) {
        const matched = await revalidateEntryWithRacyAnchor({
          key: sharedKey,
          entry: sharedEntry,
          dirs,
          currentSig,
          computeOptions: {},
        });
        if (matched !== null) {
          return matched;
        }
      }
    }

    const wtEntry = entries.get(wtKey);
    if (!wtEntry) {
      return null;
    }
    if (currentSig.scope === "worktree" && !wtEntry.forceOnBranchHead) {
      return revalidateEntryWithRacyAnchor({
        key: wtKey,
        entry: wtEntry,
        dirs,
        currentSig,
        computeOptions: {},
      });
    }
    const computeOptions = {
      requireWorktreeScope: true,
      forceOnBranchHead: wtEntry.forceOnBranchHead,
    };
    const wtSig = await options.configSigner.computeSignature(dirs, computeOptions);
    if (wtSig === null) {
      entries.delete(wtKey);
      return null;
    }
    return revalidateEntryWithRacyAnchor({
      key: wtKey,
      entry: wtEntry,
      dirs,
      currentSig: wtSig,
      computeOptions,
    });
  };

  const awaitSharedInFlightAndRecheck = async (input: {
    readonly dirs: ValidatedGitDirs;
    readonly repoKey: string;
    readonly worktreeKey: string;
    readonly existingShared: Promise<GitConfigSnapshot | null>;
  }): Promise<{
    readonly hit: GitConfigSnapshot | null;
    readonly activeSig: ConfigSignatureResult | null;
  }> => {
    await input.existingShared;
    const activeSig = await options.configSigner.computeSignature(input.dirs);
    if (activeSig === null) {
      return { hit: null, activeSig: null };
    }
    const hit = await tryMatchCachedEntry({
      dirs: input.dirs,
      repoKey: input.repoKey,
      worktreeKey: input.worktreeKey,
      currentSig: activeSig,
    });
    return { hit, activeSig };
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

    const canShareAcrossWorktrees = isRepoScopedConfig({
      beforeSig,
      parsed,
      hasWorktreeInput,
    });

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
      entries.touch(`repo:${repoKey}`, {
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
      entries.touch(`wt:${worktreeKey}`, {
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

  const readCold = async (input: {
    readonly cwd: string;
    readonly dirs: ValidatedGitDirs;
    readonly repoKey: string;
    readonly worktreeKey: string;
    readonly readOptions: ConfigReadOptions;
    readonly precomputedBeforeSig: ConfigSignatureResult | null | undefined;
    readonly canCache: boolean;
  }): Promise<GitConfigSnapshot | null> => {
    const { cwd, dirs, repoKey, worktreeKey, readOptions, precomputedBeforeSig, canCache } = input;
    const effectiveCanCache = canCache && maxEntries > 0;
    const generationBefore = invalidationGeneration;
    let beforeSig: ConfigSignatureResult | null = null;
    if (effectiveCanCache) {
      beforeSig =
        precomputedBeforeSig !== undefined
          ? precomputedBeforeSig
          : await options.configSigner.computeSignature(dirs);
    }

    const home = beforeSig?.home ?? resolveGitHomeDirectories(options.getEnv()).home;
    const parsed = await readGitConfigListWithOrigin({
      cwd,
      runGit: withOptionalManagedCeiling(readOptions.runGit, options.paseoHome),
      home,
      logger: options.logger,
    });
    if (!parsed) {
      return null;
    }
    // Notify active watchers whenever fresh config is loaded (including edits to `~/.gitconfig`
    // or external `[include]` files outside `.git`) so watch-epoch refs hits invalidate cleanly.
    options.onRepoConfigChanged?.(dirs.commonDir);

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
        return readCold({
          cwd: normalizedCwd,
          dirs,
          repoKey,
          worktreeKey,
          readOptions,
          precomputedBeforeSig: null,
          canCache: false,
        });
      }

      if (readOptions.force) {
        entries.delete(`repo:${repoKey}`);
        entries.delete(`wt:${worktreeKey}`);
        return readCold({
          cwd: normalizedCwd,
          dirs,
          repoKey,
          worktreeKey,
          readOptions,
          precomputedBeforeSig: undefined,
          canCache: true,
        });
      }

      const initialSig = await options.configSigner.computeSignature(dirs);
      if (initialSig !== null) {
        const hit = await tryMatchCachedEntry({
          dirs,
          repoKey,
          worktreeKey,
          currentSig: initialSig,
        });
        if (hit !== null) {
          return hit;
        }
      }

      let activeSig = initialSig;
      let waitedForShared = false;
      const existingShared =
        activeSig !== null && activeSig.scope === "shared" ? sharedInFlight.get(repoKey) : null;
      if (existingShared) {
        waitedForShared = true;
        const rechecked = await awaitSharedInFlightAndRecheck({
          dirs,
          repoKey,
          worktreeKey,
          existingShared,
        });
        if (rechecked.hit !== null) {
          return rechecked.hit;
        }
        activeSig = rechecked.activeSig;
      }

      const existingWorktree = worktreeInFlight.get(worktreeKey);
      if (existingWorktree) {
        return existingWorktree.promise;
      }

      const registerShared =
        activeSig !== null && activeSig.scope === "shared" && !sharedInFlight.has(repoKey);
      const beforeSigForRead = waitedForShared ? undefined : activeSig;

      const promise = readCold({
        cwd: normalizedCwd,
        dirs,
        repoKey,
        worktreeKey,
        readOptions,
        precomputedBeforeSig: beforeSigForRead,
        canCache: true,
      }).finally(() => {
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
      const normalized = evictRepoCacheEntries(
        commonDir,
        entries,
        sharedInFlight,
        worktreeInFlight,
      );
      options.onRepoConfigChanged?.(normalized);
    },

    invalidateWorktree(cwdOrGitDir: string): readonly string[] {
      invalidationGeneration += 1;
      return evictWorktreeCacheEntries(cwdOrGitDir, entries, worktreeInFlight, (entry) => {
        options.onRepoConfigChanged?.(entry.commonDir);
      });
    },

    clear(): void {
      invalidationGeneration += 1;
      entries.clear();
      sharedInFlight.clear();
      worktreeInFlight.clear();
    },
  };
}
