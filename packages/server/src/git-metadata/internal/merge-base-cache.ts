import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readRepositoryRootGitDir } from "../../utils/git-repository-discovery.js";
import { areEquivalentPaths } from "../../utils/path.js";
import type { RunGitCommand } from "../../utils/run-git-command.js";
import type { GitConfigLogger } from "./config-snapshot.js";
import { stampFile } from "./file-stamp.js";
import { detectReftableStorage, type ValidatedGitDirs } from "./git-dir-layout.js";
import { READ_ONLY_GIT_ENV } from "./read-only-git-env.js";
import { parseObjectId, trimGitSpace } from "./ref-name.js";
import { isMissingEntryError, readSafeFileBuffer } from "./safe-file-read.js";
import {
  createBoundedLruCache,
  makeRepoKey,
  withOptionalManagedCeiling,
  type BoundedLruCache,
} from "./scoped-cache.js";

const DEFAULT_MAX_MERGE_BASE_ENTRIES = 2048;
/** Bounds the one-off `packed-refs` scan per change; larger ref stores skip merge-base caching. */
const MAX_MERGE_BASE_PACKED_REFS_BYTES = 8 * 1024 * 1024;
const MAX_CLEAN_PACKED_REFS_ENTRIES = 256;

const REPLACE_REF_PREFIX_BYTES = Buffer.from("refs/replace/", "ascii");

const GRAPH_RELOCATING_ENV_KEYS = [
  "GIT_DIR",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_REPLACE_REF_BASE",
  "GIT_GRAFT_FILE",
  "GIT_SHALLOW_FILE",
  "GIT_NO_REPLACE_OBJECTS",
] as const;

export interface MergeBaseCacheOptions {
  readonly paseoHome?: string;
  readonly logger?: GitConfigLogger;
  readonly now?: () => number;
  readonly getEnv: () => NodeJS.ProcessEnv;
  readonly maxEntries?: number;
}

export interface MergeBaseReadOptions {
  readonly runGit: RunGitCommand;
  readonly force?: boolean;
}

export interface MergeBaseCache {
  readMergeBase(
    cwd: string,
    dirs: ValidatedGitDirs,
    headOid: string,
    baseOid: string,
    options: MergeBaseReadOptions,
  ): Promise<string | null>;
  invalidateRepo(commonDir: string): void;
  clear(): void;
}

interface CachedMergeBaseEntry {
  readonly commonDir: string;
  readonly mergeBaseOid: string;
}

interface ImmutabilityProof {
  readonly repoKey: string;
  readonly packedRefsToken: string;
}

function hasGraphRelocatingEnv(env: NodeJS.ProcessEnv): boolean {
  return GRAPH_RELOCATING_ENV_KEYS.some((key) => Boolean(env[key]));
}

function isAsciiWhitespaceByte(byte: number): boolean {
  return byte === 0x20 || (byte >= 0x09 && byte <= 0x0d);
}

function bufferStartsWithAt(buf: Buffer, start: number, end: number, prefix: Buffer): boolean {
  const len = prefix.length;
  if (end - start < len) {
    return false;
  }
  for (let index = 0; index < len; index += 1) {
    if (buf[start + index] !== prefix[index]) {
      return false;
    }
  }
  return true;
}

function lineHasPackedReplaceRef(buf: Buffer, lineStart: number, lineEnd: number): boolean {
  if (lineEnd <= lineStart) {
    return false;
  }
  const firstByte = buf[lineStart];
  if (firstByte === 0x23 || firstByte === 0x5e) {
    return false;
  }
  const separator = buf.indexOf(0x20, lineStart);
  if (separator <= lineStart || separator >= lineEnd) {
    return false;
  }
  let refStart = separator + 1;
  let refEnd = lineEnd;
  while (refStart < refEnd && buf[refStart] <= 0x20) {
    refStart += 1;
  }
  while (refEnd > refStart && buf[refEnd - 1] <= 0x20) {
    refEnd -= 1;
  }
  return bufferStartsWithAt(buf, refStart, refEnd, REPLACE_REF_PREFIX_BYTES);
}

