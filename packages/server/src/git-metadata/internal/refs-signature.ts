import { readdir, readlink } from "node:fs/promises";
import { join } from "node:path";
import { areEquivalentPaths } from "../../utils/path.js";
import type { ConfigSignatureScope, ConfigSigner } from "./config-signature.js";
import { hasLegacyGitRemotesDir } from "./config-snapshot.js";
import { stampFile } from "./file-stamp.js";
import type { ValidatedGitDirs } from "./git-dir-layout.js";
import { hasUnsignableGitConfigEnv } from "./global-config-signature.js";
import { isMissingEntryError } from "./safe-file-read.js";

export const MAX_LOOSE_REF_FILES = 512;
export const MAX_LOOSE_REF_DEPTH = 16;

export type RefsSignatureResult =
  | {
      readonly kind: "signed";
      readonly stamp: string;
      readonly configStamp: string;
      readonly stampedAtMs: number;
      readonly hasRacyHash: boolean;
      readonly scope: ConfigSignatureScope;
    }
  | {
      readonly kind: "unsigned";
      readonly reason: "too_many_loose_refs" | "other";
      readonly scope: ConfigSignatureScope;
    };

export interface RefsSignerOptions {
  readonly configSigner: ConfigSigner;
  readonly getEnv: () => NodeJS.ProcessEnv;
  readonly now: () => number;
}

export interface RefsSigner {
  computeSignature(
    dirs: ValidatedGitDirs,
    options?: { readonly racyAnchorMs?: number },
  ): Promise<RefsSignatureResult>;
}

const LOOSE_REF_STAMP_CONCURRENCY = 24;

interface PendingLooseRefEntry {
  readonly slotIndex: number;
  readonly fullPath: string;
  readonly relPath: string;
  readonly isSymlink: boolean;
}

interface LooseWalkState {
  fileCount: number;
  hasRacyHash: boolean;
  readonly entries: string[];
  readonly pendingFiles: PendingLooseRefEntry[];
}

type LooseWalkOutcome = "ok" | "too_many_loose_refs" | "unsignable";

function compareCodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

async function stampLooseRefEntry(input: {
  readonly item: PendingLooseRefEntry;
  readonly stampedAtMs: number;
  readonly racyAnchorMs: number | undefined;
  readonly state: LooseWalkState;
}): Promise<LooseWalkOutcome> {
  const { item, stampedAtMs, racyAnchorMs, state } = input;
  const { fullPath, relPath, isSymlink, slotIndex } = item;
  const [target, stamped] = await Promise.all([
    isSymlink ? readlink(fullPath).catch(() => null) : Promise.resolve(""),
    stampFile(fullPath, { now: () => stampedAtMs, racyAnchorMs }),
  ]);
  if (target === null || stamped.kind === "unsignable" || stamped.kind === "directory") {
    return "unsignable";
  }
  if (stamped.kind === "file" && stamped.racyHashed) {
    state.hasRacyHash = true;
  }
  state.entries[slotIndex] = isSymlink
    ? `${relPath}\0link:${target}\0${stamped.stamp}`
    : `${relPath}\0${stamped.stamp}`;
  return "ok";
}

async function stampPendingLooseRefEntries(input: {
  readonly stampedAtMs: number;
  readonly racyAnchorMs: number | undefined;
  readonly state: LooseWalkState;
}): Promise<LooseWalkOutcome> {
  const { stampedAtMs, racyAnchorMs, state } = input;
  const pending = state.pendingFiles;
  if (pending.length === 0) {
    return "ok";
  }

  let nextIndex = 0;
  let outcome: LooseWalkOutcome = "ok";
  const workerCount = Math.min(LOOSE_REF_STAMP_CONCURRENCY, pending.length);

  async function worker(): Promise<void> {
    while (outcome === "ok") {
      const index = nextIndex;
      if (index >= pending.length) {
        return;
      }
      nextIndex = index + 1;
      const entryOutcome = await stampLooseRefEntry({
        item: pending[index]!,
        stampedAtMs,
        racyAnchorMs,
        state,
      });
      if (entryOutcome !== "ok") {
        outcome = entryOutcome;
        return;
      }
    }
  }

  if (workerCount === 1) {
    await worker();
  } else {
    const workers: Promise<void>[] = [];
    for (let i = 0; i < workerCount; i += 1) {
      workers.push(worker());
    }
    await Promise.all(workers);
  }

  pending.length = 0;
  return outcome;
}

