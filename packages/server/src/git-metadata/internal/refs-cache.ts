import { resolve } from "node:path";
import { readRepositoryRootGitDir } from "../../utils/git-repository-discovery.js";
import { areEquivalentPaths } from "../../utils/path.js";
import type { RunGitCommand } from "../../utils/run-git-command.js";
import type { ConfigReadOptions } from "./config-cache.js";
import type { ConfigSignatureScope, ConfigSigner } from "./config-signature.js";
import {
  type GitConfigLogger,
  type GitConfigSnapshot,
  hasLegacyGitRemotesDir,
  isGitConfigBoolEnabled,
} from "./config-snapshot.js";
import type { ValidatedGitDirs } from "./git-dir-layout.js";
import {
  hasGitConfigFileEnvOverride,
  hasUnsignableGitConfigEnv,
} from "./global-config-signature.js";
import type { RefsSignatureResult, RefsSigner } from "./refs-signature.js";
import { type RepoRefsSnapshot, runForEachRefSnapshotForCache } from "./refs-snapshot.js";
import {
  type CachedRefsEntry,
  matchStampedRefsEntry,
  matchWatchedRefsEntry,
  type RepoWatchSnapshotState,
  storeValidatedRefsEntry,
} from "./refs-validation.js";
import {
  createBoundedLruCache,
  evictRepoCacheEntries,
  evictWorktreeCacheEntries,
  type InFlightWorktreeEntry,
  makeRepoKey,
  makeWorktreeKey,
  registerScopedInFlight,
  sharedEntryKey,
  withOptionalManagedCeiling,
  worktreeEntryKey,
} from "./scoped-cache.js";

const DEFAULT_MAX_REFS_ENTRIES = 256;

export type { RepoWatchSnapshotState };

export interface RefsCacheOptions {
  readonly paseoHome?: string;
  readonly logger?: GitConfigLogger;
  readonly getEnv: () => NodeJS.ProcessEnv;
  readonly configSigner: ConfigSigner;
  readonly refsSigner: RefsSigner;
  readonly readConfig: (
    cwd: string,
    dirs: ValidatedGitDirs,
    options: ConfigReadOptions,
  ) => Promise<GitConfigSnapshot | null>;
  readonly isConfigSnapshotCurrentForStamp: (
    dirs: ValidatedGitDirs,
    snapshot: GitConfigSnapshot,
    configStamp: string,
  ) => boolean;
  readonly getRepoWatchState: (commonDir: string) => RepoWatchSnapshotState | null;
  readonly maxEntries?: number;
}

export interface RefsReadOptions {
  readonly runGit: RunGitCommand;
  readonly force?: boolean;
  readonly config?: GitConfigSnapshot | null;
}

export interface RefsCache {
  readRefsSnapshot(
    cwd: string,
    dirs: ValidatedGitDirs,
    options: RefsReadOptions,
  ): Promise<RepoRefsSnapshot | null>;
  invalidateWatchState(commonDir: string): void;
  invalidateRepo(commonDir: string): void;
  invalidateWorktree(cwdOrGitDir: string): readonly string[];
  clear(): void;
}

