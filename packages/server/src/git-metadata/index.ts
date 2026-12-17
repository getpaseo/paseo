import type { Logger } from "pino";
import { withManagedGitDiscoveryCeiling } from "../utils/managed-workspace.js";
import type { RunGitCommand } from "../utils/run-git-command.js";
import { makeRepoKey } from "./internal/scoped-cache.js";
import { createConfigCache } from "./internal/config-cache.js";
import { createConfigSigner } from "./internal/config-signature.js";
import {
  GitConfigSnapshot,
  hasLegacyGitRemotesDir,
  readGitConfigSnapshot,
} from "./internal/config-snapshot.js";
import {
  detectReftableStorage,
  resolveGitCommonDir,
  resolveGitDirsFromAncestors,
  resolveGitDirsFromWorktreeRoot,
  type ResolvedGitDirs,
  type ValidatedGitDirs,
} from "./internal/git-dir-layout.js";
import {
  createGlobalConfigSigner,
  hasGitConfigFileEnvOverride,
} from "./internal/global-config-signature.js";
import {
  readRebaseHeadBranch,
  readValidatedHeadState,
  readValidatedRefOid,
  type HeadFallbackReason,
  type HeadState,
  type RefOidResult,
  type ResolvedHeadState,
} from "./internal/head-reader.js";
import { ownRetainedString } from "./internal/own-retained-string.js";
import { READ_ONLY_GIT_ENV } from "./internal/read-only-git-env.js";
import {
  branchNameFromHeadsRef,
  isSyntheticPrRemote,
  parseObjectId,
  sortGitRemoteNames,
  trimGitSpace,
} from "./internal/ref-name.js";
import { createRefsCache } from "./internal/refs-cache.js";
import { createRefsSigner } from "./internal/refs-signature.js";
import { readRepoRefsSnapshot, type RepoRefsSnapshot } from "./internal/refs-snapshot.js";
import { createMergeBaseCache } from "./internal/merge-base-cache.js";
import { createTopologyCache } from "./internal/topology-cache.js";

export type {
  HeadFallbackReason,
  HeadState,
  RefOidResult,
  RepoRefsSnapshot,
  ResolvedGitDirs,
  ResolvedHeadState,
  ValidatedGitDirs,
};

export {
  GitConfigSnapshot,
  hasGitConfigFileEnvOverride,
  hasLegacyGitRemotesDir,
  isSyntheticPrRemote,
  parseObjectId,
  readGitConfigSnapshot,
  readRebaseHeadBranch,
  readRepoRefsSnapshot,
  readValidatedHeadState,
  readValidatedRefOid,
  resolveGitCommonDir,
  resolveGitDirsFromAncestors,
  resolveGitDirsFromWorktreeRoot,
  sortGitRemoteNames,
};

/**
 * Checks whether `commonDir` uses Git's `reftable` ref backend. Fails closed (`true`)
 * on transient stat errors so callers never assume files-backend watcher semantics when unsure.
 */
export async function isReftableRepository(commonDir: string): Promise<boolean> {
  const status = await detectReftableStorage({ gitDir: commonDir, commonDir });
  return status !== "files";
}

export type GitMetadataLogger = Pick<Logger, "trace" | "warn"> & Partial<Pick<Logger, "debug">>;

export interface GitMetadataReaderOptions {
  readonly paseoHome?: string;
  readonly logger?: GitMetadataLogger;
  readonly now?: () => number;
  readonly env?: NodeJS.ProcessEnv;
  readonly maxTopologyEntries?: number;
  readonly maxConfigEntries?: number;
  readonly maxRefsEntries?: number;
  readonly maxMergeBaseEntries?: number;
}

export interface GitMetadataReadOptions {
  readonly runGit: RunGitCommand;
  readonly force?: boolean;
}

export interface GitMetadataReader {
  readTopology(cwd: string, options: GitMetadataReadOptions): Promise<ValidatedGitDirs | null>;
  readHead(
    cwd: string,
    dirs: ValidatedGitDirs,
    options: GitMetadataReadOptions,
  ): Promise<ResolvedHeadState | null>;
  readConfig(
    cwd: string,
    dirs: ValidatedGitDirs,
    options: GitMetadataReadOptions,
  ): Promise<GitConfigSnapshot | null>;
  readRefsSnapshot(
    cwd: string,
    dirs: ValidatedGitDirs,
    options: GitMetadataReadOptions & { readonly config?: GitConfigSnapshot | null },
  ): Promise<RepoRefsSnapshot | null>;
  readMergeBase(
    cwd: string,
    dirs: ValidatedGitDirs,
    headOid: string,
    baseOid: string,
    options: GitMetadataReadOptions,
  ): Promise<string | null>;