async function walkLooseRefsDir(input: {
  readonly dirPath: string;
  readonly relPrefix: string;
  readonly depth: number;
  readonly state: LooseWalkState;
}): Promise<LooseWalkOutcome> {
  const { dirPath, relPrefix, depth, state } = input;
  if (depth > MAX_LOOSE_REF_DEPTH) {
    return "too_many_loose_refs";
  }

  let dirents;
  try {
    dirents = await readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    if (isMissingEntryError(error)) {
      state.entries.push(`${relPrefix}\0missing`);
      return "ok";
    }
    return "unsignable";
  }

  state.entries.push(`${relPrefix}\0dir`);
  dirents.sort((a, b) => compareCodeUnits(a.name, b.name));

  for (const dirent of dirents) {
    if (dirent.name.endsWith(".lock")) {
      // Active ref update lock in progress; fail closed so half-written ref state is never cached.
      return "unsignable";
    }
    const fullPath = join(dirPath, dirent.name);
    const relPath = `${relPrefix}/${dirent.name}`;

    if (dirent.isDirectory()) {
      const childOutcome = await walkLooseRefsDir({
        dirPath: fullPath,
        relPrefix: relPath,
        depth: depth + 1,
        state,
      });
      if (childOutcome !== "ok") {
        return childOutcome;
      }
      continue;
    }

    if (dirent.isSymbolicLink() || dirent.isFile()) {
      state.fileCount += 1;
      if (state.fileCount > MAX_LOOSE_REF_FILES) {
        return "too_many_loose_refs";
      }
      const slotIndex = state.entries.length;
      state.entries.push("");
      state.pendingFiles.push({
        slotIndex,
        fullPath,
        relPath,
        isSymlink: dirent.isSymbolicLink(),
      });
      continue;
    }

    // FIFO, socket, or special device inside refs/ -> fail closed.
    return "unsignable";
  }

  return "ok";
}

interface OptionalMetadataFileStamp {
  readonly stamp: string;
  readonly racyHashed: boolean;
}

async function stampOptionalMetadataFile(input: {
  readonly filePath: string;
  readonly stampedAtMs: number;
  readonly racyAnchorMs: number | undefined;
}): Promise<OptionalMetadataFileStamp | null> {
  const stamped = await stampFile(input.filePath, {
    now: () => input.stampedAtMs,
    racyAnchorMs: input.racyAnchorMs,
  });
  if (stamped.kind === "file") {
    return { stamp: stamped.stamp, racyHashed: stamped.racyHashed };
  }
  if (stamped.kind === "missing") {
    return { stamp: stamped.stamp, racyHashed: false };
  }
  return null;
}

interface RepoMetadataFileStamps {
  readonly packedRefs: OptionalMetadataFileStamp;
  readonly commonReftable: OptionalMetadataFileStamp;
  readonly worktreeReftable: OptionalMetadataFileStamp;
  readonly shallow: OptionalMetadataFileStamp;
  readonly grafts: OptionalMetadataFileStamp;
  readonly hasRacyHash: boolean;
}

async function stampRepoRefsMetadataFiles(input: {
  readonly dirs: ValidatedGitDirs;
  readonly stampedAtMs: number;
  readonly racyAnchorMs: number | undefined;
}): Promise<
  | { readonly kind: "ok"; readonly stamps: RepoMetadataFileStamps }
  | { readonly kind: "unsignable"; readonly hasWorktreeReftable: boolean }
> {
  const { dirs, stampedAtMs, racyAnchorMs } = input;
  const [hasLegacyRemotes, packedRefs, commonReftable, worktreeReftable, shallow, grafts] =
    await Promise.all([
      hasLegacyGitRemotesDir(dirs.commonDir),
      stampOptionalMetadataFile({
        filePath: join(dirs.commonDir, "packed-refs"),
        stampedAtMs,
        racyAnchorMs,
      }),
      stampOptionalMetadataFile({
        filePath: join(dirs.commonDir, "reftable", "tables.list"),
        stampedAtMs,
        racyAnchorMs,
      }),
      areEquivalentPaths(dirs.gitDir, dirs.commonDir)
        ? Promise.resolve<OptionalMetadataFileStamp>({ stamp: "missing", racyHashed: false })
        : stampOptionalMetadataFile({
            filePath: join(dirs.gitDir, "reftable", "tables.list"),
            stampedAtMs,
            racyAnchorMs,
          }),
      stampOptionalMetadataFile({
        filePath: join(dirs.commonDir, "shallow"),
        stampedAtMs,
        racyAnchorMs,
      }),
      stampOptionalMetadataFile({
        filePath: join(dirs.commonDir, "info", "grafts"),
        stampedAtMs,
        racyAnchorMs,
      }),
    ]);

  const hasWorktreeReftable = worktreeReftable !== null && worktreeReftable.stamp !== "missing";
  if (
    hasLegacyRemotes ||
    !packedRefs ||
    !commonReftable ||
    !worktreeReftable ||
    !shallow ||
    !grafts
  ) {
    return { kind: "unsignable", hasWorktreeReftable };
  }

  return {
    kind: "ok",
    stamps: {
      packedRefs,
      commonReftable,
      worktreeReftable,
      shallow,
      grafts,
      hasRacyHash:
        packedRefs.racyHashed ||
        commonReftable.racyHashed ||
        worktreeReftable.racyHashed ||
        shallow.racyHashed ||
        grafts.racyHashed,
    },
  };
}