/**
 * Byte-level scanner checking whether a raw `packed-refs` Buffer contains any `refs/replace/*`
 * entry. Skips `#` comment/header lines and `^` peeled-tag lines without allocating UTF-8 strings.
 */
export function bufferHasPackedReplaceRef(buf: Buffer): boolean {
  const len = buf.length;
  let lineStart = 0;
  while (lineStart < len && isAsciiWhitespaceByte(buf[lineStart])) {
    lineStart += 1;
  }

  while (lineStart < len) {
    const nextNewline = buf.indexOf(0x0a, lineStart);
    const lineEnd = nextNewline === -1 ? len : nextNewline;
    if (lineHasPackedReplaceRef(buf, lineStart, lineEnd)) {
      return true;
    }
    lineStart = nextNewline === -1 ? len : nextNewline + 1;
  }

  return false;
}

async function isDirectoryPath(targetPath: string): Promise<boolean> {
  try {
    const info = await stat(targetPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function isPathStrictlyAbsent(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return false;
  } catch (error) {
    return isMissingEntryError(error);
  }
}

async function verifyPackedRefsFreeOfReplaceRefs(input: {
  readonly commonDir: string;
  readonly repoKey: string;
  readonly now: () => number;
  readonly packedRefsCleanCache: BoundedLruCache<string>;
}): Promise<string | null> {
  const { commonDir, repoKey, now, packedRefsCleanCache } = input;
  const packedRefsPath = join(commonDir, "packed-refs");
  const stamp = await stampFile(packedRefsPath, { now });
  if (stamp.kind === "missing") {
    return "missing";
  }
  if (stamp.kind !== "file") {
    return null;
  }
  if (packedRefsCleanCache.get(repoKey) === stamp.stamp) {
    packedRefsCleanCache.touch(repoKey, stamp.stamp);
    return stamp.stamp;
  }
  const read = await readSafeFileBuffer(packedRefsPath, {
    maxBytes: MAX_MERGE_BASE_PACKED_REFS_BYTES,
    noFollow: true,
  });
  if (read.kind !== "ok") {
    return null;
  }
  if (bufferHasPackedReplaceRef(read.buffer)) {
    packedRefsCleanCache.delete(repoKey);
    return null;
  }
  packedRefsCleanCache.touch(repoKey, stamp.stamp);
  return stamp.stamp;
}

async function checkGraphImmutability(input: {
  readonly dirs: ValidatedGitDirs;
  readonly env: NodeJS.ProcessEnv;
  readonly now: () => number;
  readonly packedRefsCleanCache: BoundedLruCache<string>;
}): Promise<ImmutabilityProof | null> {
  const { dirs, env, now, packedRefsCleanCache } = input;
  if (hasGraphRelocatingEnv(env)) {
    return null;
  }
  const repoKey = makeRepoKey(dirs.commonDir);
  const checkWorktreeShallow = dirs.gitDir !== dirs.commonDir;
  const [
    hasObjectsDir,
    refStorage,
    replaceAbsent,
    graftsAbsent,
    commonShallowAbsent,
    worktreeShallowAbsent,
    packedRefsToken,
  ] = await Promise.all([
    isDirectoryPath(join(dirs.commonDir, "objects")),
    detectReftableStorage(dirs),
    isPathStrictlyAbsent(join(dirs.commonDir, "refs", "replace")),
    isPathStrictlyAbsent(join(dirs.commonDir, "info", "grafts")),
    isPathStrictlyAbsent(join(dirs.commonDir, "shallow")),
    checkWorktreeShallow
      ? isPathStrictlyAbsent(join(dirs.gitDir, "shallow"))
      : Promise.resolve(true),
    verifyPackedRefsFreeOfReplaceRefs({
      commonDir: dirs.commonDir,
      repoKey,
      now,
      packedRefsCleanCache,
    }),
  ]);

  if (
    !hasObjectsDir ||
    refStorage !== "files" ||
    !replaceAbsent ||
    !graftsAbsent ||
    !commonShallowAbsent ||
    !worktreeShallowAbsent ||
    packedRefsToken === null
  ) {
    return null;
  }

  return { repoKey, packedRefsToken };
}

export function createMergeBaseCache(options: MergeBaseCacheOptions): MergeBaseCache {
  const now = options.now ?? Date.now;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_MERGE_BASE_ENTRIES;
  const entries = createBoundedLruCache<CachedMergeBaseEntry>(maxEntries);
  const packedRefsCleanCache = createBoundedLruCache<string>(MAX_CLEAN_PACKED_REFS_ENTRIES);
  const inFlight = new Map<string, Promise<string | null>>();
  let invalidationGeneration = 0;

  return {
    async readMergeBase(
      cwd: string,
      dirs: ValidatedGitDirs,
      headOid: string,
      baseOid: string,
      readOptions: MergeBaseReadOptions,
    ): Promise<string | null> {
      const normalizedHead = parseObjectId(headOid);
      const normalizedBase = parseObjectId(baseOid);
      if (!normalizedHead || !normalizedBase) {
        return null;
      }
      if (normalizedHead === normalizedBase) {
        return normalizedHead;
      }

      const normalizedCwd = resolve(cwd);
      const canCache = maxEntries > 0 && readRepositoryRootGitDir(normalizedCwd) === null;
      const beforeProof = canCache
        ? await checkGraphImmutability({
            dirs,
            env: options.getEnv(),
            now,
            packedRefsCleanCache,
          })
        : null;

      const repoKey = beforeProof?.repoKey ?? makeRepoKey(dirs.commonDir);
      const cacheKey = `${repoKey}\0${normalizedHead}\0${normalizedBase}`;

      if (beforeProof !== null && !readOptions.force) {
        const cached = entries.get(cacheKey);
        if (cached !== undefined) {
          entries.touch(cacheKey, cached);
          return cached.mergeBaseOid;
        }
        const existing = inFlight.get(cacheKey);
        if (existing) {
          return existing;
        }
      }

      const generationBefore = invalidationGeneration;
      const effectiveRunGit = withOptionalManagedCeiling(readOptions.runGit, options.paseoHome);
      const execute = async (): Promise<string | null> => {
        const result = await effectiveRunGit(["merge-base", normalizedHead, normalizedBase], {
          cwd: normalizedCwd,
          envOverlay: READ_ONLY_GIT_ENV,
          acceptExitCodes: [0, 1, 128],
          logger: options.logger,
        });
        if (result.exitCode !== 0 || result.truncated) {
          return null;
        }
        const mergeBaseOid = parseObjectId(trimGitSpace(result.stdout));
        if (!mergeBaseOid) {
          return null;
        }
        if (beforeProof !== null && invalidationGeneration === generationBefore) {
          const afterProof = await checkGraphImmutability({
            dirs,
            env: options.getEnv(),
            now,
            packedRefsCleanCache,
          });
          if (
            afterProof !== null &&
            afterProof.packedRefsToken === beforeProof.packedRefsToken &&
            invalidationGeneration === generationBefore
          ) {
            entries.touch(cacheKey, { commonDir: dirs.commonDir, mergeBaseOid });
          }
        }
        return mergeBaseOid;
      };

      if (beforeProof === null || readOptions.force) {
        return execute();
      }

      const promise = execute().finally(() => {
        if (inFlight.get(cacheKey) === promise) {
          inFlight.delete(cacheKey);
        }
      });
      inFlight.set(cacheKey, promise);
      return promise;
    },

    invalidateRepo(commonDir: string): void {
      invalidationGeneration += 1;
      const normalized = resolve(commonDir);
      const repoKey = makeRepoKey(normalized);
      packedRefsCleanCache.delete(repoKey);
      for (const [key, entry] of entries.entries()) {
        if (areEquivalentPaths(entry.commonDir, normalized)) {
          entries.delete(key);
        }
      }
      for (const key of inFlight.keys()) {
        if (key.startsWith(`${repoKey}\0`)) {
          inFlight.delete(key);
        }
      }
    },

    clear(): void {
      invalidationGeneration += 1;
      entries.clear();
      inFlight.clear();
      packedRefsCleanCache.clear();
    },
  };
}
