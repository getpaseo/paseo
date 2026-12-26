import { type BoundedLruCache, sharedEntryKey, worktreeEntryKey } from "./scoped-cache.js";
import type { ConfigSignatureScope, ConfigSigner } from "./config-signature.js";
import type { GitConfigSnapshot } from "./config-snapshot.js";
import { getRacyAnchorMs, matchOrUpgradeAnchoredStamp } from "./file-stamp.js";
import type { ValidatedGitDirs } from "./git-dir-layout.js";
import type { RefsSignatureResult, RefsSigner } from "./refs-signature.js";
import type { RepoRefsSnapshot } from "./refs-snapshot.js";

export interface RepoWatchSnapshotState {
  readonly active: boolean;
  readonly isReftable: boolean;
  readonly epoch: number;
  readonly configRevision: number;
}

export type RefsValidation =
  | { readonly kind: "watch"; readonly epoch: number; readonly configRevision: number }
  | {
      readonly kind: "stamp";
      readonly stamp: string;
      readonly stampedAtMs: number;
      readonly hasRacyHash: boolean;
    };

export interface CachedRefsEntry {
  readonly scope: ConfigSignatureScope;
  readonly commonDir: string;
  readonly gitDir: string;
  readonly worktreeRoot: string;
  readonly snapshot: RepoRefsSnapshot;
  readonly configSnapshot: GitConfigSnapshot | null;
  readonly hasWorktreeConfigExtension: boolean;
  readonly validation: RefsValidation;
}

function isWatchEntryCurrent(
  entry: CachedRefsEntry,
  watchState: RepoWatchSnapshotState,
  callerConfig: GitConfigSnapshot | null | undefined,
): boolean {
  if (
    entry.validation.kind !== "watch" ||
    entry.validation.epoch !== watchState.epoch ||
    entry.validation.configRevision !== watchState.configRevision
  ) {
    return false;
  }
  return callerConfig === undefined || entry.configSnapshot === callerConfig;
}

export async function matchWatchedRefsEntry(input: {
  readonly entries: BoundedLruCache<CachedRefsEntry>;
  readonly configSigner: ConfigSigner;
  readonly dirs: ValidatedGitDirs;
  readonly repoKey: string;
  readonly worktreeKey: string;
  readonly watchState: RepoWatchSnapshotState;
  readonly callerConfig: GitConfigSnapshot | null | undefined;
}): Promise<RepoRefsSnapshot | null> {
  const { entries, configSigner, dirs, repoKey, worktreeKey, watchState, callerConfig } = input;
  const wtKey = worktreeEntryKey(worktreeKey);
  const wtEntry = entries.get(wtKey);
  if (wtEntry && isWatchEntryCurrent(wtEntry, watchState, callerConfig)) {
    entries.touch(wtKey, wtEntry);
    return wtEntry.snapshot;
  }

  const sharedKey = sharedEntryKey(repoKey);
  const sharedEntry = entries.get(sharedKey);
  if (sharedEntry && isWatchEntryCurrent(sharedEntry, watchState, callerConfig)) {
    if (!sharedEntry.hasWorktreeConfigExtension) {
      entries.touch(sharedKey, sharedEntry);
      return sharedEntry.snapshot;
    }
    if ((await configSigner.isWorktreeConfigMissing(dirs.gitDir)) === "missing") {
      entries.touch(sharedKey, sharedEntry);
      return sharedEntry.snapshot;
    }
  }

  return null;
}

export async function matchStampedRefsEntry(input: {
  readonly entries: BoundedLruCache<CachedRefsEntry>;
  readonly refsSigner: RefsSigner;
  readonly isConfigSnapshotCurrentForStamp: (
    dirs: ValidatedGitDirs,
    snapshot: GitConfigSnapshot,
    configStamp: string,
  ) => boolean;
  readonly dirs: ValidatedGitDirs;
  readonly repoKey: string;
  readonly worktreeKey: string;
  readonly sig: Extract<RefsSignatureResult, { kind: "signed" }>;
  readonly callerConfig: GitConfigSnapshot | null | undefined;
}): Promise<RepoRefsSnapshot | null> {
  const {
    entries,
    refsSigner,
    isConfigSnapshotCurrentForStamp,
    dirs,
    repoKey,
    worktreeKey,
    sig,
    callerConfig,
  } = input;
  const cacheKey = sig.scope === "shared" ? sharedEntryKey(repoKey) : worktreeEntryKey(worktreeKey);
  const entry = entries.get(cacheKey);
  if (!entry || entry.validation.kind !== "stamp") {
    return null;
  }

  const match = await matchOrUpgradeAnchoredStamp({
    cached: entry.validation,
    current: sig,
    restampAtAnchor: async (racyAnchorMs) => {
      const anchored = await refsSigner.computeSignature(dirs, { racyAnchorMs });
      return anchored.kind === "signed" ? anchored : null;
    },
  });
  if (!match.matched) {
    entries.delete(cacheKey);
    return null;
  }

  if (
    callerConfig !== undefined &&
    callerConfig !== null &&
    entry.configSnapshot !== callerConfig &&
    !isConfigSnapshotCurrentForStamp(dirs, callerConfig, sig.configStamp)
  ) {
    return null;
  }

  const nextValidation: RefsValidation = { kind: "stamp", ...match.stamp };
  const nextEntry =
    match.stamp === entry.validation ? entry : { ...entry, validation: nextValidation };
  entries.touch(cacheKey, nextEntry);
  return nextEntry.snapshot;
}

export async function storeValidatedRefsEntry(input: {
  readonly entries: BoundedLruCache<CachedRefsEntry>;
  readonly refsSigner: RefsSigner;
  readonly getActiveWatchState: (commonDir: string) => RepoWatchSnapshotState | null;
  readonly getInvalidationGeneration: () => number;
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
}): Promise<void> {
  const {
    entries,
    refsSigner,
    getActiveWatchState,
    getInvalidationGeneration,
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
    const watchAfter = getActiveWatchState(dirs.commonDir);
    if (
      watchAfter !== null &&
      watchAfter.epoch === watchBefore.epoch &&
      watchAfter.configRevision === configRevisionBefore &&
      getInvalidationGeneration() === generationBefore
    ) {
      const cacheKey =
        watchColdConfigScope === "shared" ? sharedEntryKey(repoKey) : worktreeEntryKey(worktreeKey);
      entries.touch(cacheKey, {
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
          configRevision: watchAfter.configRevision,
        },
      });
    }
    return;
  }

  if (beforeSig !== null && beforeSig.kind === "signed") {
    const racyAnchorMs = getRacyAnchorMs(beforeSig);
    const afterSig = await refsSigner.computeSignature(
      dirs,
      racyAnchorMs !== undefined ? { racyAnchorMs } : undefined,
    );
    if (
      afterSig.kind === "signed" &&
      afterSig.stamp === beforeSig.stamp &&
      getInvalidationGeneration() === generationBefore
    ) {
      const cacheKey =
        afterSig.scope === "shared" ? sharedEntryKey(repoKey) : worktreeEntryKey(worktreeKey);
      entries.touch(cacheKey, {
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
}
