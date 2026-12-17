import { resolve } from "node:path";
import type { Logger } from "pino";
import { withManagedGitDiscoveryCeiling } from "../utils/managed-workspace.js";
import { looksLikeDefiniteWindowsPath, normalizePathForComparison } from "../utils/path.js";
import type { RunGitCommand } from "../utils/run-git-command.js";
import {
  resolveGitCommonDir,
  resolveGitDirsFromAncestors,
  resolveGitDirsFromWorktreeRoot,
  type ResolvedGitDirs,
  type ValidatedGitDirs,
} from "./internal/git-dir-layout.js";
import { createGlobalConfigSigner } from "./internal/global-config-signature.js";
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
import { branchNameFromHeadsRef, parseObjectId, trimGitSpace } from "./internal/ref-name.js";
import { createTopologyCache } from "./internal/topology-cache.js";

export type {
  HeadFallbackReason,
  HeadState,
  RefOidResult,
  ResolvedGitDirs,
  ResolvedHeadState,
  ValidatedGitDirs,
};

export {
  readRebaseHeadBranch,
  readValidatedHeadState,
  readValidatedRefOid,
  resolveGitCommonDir,
  resolveGitDirsFromAncestors,
  resolveGitDirsFromWorktreeRoot,
};

export type GitMetadataLogger = Pick<Logger, "trace" | "warn"> & Partial<Pick<Logger, "debug">>;

export interface GitMetadataReaderOptions {
  readonly paseoHome?: string;
  readonly logger?: GitMetadataLogger;
  readonly now?: () => number;
  readonly env?: NodeJS.ProcessEnv;
  readonly maxTopologyEntries?: number;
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

  // Watcher & lifecycle integration (called by WorkspaceGitService / RepoGitTarget)
  setRepoWatchActive(
    commonDir: string,
    active: boolean,
    options?: { readonly isReftable?: boolean },
  ): void;
  invalidateRepo(commonDir: string, scope: "config" | "refs" | "all"): void;
  invalidateWorktree(cwdOrGitDir: string): void;
  clear(): void;
}

interface RepoWatchState {
  readonly active: boolean;
  readonly isReftable: boolean;
  epoch: number;
}

function normalizeRepoKey(commonDir: string): string {
  const resolvedPath = resolve(commonDir);
  return normalizePathForComparison(resolvedPath, looksLikeDefiniteWindowsPath(resolvedPath));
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
 * Combines direct fail-closed `.git` filesystem reads with a validated per-`cwd` topology cache.
 */
export function createGitMetadataReader(options: GitMetadataReaderOptions = {}): GitMetadataReader {
  const now = options.now ?? Date.now;
  const explicitEnv = options.env;
  const getEnv = explicitEnv ? () => explicitEnv : () => process.env;
  const logger = options.logger;

  const globalConfigSigner = createGlobalConfigSigner({ getEnv, now });
  const topologyCache = createTopologyCache({
    paseoHome: options.paseoHome,
    logger,
    now,
    getEnv,
    globalConfigSigner,
    maxEntries: options.maxTopologyEntries,
  });
  const repoWatchStates = new Map<string, RepoWatchState>();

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

    setRepoWatchActive(
      commonDir: string,
      active: boolean,
      watchOptions?: { readonly isReftable?: boolean },
    ): void {
      const key = normalizeRepoKey(commonDir);
      if (!active) {
        repoWatchStates.delete(key);
        return;
      }
      const existing = repoWatchStates.get(key);
      repoWatchStates.set(key, {
        active: true,
        isReftable: watchOptions?.isReftable ?? false,
        epoch: (existing?.epoch ?? 0) + 1,
      });
    },

    invalidateRepo(commonDir: string, scope: "config" | "refs" | "all"): void {
      const key = normalizeRepoKey(commonDir);
      const watchState = repoWatchStates.get(key);
      if (watchState) {
        watchState.epoch += 1;
      }
      if (scope === "all") {
        topologyCache.invalidateRepo(commonDir);
      }
    },

    invalidateWorktree(cwdOrGitDir: string): void {
      topologyCache.invalidateWorktree(cwdOrGitDir);
    },

    clear(): void {
      topologyCache.clear();
      globalConfigSigner.clear();
      repoWatchStates.clear();
    },
  };
}
