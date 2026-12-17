import { resolve } from "node:path";
import { readRepositoryRootGitDir } from "../../utils/git-repository-discovery.js";
import { withManagedGitDiscoveryCeiling } from "../../utils/managed-workspace.js";
import { areEquivalentPaths } from "../../utils/path.js";
import type { GitCommandResult, RunGitCommand } from "../../utils/run-git-command.js";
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
  normalizeConfigContainmentKey,
} from "./global-config-signature.js";
import { ownRetainedString } from "./own-retained-string.js";
import { READ_ONLY_GIT_ENV } from "./read-only-git-env.js";
import type { RefsSignatureResult, RefsSigner } from "./refs-signature.js";

const DEFAULT_MAX_REFS_ENTRIES = 256;
const SYNTHETIC_PR_REMOTE_PREFIX = "paseo-pr-";

const FOR_EACH_REF_ARGS = [
  "for-each-ref",
  "--format=%(refname)%00%(symref)%00%(upstream)%00%(upstream:remoteref)%00%(objectname)%00%(upstream:track,nobracket)",
  "refs/heads/",
  "refs/remotes/",
] as const;

export interface RepoRefsSnapshot {
  readonly refs: ReadonlySet<string>;
  readonly refOids: ReadonlyMap<string, string>;
  readonly upstreams: ReadonlyMap<string, string>;
  readonly branchUpstreams: ReadonlyMap<string, { readonly ref: string; readonly track: string }>;
  readonly remoteHeads: ReadonlyMap<string, string>;
  readonly remotes: readonly string[];
}

export interface RepoWatchSnapshotState {
  readonly active: boolean;
  readonly isReftable: boolean;
  readonly epoch: number;
}

type RefsValidation =
  | { readonly kind: "watch"; readonly epoch: number; readonly configRevision: number }
  | {
      readonly kind: "stamp";
      readonly stamp: string;
      readonly stampedAtMs: number;
      readonly hasRacyHash: boolean;
    };

interface CachedRefsEntry {
  readonly scope: ConfigSignatureScope;
  readonly commonDir: string;
  readonly gitDir: string;
  readonly worktreeRoot: string;
  readonly snapshot: RepoRefsSnapshot;
  readonly configSnapshot: GitConfigSnapshot | null;
  readonly hasWorktreeConfigExtension: boolean;
  readonly validation: RefsValidation;
}

interface InFlightWorktreeRefsRead {
  readonly promise: Promise<RepoRefsSnapshot | null>;
  readonly worktreeRoot: string;
  readonly gitDir: string;
}

export interface RefsCacheOptions {
  readonly paseoHome?: string;
  readonly logger?: GitConfigLogger;
  readonly getEnv: () => NodeJS.ProcessEnv;
  readonly configSigner: ConfigSigner;
  readonly refsSigner: RefsSigner;
  readonly readConfig: (
    cwd: string,
    dirs: ValidatedGitDirs,
    options: { readonly runGit: RunGitCommand; readonly force?: boolean },
  ) => Promise<GitConfigSnapshot | null>;
  readonly getRepoConfigRevision: (commonDir: string) => number;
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
  invalidateWorktree(cwdOrGitDir: string): void;
  clear(): void;
}

function makeRepoKey(commonDir: string): string {
  return normalizeConfigContainmentKey(commonDir);
}

function makeWorktreeKey(commonDir: string, gitDir: string): string {
  return `${normalizeConfigContainmentKey(commonDir)}\0${normalizeConfigContainmentKey(gitDir)}`;
}

function isSyntheticPrRemoteName(remote: string): boolean {
  return remote.startsWith(SYNTHETIC_PR_REMOTE_PREFIX);
}

function collectRemoteHeads(
  symrefs: ReadonlyMap<string, string>,
  refs: ReadonlySet<string>,
): Map<string, string> {
  const remoteHeads = new Map<string, string>();
  for (const [ref, target] of symrefs) {
    if (!ref.startsWith("refs/remotes/") || !ref.endsWith("/HEAD")) {
      continue;
    }
    const remote = ref.slice("refs/remotes/".length, -"/HEAD".length);
    if (isSyntheticPrRemoteName(remote)) {
      continue;
    }
    if (target.startsWith("refs/remotes/") && refs.has(target)) {
      remoteHeads.set(ownRetainedString(remote), target);
    }
  }
  return remoteHeads;
}