  // Watcher & lifecycle integration (called by WorkspaceGitService / RepoGitTarget)
  setRepoWatchActive(
    commonDir: string,
    active: boolean,
    options?: { readonly isReftable?: boolean },
  ): void;
  invalidateRepo(commonDir: string, scope: "config" | "refs" | "all"): void;
  /**
   * Invalidates cached topology for `cwdOrGitDir` along with any shared repository config/refs
   * snapshots and watch epoch belonging to its repository. Callers that already know the
   * repository `commonDir` can pass it so repo-shared snapshots still invalidate even if the
   * worktree's topology entry was previously evicted.
   */
  invalidateWorktree(cwdOrGitDir: string, options?: { readonly commonDir?: string | null }): void;
  clear(): void;
}

interface RepoWatchState {
  readonly active: boolean;
  readonly isReftable: boolean;
  epoch: number;
  configRevision: number;
}

async function readRebaseBranchViaGitDir(
  cwd: string,
  runGit: RunGitCommand,
  logger: GitMetadataLogger | undefined,
): Promise<string | null> {
  try {
    const { stdout } = await runGit(["rev-parse", "--absolute-git-dir"], {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
      logger,
    });
    const absGitDir = stdout.replace(/\r?\n$/, "");
    return absGitDir ? readRebaseHeadBranch(absGitDir) : null;
  } catch {
    return null;
  }
}

async function readHeadViaGitCli(
  cwd: string,
  dirs: ValidatedGitDirs,
  reason: HeadFallbackReason,
  runGit: RunGitCommand,
  logger: GitMetadataLogger | undefined,
): Promise<ResolvedHeadState | null> {
  const symrefResult = await runGit(["symbolic-ref", "--quiet", "HEAD"], {
    cwd,
    envOverlay: READ_ONLY_GIT_ENV,
    acceptExitCodes: [0, 1, 128],
    logger,
  });

  if (symrefResult.exitCode === 0) {
    const rawRef = trimGitSpace(symrefResult.stdout);
    const branch = branchNameFromHeadsRef(rawRef);
    if (branch) {
      const oidResult = await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], {
        cwd,
        envOverlay: READ_ONLY_GIT_ENV,
        acceptExitCodes: [0, 1, 128],
        logger,
      });
      if (oidResult.exitCode === 0) {
        const oid = parseObjectId(trimGitSpace(oidResult.stdout));
        if (oid) {
          return {
            kind: "branch",
            branch,
            ref: ownRetainedString(rawRef),
            headOid: oid,
          };
        }
      }
      return {
        kind: "unborn",
        branch,
        ref: ownRetainedString(rawRef),
        headOid: null,
      };
    }
  }

  if (symrefResult.exitCode === 128) {
    return null;
  }

  const oidResult = await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], {
    cwd,
    envOverlay: READ_ONLY_GIT_ENV,
    acceptExitCodes: [0, 1, 128],
    logger,
  });
  if (oidResult.exitCode !== 0) {
    return null;
  }
  const headOid = parseObjectId(trimGitSpace(oidResult.stdout));
  if (!headOid) {
    return null;
  }

  const isNonBranchSymref = symrefResult.exitCode === 0;
  let rebaseBranch: string | null = null;
  if (!isNonBranchSymref) {
    rebaseBranch = await readRebaseHeadBranch(dirs.gitDir);
    if (rebaseBranch === null && reason === "relocating_env") {
      rebaseBranch = await readRebaseBranchViaGitDir(cwd, runGit, logger);
    }
  }
  return {
    kind: "detached",
    headOid,
    rebaseBranch,
  };
}

/**
 * Creates an instance-scoped Git metadata reader with no shared cache or session globals.
 * Combines direct fail-closed `.git` filesystem reads with validated topology, config, and
 * repository refs memoization shared safely across linked worktrees of a repository.
 */
