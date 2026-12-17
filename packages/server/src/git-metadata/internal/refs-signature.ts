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
      readonly scope: ConfigSignatureScope;
      readonly hasConditionalInclude: boolean;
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
  computeSignature(dirs: ValidatedGitDirs): Promise<RefsSignatureResult>;
}

interface LooseWalkState {
  fileCount: number;
  readonly entries: string[];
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

async function walkLooseRefsDir(
  dirPath: string,
  relPrefix: string,
  depth: number,
  now: () => number,
  state: LooseWalkState,
): Promise<LooseWalkOutcome> {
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
      const childOutcome = await walkLooseRefsDir(fullPath, relPath, depth + 1, now, state);
      if (childOutcome !== "ok") {
        return childOutcome;
      }
      continue;
    }

    if (dirent.isSymbolicLink()) {
      state.fileCount += 1;
      if (state.fileCount > MAX_LOOSE_REF_FILES) {
        return "too_many_loose_refs";
      }
      const [target, stamped] = await Promise.all([
        readlink(fullPath).catch(() => null),
        stampFile(fullPath, { now }),
      ]);
      if (target === null || stamped.kind === "unsignable" || stamped.kind === "directory") {
        return "unsignable";
      }
      state.entries.push(`${relPath}\0link:${target}\0${stamped.stamp}`);
      continue;
    }

    if (dirent.isFile()) {
      state.fileCount += 1;
      if (state.fileCount > MAX_LOOSE_REF_FILES) {
        return "too_many_loose_refs";
      }
      const stamped = await stampFile(fullPath, { now });
      if (stamped.kind === "unsignable" || stamped.kind === "directory") {
        return "unsignable";
      }
      state.entries.push(`${relPath}\0${stamped.stamp}`);
      continue;
    }

    // FIFO, socket, or special device inside refs/ -> fail closed.
    return "unsignable";
  }

  return "ok";
}

async function stampOptionalMetadataFile(
  filePath: string,
  now: () => number,
): Promise<string | null> {
  const stamped = await stampFile(filePath, { now });
  if (stamped.kind === "file" || stamped.kind === "missing") {
    return stamped.stamp;
  }
  return null;
}

export function createRefsSigner(options: RefsSignerOptions): RefsSigner {
  const { configSigner, getEnv, now } = options;

  return {
    async computeSignature(dirs: ValidatedGitDirs): Promise<RefsSignatureResult> {
      const env = getEnv();
      if (hasUnsignableGitConfigEnv(env)) {
        return { kind: "unsigned", reason: "other", scope: "worktree" };
      }

      const configSig = await configSigner.computeSignature(dirs);
      if (configSig === null) {
        return { kind: "unsigned", reason: "other", scope: "worktree" };
      }

      const [hasLegacyRemotes, packedRefsStamp, commonReftableStamp, worktreeReftableStamp] =
        await Promise.all([
          hasLegacyGitRemotesDir(dirs.commonDir),
          stampOptionalMetadataFile(join(dirs.commonDir, "packed-refs"), now),
          stampOptionalMetadataFile(join(dirs.commonDir, "reftable", "tables.list"), now),
          areEquivalentPaths(dirs.gitDir, dirs.commonDir)
            ? Promise.resolve("same")
            : stampOptionalMetadataFile(join(dirs.gitDir, "reftable", "tables.list"), now),
        ]);

      if (
        hasLegacyRemotes ||
        packedRefsStamp === null ||
        commonReftableStamp === null ||
        worktreeReftableStamp === null
      ) {
        return { kind: "unsigned", reason: "other", scope: configSig.scope };
      }

      const walkState: LooseWalkState = { fileCount: 0, entries: [] };
      const headsOutcome = await walkLooseRefsDir(
        join(dirs.commonDir, "refs", "heads"),
        "refs/heads",
        0,
        now,
        walkState,
      );
      if (headsOutcome !== "ok") {
        return {
          kind: "unsigned",
          reason: headsOutcome === "too_many_loose_refs" ? "too_many_loose_refs" : "other",
          scope: configSig.scope,
        };
      }

      const remotesOutcome = await walkLooseRefsDir(
        join(dirs.commonDir, "refs", "remotes"),
        "refs/remotes",
        0,
        now,
        walkState,
      );
      if (remotesOutcome !== "ok") {
        return {
          kind: "unsigned",
          reason: remotesOutcome === "too_many_loose_refs" ? "too_many_loose_refs" : "other",
          scope: configSig.scope,
        };
      }

      const stamp = [
        configSig.stamp,
        `packed:${packedRefsStamp}`,
        `reftable:${commonReftableStamp}`,
        `wt-reftable:${worktreeReftableStamp}`,
        ...walkState.entries,
      ].join("\0");

      return {
        kind: "signed",
        stamp,
        scope: configSig.scope,
        hasConditionalInclude: configSig.hasConditionalInclude,
      };
    },
  };
}