function recordForEachRefLine(
  line: string,
  state: {
    readonly refs: Set<string>;
    readonly refOids: Map<string, string>;
    readonly upstreams: Map<string, string>;
    readonly branchUpstreams: Map<string, { readonly ref: string; readonly track: string }>;
    readonly symrefs: Map<string, string>;
  },
): void {
  const parts = line.split("\0");
  const rawRef = parts[0] ?? "";
  if (!rawRef) {
    return;
  }
  const ref = ownRetainedString(rawRef);
  const rawSymref = parts[1] ?? "";
  const rawUpstream = parts[2] ?? "";
  const rawUpstreamSource = parts[3] ?? "";
  const rawObjectName = parts[4] ?? "";
  const rawUpstreamTrack = parts[5] ?? "";

  state.refs.add(ref);
  if (rawObjectName) {
    state.refOids.set(ref, ownRetainedString(rawObjectName));
  }
  if (rawSymref) {
    state.symrefs.set(ref, ownRetainedString(rawSymref));
  }
  if (ref.startsWith("refs/heads/")) {
    state.branchUpstreams.set(ref, {
      ref: ownRetainedString(rawUpstream),
      track: ownRetainedString(rawUpstreamTrack),
    });
  }
  // A branch stands for its upstream only when the remote branch carries the same name. Git
  // also tracks the start point (`git switch -c feature origin/main`), which says nothing about
  // which branch the user means.
  if (rawUpstream && rawUpstreamSource === rawRef) {
    state.upstreams.set(ref, ownRetainedString(rawUpstream));
  }
}

export function parseForEachRefOutput(
  stdout: string,
  remotes: readonly string[],
): RepoRefsSnapshot {
  const refs = new Set<string>();
  const refOids = new Map<string, string>();
  const upstreams = new Map<string, string>();
  const branchUpstreams = new Map<string, { readonly ref: string; readonly track: string }>();
  const symrefs = new Map<string, string>();
  const state = { refs, refOids, upstreams, branchUpstreams, symrefs };

  let cursor = 0;
  while (cursor < stdout.length) {
    const newlineIndex = stdout.indexOf("\n", cursor);
    const end = newlineIndex === -1 ? stdout.length : newlineIndex;
    const lineEnd = end > cursor && stdout.charCodeAt(end - 1) === 13 ? end - 1 : end;
    const line = stdout.slice(cursor, lineEnd);
    cursor = newlineIndex === -1 ? stdout.length : newlineIndex + 1;
    if (line) {
      recordForEachRefLine(line, state);
    }
  }

  const remoteHeads = collectRemoteHeads(symrefs, refs);
  const ownedRemotes = Array.from(new Set(remotes), (remote) => ownRetainedString(remote)).sort(
    (a, b) => b.length - a.length || a.localeCompare(b),
  );

  return {
    refs,
    refOids,
    upstreams,
    branchUpstreams,
    remoteHeads,
    remotes: ownedRemotes,
  };
}

function parseRemoteNames(stdout: string): readonly string[] {
  return stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((remote) => ownRetainedString(remote))
    .sort((a, b) => b.length - a.length || a.localeCompare(b));
}

/**
 * Stateless `for-each-ref` (+ optional `git remote`) reader shared by both `GitMetadataReader`
 * and standalone callers such as `worktree-base-ref.ts`. Throws on Git failures so callers
 * without a fallback never mistake a Git error for an empty repository.
 */
export async function readRepoRefsSnapshot(
  cwd: string,
  runGit: RunGitCommand,
  options?: { readonly remotes?: readonly string[]; readonly logger?: GitConfigLogger },
): Promise<RepoRefsSnapshot> {
  const [refsResult, remotesResult] = await Promise.all([
    runGit([...FOR_EACH_REF_ARGS], {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
      logger: options?.logger,
    }),
    options?.remotes !== undefined
      ? Promise.resolve<GitCommandResult | null>(null)
      : runGit(["remote"], {
          cwd,
          envOverlay: READ_ONLY_GIT_ENV,
          logger: options?.logger,
        }),
  ]);
  const remotes =
    options?.remotes !== undefined
      ? options.remotes
      : parseRemoteNames(remotesResult?.stdout ?? "");
  return parseForEachRefOutput(refsResult.stdout, remotes);
}