export function createRefsSigner(options: RefsSignerOptions): RefsSigner {
  const { configSigner, getEnv, now } = options;

  return {
    async computeSignature(
      dirs: ValidatedGitDirs,
      computeOptions?: { readonly racyAnchorMs?: number },
    ): Promise<RefsSignatureResult> {
      const env = getEnv();
      if (hasUnsignableGitConfigEnv(env) || env.GIT_SHALLOW_FILE || env.GIT_GRAFT_FILE) {
        return { kind: "unsigned", reason: "other", scope: "worktree" };
      }

      const stampedAtMs = now();
      const racyAnchorMs = computeOptions?.racyAnchorMs;
      const configSig = await configSigner.computeSignature(dirs, {
        stampedAtMs,
        ...(racyAnchorMs !== undefined ? { racyAnchorMs } : {}),
      });
      if (configSig === null) {
        return { kind: "unsigned", reason: "other", scope: "worktree" };
      }

      const metadataResult = await stampRepoRefsMetadataFiles({
        dirs,
        stampedAtMs,
        racyAnchorMs,
      });
      if (metadataResult.kind === "unsignable") {
        const scope: ConfigSignatureScope =
          configSig.scope === "worktree" || metadataResult.hasWorktreeReftable
            ? "worktree"
            : "shared";
        return { kind: "unsigned", reason: "other", scope };
      }

      const { stamps } = metadataResult;
      const effectiveScope: ConfigSignatureScope =
        configSig.scope === "worktree" || stamps.worktreeReftable.stamp !== "missing"
          ? "worktree"
          : "shared";

      const walkState: LooseWalkState = {
        fileCount: 0,
        hasRacyHash: false,
        entries: [],
        pendingFiles: [],
      };
      const headsWalkOutcome = await walkLooseRefsDir({
        dirPath: join(dirs.commonDir, "refs", "heads"),
        relPrefix: "refs/heads",
        depth: 0,
        state: walkState,
      });
      const headsOutcome =
        headsWalkOutcome === "ok"
          ? await stampPendingLooseRefEntries({ stampedAtMs, racyAnchorMs, state: walkState })
          : headsWalkOutcome;
      const remotesWalkOutcome =
        headsOutcome === "ok"
          ? await walkLooseRefsDir({
              dirPath: join(dirs.commonDir, "refs", "remotes"),
              relPrefix: "refs/remotes",
              depth: 0,
              state: walkState,
            })
          : headsOutcome;
      const looseOutcome =
        remotesWalkOutcome === "ok"
          ? await stampPendingLooseRefEntries({ stampedAtMs, racyAnchorMs, state: walkState })
          : remotesWalkOutcome;
      if (looseOutcome !== "ok") {
        return {
          kind: "unsigned",
          reason: looseOutcome === "too_many_loose_refs" ? "too_many_loose_refs" : "other",
          scope: effectiveScope,
        };
      }

      const stamp = [
        configSig.stamp,
        `packed:${stamps.packedRefs.stamp}`,
        `reftable:${stamps.commonReftable.stamp}`,
        `wt-reftable:${stamps.worktreeReftable.stamp}`,
        `shallow:${stamps.shallow.stamp}`,
        `grafts:${stamps.grafts.stamp}`,
        ...walkState.entries,
      ].join("\0");

      return {
        kind: "signed",
        stamp,
        configStamp: configSig.stamp,
        stampedAtMs,
        hasRacyHash: configSig.hasRacyHash || stamps.hasRacyHash || walkState.hasRacyHash,
        scope: effectiveScope,
      };
    },
  };
}