export function createRefsCache(options: RefsCacheOptions): RefsCache {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_REFS_ENTRIES;
  const entries = createBoundedLruCache<CachedRefsEntry>(maxEntries);
  const repoInFlight = new Map<string, Promise<RepoRefsSnapshot | null>>();
  const worktreeInFlight = new Map<string, InFlightWorktreeEntry<RepoRefsSnapshot | null>>();
  let invalidationGeneration = 0;

  const traceJoinedRead = (cwd: string, joinedInFlight: "repo" | "worktree"): void => {
    options.logger?.trace?.({ cwd, joinedInFlight }, "Joining in-flight refs read");
  };

  const isWatchFastPathActive = (commonDir: string): RepoWatchSnapshotState | null => {
    const watchState = options.getRepoWatchState(commonDir);
    if (!watchState || !watchState.active || watchState.isReftable) {
      return null;
    }
    return watchState;
  };

  const resolveConfigForRefs = async (input: {
    readonly cwd: string;
    readonly dirs: ValidatedGitDirs;
    readonly readOptions: RefsReadOptions;
    readonly hasLegacyRemotes: boolean;
    readonly expectedConfigStamp: string | null;
  }): Promise<GitConfigSnapshot | null> => {
    const { cwd, dirs, readOptions, hasLegacyRemotes, expectedConfigStamp } = input;
    if (
      hasLegacyRemotes ||
      hasGitConfigFileEnvOverride(options.getEnv()) ||
      readOptions.config === null
    ) {
      return null;
    }
    if (
      readOptions.config !== undefined &&
      (expectedConfigStamp === null ||
        options.isConfigSnapshotCurrentForStamp(dirs, readOptions.config, expectedConfigStamp))
    ) {
      return readOptions.config;
    }
    return options.readConfig(cwd, dirs, {
      runGit: readOptions.runGit,
      force: readOptions.force,
    });
  };

  const readCold = async (input: {
    readonly cwd: string;
    readonly dirs: ValidatedGitDirs;
    readonly repoKey: string;
    readonly worktreeKey: string;
    readonly readOptions: RefsReadOptions;
    readonly precomputedBeforeSig?: RefsSignatureResult;
    readonly precomputedWatchScope?: ConfigSignatureScope | null;
    readonly canCache: boolean;
  }): Promise<RepoRefsSnapshot | null> => {
    const {
      cwd,
      dirs,
      repoKey,
      worktreeKey,
      readOptions,
      precomputedBeforeSig,
      precomputedWatchScope,
      canCache,
    } = input;
    const effectiveCanCache = canCache && maxEntries > 0;
    const generationBefore = invalidationGeneration;
    const watchBefore = effectiveCanCache ? isWatchFastPathActive(dirs.commonDir) : null;

    let beforeSig: RefsSignatureResult | null = null;
    let watchColdConfigScope: ConfigSignatureScope | null = null;
    if (effectiveCanCache && watchBefore !== null) {
      watchColdConfigScope =
        precomputedWatchScope !== undefined
          ? precomputedWatchScope
          : ((await options.configSigner.computeSignature(dirs))?.scope ?? null);
    } else if (effectiveCanCache) {
      beforeSig = precomputedBeforeSig ?? (await options.refsSigner.computeSignature(dirs));
    }

    const hasLegacyRemotes = await hasLegacyGitRemotesDir(dirs.commonDir);
    const expectedConfigStamp =
      beforeSig !== null && beforeSig.kind === "signed" ? beforeSig.configStamp : null;
    const config = await resolveConfigForRefs({
      cwd,
      dirs,
      readOptions,
      hasLegacyRemotes,
      expectedConfigStamp,
    });
    // Capture watch configRevision AFTER resolving config so a cold config load doesn't
    // self-invalidate the watch entry we are about to store, while any subsequent reload does.
    const configRevisionBefore = isWatchFastPathActive(dirs.commonDir)?.configRevision ?? 0;
    const snapshot = await runForEachRefSnapshotForCache({
      cwd,
      runGit: withOptionalManagedCeiling(readOptions.runGit, options.paseoHome),
      config,
      hasLegacyRemotes,
      logger: options.logger,
    });
    if (!snapshot) {
      return null;
    }

    if (effectiveCanCache && invalidationGeneration === generationBefore && !hasLegacyRemotes) {
      const hasWorktreeConfigExtension =
        config === null ||
        isGitConfigBoolEnabled({
          config,
          key: "extensions.worktreeConfig",
          defaultOnUnknown: true,
        });
      await storeValidatedRefsEntry({
        entries,
        refsSigner: options.refsSigner,
        getActiveWatchState: isWatchFastPathActive,
        getInvalidationGeneration: () => invalidationGeneration,
        dirs,
        repoKey,
        worktreeKey,
        snapshot,
        configSnapshot: config,
        hasWorktreeConfigExtension,
        generationBefore,
        watchBefore,
        configRevisionBefore,
        watchColdConfigScope,
        beforeSig,
      });
    }

    return snapshot;
  };

  return {
    async readRefsSnapshot(
      cwd: string,
      dirs: ValidatedGitDirs,
      readOptions: RefsReadOptions,
    ): Promise<RepoRefsSnapshot | null> {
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
          canCache: false,
        });
      }

      if (readOptions.force) {
        entries.delete(sharedEntryKey(repoKey));
        entries.delete(worktreeEntryKey(worktreeKey));
        return readCold({
          cwd: normalizedCwd,
          dirs,
          repoKey,
          worktreeKey,
          readOptions,
          canCache: true,
        });
      }

      const watchState = isWatchFastPathActive(dirs.commonDir);
      if (watchState !== null) {
        const watchHit = await matchWatchedRefsEntry({
          entries,
          configSigner: options.configSigner,
          dirs,
          repoKey,
          worktreeKey,
          watchState,
          callerConfig: readOptions.config,
        });
        if (watchHit !== null) {
          return watchHit;
        }
      }

      let initialSig: RefsSignatureResult | undefined;
      let watchColdScope: ConfigSignatureScope | null | undefined;
      let canCoalesceAtRepoLevel = false;

      if (watchState !== null) {
        const configSig = await options.configSigner.computeSignature(dirs);
        watchColdScope = configSig ? configSig.scope : null;
        canCoalesceAtRepoLevel = watchColdScope === "shared";
      } else {
        initialSig = await options.refsSigner.computeSignature(dirs);
        if (initialSig.kind === "signed") {
          const stampHit = await matchStampedRefsEntry({
            entries,
            refsSigner: options.refsSigner,
            isConfigSnapshotCurrentForStamp: options.isConfigSnapshotCurrentForStamp,
            dirs,
            repoKey,
            worktreeKey,
            sig: initialSig,
            callerConfig: readOptions.config,
          });
          if (stampHit !== null) {
            return stampHit;
          }
          canCoalesceAtRepoLevel = initialSig.scope === "shared";
        } else {
          // Even when >512 loose refs prevent caching, concurrent sibling worktrees still
          // coalesce onto a single in-flight `git for-each-ref` when repo-scoped.
          canCoalesceAtRepoLevel =
            initialSig.reason === "too_many_loose_refs" && initialSig.scope === "shared";
        }
      }

      if (canCoalesceAtRepoLevel) {
        const existingRepo = repoInFlight.get(repoKey);
        if (existingRepo) {
          traceJoinedRead(normalizedCwd, "repo");
          return existingRepo;
        }
      }

      const existingWorktree = worktreeInFlight.get(worktreeKey);
      if (existingWorktree) {
        traceJoinedRead(normalizedCwd, "worktree");
        return existingWorktree.promise;
      }

      const registerRepo = canCoalesceAtRepoLevel && !repoInFlight.has(repoKey);
      return registerScopedInFlight({
        repoKey,
        worktreeKey,
        worktreeRoot: dirs.worktreeRoot,
        gitDir: dirs.gitDir,
        registerShared: registerRepo,
        repoInFlight,
        worktreeInFlight,
        run: () =>
          readCold({
            cwd: normalizedCwd,
            dirs,
            repoKey,
            worktreeKey,
            readOptions,
            precomputedBeforeSig: initialSig,
            precomputedWatchScope: watchColdScope,
            canCache: true,
          }),
      });
    },

    invalidateWatchState(commonDir: string): void {
      invalidationGeneration += 1;
      const normalized = resolve(commonDir);
      for (const [key, entry] of entries.entries()) {
        if (entry.validation.kind === "watch" && areEquivalentPaths(entry.commonDir, normalized)) {
          entries.delete(key);
        }
      }
    },

    invalidateRepo(commonDir: string): void {
      invalidationGeneration += 1;
      evictRepoCacheEntries({ commonDir, entries, repoInFlight, worktreeInFlight });
    },

    invalidateWorktree(cwdOrGitDir: string): readonly string[] {
      invalidationGeneration += 1;
      return evictWorktreeCacheEntries({ cwdOrGitDir, entries, worktreeInFlight });
    },

    clear(): void {
      invalidationGeneration += 1;
      entries.clear();
      repoInFlight.clear();
      worktreeInFlight.clear();
    },
  };
}