async function runForEachRefSnapshotForCache(input: {
  readonly cwd: string;
  readonly runGit: RunGitCommand;
  readonly config: GitConfigSnapshot | null;
  readonly hasLegacyRemotes: boolean;
  readonly logger?: GitConfigLogger;
}): Promise<RepoRefsSnapshot | null> {
  const knownRemotes =
    input.config !== null && !input.hasLegacyRemotes ? input.config.getRemotes() : undefined;
  let refsResult: GitCommandResult;
  let remotesResult: GitCommandResult | null;
  try {
    [refsResult, remotesResult] = await Promise.all([
      input.runGit([...FOR_EACH_REF_ARGS], {
        cwd: input.cwd,
        envOverlay: READ_ONLY_GIT_ENV,
        logger: input.logger,
      }),
      knownRemotes !== undefined
        ? Promise.resolve<GitCommandResult | null>(null)
        : input.runGit(["remote"], {
            cwd: input.cwd,
            envOverlay: READ_ONLY_GIT_ENV,
            logger: input.logger,
          }),
    ]);
  } catch {
    return null;
  }
  if (refsResult.truncated || remotesResult?.truncated) {
    return null;
  }
  const remotes =
    knownRemotes !== undefined ? knownRemotes : parseRemoteNames(remotesResult?.stdout ?? "");
  return parseForEachRefOutput(refsResult.stdout, remotes);
}