export function createGitMetadataReader(options: GitMetadataReaderOptions = {}): GitMetadataReader {
  const now = options.now ?? Date.now;
  const explicitEnv = options.env;
  const getEnv = explicitEnv ? () => explicitEnv : () => process.env;
  const logger = options.logger;

  const repoWatchStates = new Map<string, RepoWatchState>();
  let nextWatchEpoch = 0;
  const bumpWatchedRepoConfigRevision = (commonDir: string): void => {
    const watchState = repoWatchStates.get(makeRepoKey(commonDir));
    if (watchState?.active) {
      watchState.configRevision += 1;
    }
  };
  const globalConfigSigner = createGlobalConfigSigner({ getEnv, now });
  const configSigner = createConfigSigner({ globalConfigSigner, getEnv, now });
  const refsSigner = createRefsSigner({ configSigner, getEnv, now });

  const topologyCache = createTopologyCache({
    paseoHome: options.paseoHome,
    logger,
    now,
    getEnv,
    globalConfigSigner,
    maxEntries: options.maxTopologyEntries,
  });
  const configCache = createConfigCache({
    paseoHome: options.paseoHome,
    logger,
    getEnv,
    configSigner,
    onRepoConfigChanged: bumpWatchedRepoConfigRevision,
    maxEntries: options.maxConfigEntries,
  });
  const refsCache = createRefsCache({
    paseoHome: options.paseoHome,
    logger,
    getEnv,
    configSigner,
    refsSigner,
    readConfig: (cwd, dirs, readOptions) => configCache.readConfig(cwd, dirs, readOptions),
    isConfigSnapshotCurrentForStamp: (dirs, snapshot, configStamp) =>
      configCache.isSnapshotCurrentForStamp(dirs, snapshot, configStamp),
    getRepoWatchState: (commonDir) => repoWatchStates.get(makeRepoKey(commonDir)) ?? null,
    maxEntries: options.maxRefsEntries,
  });
  const mergeBaseCache = createMergeBaseCache({
    paseoHome: options.paseoHome,
    logger,
    now,
    getEnv,
    maxEntries: options.maxMergeBaseEntries,
  });

  return {
    readTopology(cwd: string, readOptions: GitMetadataReadOptions) {
      return topologyCache.readTopology(cwd, readOptions);
    },

    async readHead(
      cwd: string,
      dirs: ValidatedGitDirs,
      readOptions: GitMetadataReadOptions,
    ): Promise<ResolvedHeadState | null> {
      const state = await readValidatedHeadState(dirs, { env: getEnv() });
      if (state.kind !== "fallback") {
        return state;
      }
      logger?.trace?.(
        { cwd, gitDir: dirs.gitDir, reason: state.reason },
        "Falling back to git CLI for HEAD resolution",
      );
      const effectiveRunGit = options.paseoHome
        ? withManagedGitDiscoveryCeiling(readOptions.runGit, options.paseoHome)
        : readOptions.runGit;
      return readHeadViaGitCli(cwd, dirs, state.reason, effectiveRunGit, logger);
    },

    readConfig(cwd: string, dirs: ValidatedGitDirs, readOptions: GitMetadataReadOptions) {
      return configCache.readConfig(cwd, dirs, readOptions);
    },

    readRefsSnapshot(
      cwd: string,
      dirs: ValidatedGitDirs,
      readOptions: GitMetadataReadOptions & { readonly config?: GitConfigSnapshot | null },
    ) {
      return refsCache.readRefsSnapshot(cwd, dirs, readOptions);
    },

    readMergeBase(
      cwd: string,
      dirs: ValidatedGitDirs,
      headOid: string,
      baseOid: string,
      readOptions: GitMetadataReadOptions,
    ) {
      return mergeBaseCache.readMergeBase(cwd, dirs, headOid, baseOid, readOptions);
    },

    setRepoWatchActive(
      commonDir: string,
      active: boolean,
      watchOptions?: { readonly isReftable?: boolean },
    ): void {
      const key = makeRepoKey(commonDir);
      if (!active) {
        repoWatchStates.delete(key);
        refsCache.invalidateWatchState(commonDir);
        return;
      }
      // Fail closed to stamp validation when `isReftable` is omitted.
      const isReftable = watchOptions?.isReftable ?? true;
      nextWatchEpoch += 1;
      repoWatchStates.set(key, {
        active: true,
        isReftable,
        epoch: nextWatchEpoch,
        configRevision: 0,
      });
      if (isReftable) {
        refsCache.invalidateWatchState(commonDir);
      }
    },

    invalidateRepo(commonDir: string, scope: "config" | "refs" | "all"): void {
      const key = makeRepoKey(commonDir);
      const watchState = repoWatchStates.get(key);
      if (watchState) {
        nextWatchEpoch += 1;
        watchState.epoch = nextWatchEpoch;
      }
      if (scope === "config" || scope === "all") {
        configCache.invalidateRepo(commonDir);
        // RepoRefsSnapshot includes upstream tracking and remote names derived from config.
        refsCache.invalidateRepo(commonDir);
      } else if (scope === "refs") {
        refsCache.invalidateRepo(commonDir);
      }
      if (scope === "all") {
        topologyCache.invalidateRepo(commonDir);
        mergeBaseCache.invalidateRepo(commonDir);
      }
    },

    invalidateWorktree(
      cwdOrGitDir: string,
      invalidateOptions?: { readonly commonDir?: string | null },
    ): void {
      const affectedCommonDirs = new Set<string>([
        ...topologyCache.invalidateWorktree(cwdOrGitDir),
        ...configCache.invalidateWorktree(cwdOrGitDir),
        ...refsCache.invalidateWorktree(cwdOrGitDir),
      ]);
      if (invalidateOptions?.commonDir) {
        affectedCommonDirs.add(invalidateOptions.commonDir);
      }
      for (const commonDir of affectedCommonDirs) {
        const watchState = repoWatchStates.get(makeRepoKey(commonDir));
        if (watchState) {
          nextWatchEpoch += 1;
          watchState.epoch = nextWatchEpoch;
        }
        configCache.invalidateRepo(commonDir);
        refsCache.invalidateRepo(commonDir);
      }
    },

    clear(): void {
      topologyCache.clear();
      configCache.clear();
      refsCache.clear();
      mergeBaseCache.clear();
      globalConfigSigner.clear();
      repoWatchStates.clear();
    },
  };
}