export function createRefsCache(options: RefsCacheOptions): RefsCache {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_REFS_ENTRIES;
  const entries = new Map<string, CachedRefsEntry>();
  const repoInFlight = new Map<string, Promise<RepoRefsSnapshot | null>>();
  const worktreeInFlight = new Map<string, InFlightWorktreeRefsRead>();
  let invalidationGeneration = 0;

  const touchEntry = (key: string, entry: CachedRefsEntry): void => {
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

  const isWatchFastPathActive = (commonDir: string): RepoWatchSnapshotState | null => {
    const watchState = options.getRepoWatchState(commonDir);
    if (!watchState || !watchState.active || watchState.isReftable) {
      return null;
    }
    return watchState;
  };

  const isWatchEntryConfigFresh = (
    entry: CachedRefsEntry,
    configRevision: number,
    callerConfig: GitConfigSnapshot | null | undefined,
  ): boolean => {
    if (entry.validation.kind !== "watch" || entry.validation.configRevision !== configRevision) {
      return false;
    }
    if (callerConfig !== undefined && entry.configSnapshot !== callerConfig) {
      return false;
    }
    return true;
  };

  const tryMatchWatchEntry = async (
    dirs: ValidatedGitDirs,
    repoKey: string,
    worktreeKey: string,
    watchState: RepoWatchSnapshotState,
    callerConfig: GitConfigSnapshot | null | undefined,
  ): Promise<RepoRefsSnapshot | null> => {
    const configRevision = options.getRepoConfigRevision(dirs.commonDir);
    const wtKey = `wt:${worktreeKey}`;
    const wtEntry = entries.get(wtKey);
    if (
      wtEntry &&
      wtEntry.validation.kind === "watch" &&
      wtEntry.validation.epoch === watchState.epoch &&
      isWatchEntryConfigFresh(wtEntry, configRevision, callerConfig)
    ) {
      touchEntry(wtKey, wtEntry);
      return wtEntry.snapshot;
    }

    const sharedKey = `repo:${repoKey}`;
    const sharedEntry = entries.get(sharedKey);
    if (
      sharedEntry &&
      sharedEntry.validation.kind === "watch" &&
      sharedEntry.validation.epoch === watchState.epoch &&
      isWatchEntryConfigFresh(sharedEntry, configRevision, callerConfig)
    ) {
      if (!sharedEntry.hasWorktreeConfigExtension) {
        touchEntry(sharedKey, sharedEntry);
        return sharedEntry.snapshot;
      }
      const wtConfigStatus = await options.configSigner.isWorktreeConfigMissing(dirs.gitDir);
      if (wtConfigStatus === "missing") {
        touchEntry(sharedKey, sharedEntry);
        return sharedEntry.snapshot;
      }
    }

    return null;
  };

  const tryMatchStampEntry = async (
    dirs: ValidatedGitDirs,
    repoKey: string,
    worktreeKey: string,
    sig: Extract<RefsSignatureResult, { kind: "signed" }>,
    callerConfig: GitConfigSnapshot | null | undefined,
  ): Promise<RepoRefsSnapshot | null> => {
    const cacheKey = sig.scope === "shared" ? `repo:${repoKey}` : `wt:${worktreeKey}`;
    const entry = entries.get(cacheKey);
    if (!entry || entry.validation.kind !== "stamp") {
      return null;
    }

    let matched = entry.validation.stamp === sig.stamp;
    let updatedValidation = entry.validation;
    if (!matched && entry.validation.hasRacyHash) {
      const anchoredSig = await options.refsSigner.computeSignature(dirs, {
        racyAnchorMs: entry.validation.stampedAtMs,
      });
      if (anchoredSig.kind === "signed" && anchoredSig.stamp === entry.validation.stamp) {
        matched = true;
        updatedValidation = {
          kind: "stamp",
          stamp: sig.stamp,
          stampedAtMs: sig.stampedAtMs,
          hasRacyHash: sig.hasRacyHash,
        };
      }
    }

    if (!matched) {
      entries.delete(cacheKey);
      return null;
    }

    if (
      callerConfig !== undefined &&
      callerConfig !== null &&
      entry.configSnapshot !== callerConfig &&
      !options.isConfigSnapshotCurrentForStamp(dirs, callerConfig, sig.configStamp)
    ) {
      return null;
    }

    const nextEntry =
      updatedValidation === entry.validation ? entry : { ...entry, validation: updatedValidation };
    touchEntry(cacheKey, nextEntry);
    return nextEntry.snapshot;
  };

  const resolveConfigForRefs = async (
    cwd: string,
    dirs: ValidatedGitDirs,
    readOptions: RefsReadOptions,
    hasLegacyRemotes: boolean,
    expectedConfigStamp: string | null,
  ): Promise<GitConfigSnapshot | null> => {
    if (hasLegacyRemotes || hasGitConfigFileEnvOverride(options.getEnv())) {
      return null;
    }
    if (readOptions.config === null) {
      return null;
    }
    if (readOptions.config !== undefined) {
      if (
        expectedConfigStamp === null ||
        options.isConfigSnapshotCurrentForStamp(dirs, readOptions.config, expectedConfigStamp)
      ) {
        return readOptions.config;
      }
    }
    return options.readConfig(cwd, dirs, {
      runGit: readOptions.runGit,
      force: readOptions.force,
    });
  };

  const tryStoreValidatedRefs = async (input: {
    readonly dirs: ValidatedGitDirs;
    readonly repoKey: string;
    readonly worktreeKey: string;
    readonly snapshot: RepoRefsSnapshot;
    readonly configSnapshot: GitConfigSnapshot | null;
    readonly hasWorktreeConfigExtension: boolean;
    readonly generationBefore: number;
    readonly watchBefore: RepoWatchSnapshotState | null;
    readonly configRevisionBefore: number;
    readonly watchColdConfigScope: ConfigSignatureScope | null;
    readonly beforeSig: RefsSignatureResult | null;
  }): Promise<void> => {
    const {
      dirs,
      repoKey,
      worktreeKey,
      snapshot,
      configSnapshot,
      hasWorktreeConfigExtension,
      generationBefore,
      watchBefore,
      configRevisionBefore,
      watchColdConfigScope,
      beforeSig,
    } = input;

    if (watchBefore !== null && watchColdConfigScope !== null) {
      const watchAfter = isWatchFastPathActive(dirs.commonDir);
      const configRevisionAfter = options.getRepoConfigRevision(dirs.commonDir);
      if (
        watchAfter !== null &&
        watchAfter.epoch === watchBefore.epoch &&
        configRevisionAfter === configRevisionBefore &&
        invalidationGeneration === generationBefore
      ) {
        const cacheKey =
          watchColdConfigScope === "shared" ? `repo:${repoKey}` : `wt:${worktreeKey}`;
        touchEntry(cacheKey, {
          scope: watchColdConfigScope,
          commonDir: dirs.commonDir,
          gitDir: dirs.gitDir,
          worktreeRoot: dirs.worktreeRoot,
          snapshot,
          configSnapshot,
          hasWorktreeConfigExtension,
          validation: {
            kind: "watch",
            epoch: watchAfter.epoch,
            configRevision: configRevisionAfter,
          },
        });
      }
      return;
    }

    if (beforeSig !== null && beforeSig.kind === "signed") {
      const afterSig = await options.refsSigner.computeSignature(
        dirs,
        beforeSig.hasRacyHash ? { racyAnchorMs: beforeSig.stampedAtMs } : undefined,
      );
      if (
        afterSig.kind === "signed" &&
        afterSig.stamp === beforeSig.stamp &&
        invalidationGeneration === generationBefore
      ) {
        const cacheKey = afterSig.scope === "shared" ? `repo:${repoKey}` : `wt:${worktreeKey}`;
        touchEntry(cacheKey, {
          scope: afterSig.scope,
          commonDir: dirs.commonDir,
          gitDir: dirs.gitDir,
          worktreeRoot: dirs.worktreeRoot,
          snapshot,
          configSnapshot,
          hasWorktreeConfigExtension,
          validation: {
            kind: "stamp",
            stamp: afterSig.stamp,
            stampedAtMs: beforeSig.stampedAtMs,
            hasRacyHash: afterSig.hasRacyHash,
          },
        });
      }
    }
  };

  const readCold = async (
    cwd: string,
    dirs: ValidatedGitDirs,
    repoKey: string,
    worktreeKey: string,
    readOptions: RefsReadOptions,
    precomputedBeforeSig: RefsSignatureResult | undefined,
    precomputedWatchScope: ConfigSignatureScope | null | undefined,
    canCache: boolean,
  ): Promise<RepoRefsSnapshot | null> => {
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
    const config = await resolveConfigForRefs(
      cwd,
      dirs,
      readOptions,
      hasLegacyRemotes,
      expectedConfigStamp,
    );
    // Capture configRevision AFTER resolving config so a cold config load doesn't self-invalidate
    // the watch entry we are about to store, while any subsequent config reload does.
    const configRevisionBefore = options.getRepoConfigRevision(dirs.commonDir);
    const snapshot = await runForEachRefSnapshotForCache({
      cwd,
      runGit: getEffectiveRunGit(readOptions.runGit),
      config,
      hasLegacyRemotes,
      logger: options.logger,
    });
    if (!snapshot) {
      return null;
    }

    if (effectiveCanCache && invalidationGeneration === generationBefore && !hasLegacyRemotes) {
      const hasWorktreeConfigExtension =
        config === null || isGitConfigBoolEnabled(config, "extensions.worktreeConfig", true);
      await tryStoreValidatedRefs({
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
        return readCold(
          normalizedCwd,
          dirs,
          repoKey,
          worktreeKey,
          readOptions,
          undefined,
          undefined,
          false,
        );
      }

      if (readOptions.force) {
        entries.delete(`repo:${repoKey}`);
        entries.delete(`wt:${worktreeKey}`);
        return readCold(
          normalizedCwd,
          dirs,
          repoKey,
          worktreeKey,
          readOptions,
          undefined,
          undefined,
          true,
        );
      }

      const watchState = isWatchFastPathActive(dirs.commonDir);
      if (watchState !== null) {
        const watchHit = await tryMatchWatchEntry(
          dirs,
          repoKey,
          worktreeKey,
          watchState,
          readOptions.config,
        );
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
          const stampHit = await tryMatchStampEntry(
            dirs,
            repoKey,
            worktreeKey,
            initialSig,
            readOptions.config,
          );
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
          return existingRepo;
        }
      }

      const existingWorktree = worktreeInFlight.get(worktreeKey);
      if (existingWorktree) {
        return existingWorktree.promise;
      }

      const registerRepo = canCoalesceAtRepoLevel && !repoInFlight.has(repoKey);
      const promise = readCold(
        normalizedCwd,
        dirs,
        repoKey,
        worktreeKey,
        readOptions,
        initialSig,
        watchColdScope,
        true,
      ).finally(() => {
        if (worktreeInFlight.get(worktreeKey)?.promise === promise) {
          worktreeInFlight.delete(worktreeKey);
        }
        if (registerRepo && repoInFlight.get(repoKey) === promise) {
          repoInFlight.delete(repoKey);
        }
      });

      worktreeInFlight.set(worktreeKey, {
        promise,
        worktreeRoot: dirs.worktreeRoot,
        gitDir: dirs.gitDir,
      });
      if (registerRepo) {
        repoInFlight.set(repoKey, promise);
      }
      return promise;
    },

    invalidateWatchState(commonDir: string): void {
      invalidationGeneration += 1;
      const normalized = resolve(commonDir);
      for (const [key, entry] of entries) {
        if (entry.validation.kind === "watch" && areEquivalentPaths(entry.commonDir, normalized)) {
          entries.delete(key);
        }
      }
    },

    invalidateRepo(commonDir: string): void {
      invalidationGeneration += 1;
      const normalized = resolve(commonDir);
      const repoKey = makeRepoKey(normalized);
      entries.delete(`repo:${repoKey}`);
      repoInFlight.delete(repoKey);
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
      repoInFlight.clear();
      worktreeInFlight.clear();
    },
  };
}
