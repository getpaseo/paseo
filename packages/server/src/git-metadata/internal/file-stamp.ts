import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { isMissingEntryError, readSafeFileBuffer } from "./safe-file-read.js";

/** Files modified within this margin are hashed (<= 64 KiB) or treated as unsignable (> 64 KiB). */
export const RACY_WRITE_MARGIN_MS = 2_000;
/** Maximum byte size for racy-window SHA-256 hashing. */
export const MAX_RACY_HASH_BYTES = 64 * 1024;

export interface FileStampOptions {
  readonly now?: () => number;
  /**
   * Earlier wall-clock anchor used when revalidating a cached or bracketed stamp whose files
   * may have aged past the 2 s racy window since the original stamp was captured. Small files
   * (<= 64 KiB) that were racy at `racyAnchorMs` are hashed again so aging across the 2 s
   * boundary neither causes a spurious cache miss nor misses an earlier same-mtime racy write.
   */
  readonly racyAnchorMs?: number;
  /** When true and the file was hashed within the racy window, decode UTF-8 text to avoid a second read. */
  readonly includeContentText?: boolean;
}

export type FileStampResult =
  | { readonly kind: "missing"; readonly stamp: "missing" }
  | { readonly kind: "directory"; readonly stamp: string }
  | {
      readonly kind: "file";
      readonly stamp: string;
      readonly racyHashed: boolean;
      readonly contentText?: string;
    }
  | { readonly kind: "unsignable" };

function formatInode(stats: Stats): string {
  return typeof stats.ino === "number" && Number.isFinite(stats.ino) && stats.ino !== 0
    ? String(stats.ino)
    : "-";
}

/**
 * Produces a racy-write-safe filesystem stamp (`mtimeMs:ctimeMs:size:ino`, plus SHA-256 content
 * hash for regular files <= 64 KiB modified within the last 2 seconds). Declines signing
 * (`{ kind: "unsignable" }`) for > 64 KiB files still inside the 2 s racy window or on I/O errors.
 */
export async function stampFile(
  filePath: string,
  options?: FileStampOptions,
): Promise<FileStampResult> {
  let info: Stats;
  try {
    info = await stat(filePath);
  } catch (error) {
    if (isMissingEntryError(error)) {
      return { kind: "missing", stamp: "missing" };
    }
    return { kind: "unsignable" };
  }

  const ino = formatInode(info);
  const baseTuple = `${info.mtimeMs}:${info.ctimeMs}:${info.size}:${ino}`;

  if (info.isDirectory()) {
    return { kind: "directory", stamp: `dir:${baseTuple}` };
  }
  if (!info.isFile()) {
    return { kind: "unsignable" };
  }

  const nowMs = (options?.now ?? Date.now)();
  const newestMs = Math.max(info.mtimeMs, info.ctimeMs);
  const currentlyRacy = nowMs - newestMs < RACY_WRITE_MARGIN_MS;
  const anchoredRacy =
    options?.racyAnchorMs !== undefined &&
    options.racyAnchorMs - newestMs < RACY_WRITE_MARGIN_MS &&
    info.size <= MAX_RACY_HASH_BYTES;

  if (currentlyRacy || anchoredRacy) {
    if (info.size > MAX_RACY_HASH_BYTES) {
      return { kind: "unsignable" };
    }
    const read = await readSafeFileBuffer(filePath, { maxBytes: MAX_RACY_HASH_BYTES });
    if (read.kind === "missing") {
      return { kind: "missing", stamp: "missing" };
    }
    if (read.kind !== "ok") {
      return { kind: "unsignable" };
    }
    const hash = createHash("sha256").update(read.buffer).digest("hex");
    return {
      kind: "file",
      stamp: `file:${baseTuple}:${hash}`,
      racyHashed: true,
      ...(options?.includeContentText ? { contentText: read.buffer.toString("utf8") } : {}),
    };
  }

  return { kind: "file", stamp: `file:${baseTuple}`, racyHashed: false };
}

export interface AnchoredStamp {
  readonly stamp: string;
  readonly stampedAtMs: number;
  readonly hasRacyHash: boolean;
}

/**
 * Returns the racy-window anchor timestamp to pass on a bracketed follow-up stamp when the
 * initial stamp included any racy-hashed files.
 */
export function getRacyAnchorMs(stamp: AnchoredStamp | null | undefined): number | undefined {
  return stamp?.hasRacyHash ? stamp.stampedAtMs : undefined;
}

/**
 * Compares a cached stamp against a newly computed `current` stamp, revalidating with
 * `cached.stampedAtMs` when `cached.hasRacyHash` is true so files aging past the 2 s racy
 * window upgrade seamlessly without spurious cache misses or missed same-mtime writes.
 */
export async function matchOrUpgradeAnchoredStamp<T extends AnchoredStamp>(input: {
  readonly cached: AnchoredStamp;
  readonly current: T;
  readonly restampAtAnchor: (racyAnchorMs: number) => Promise<T | null>;
}): Promise<
  { readonly matched: false } | { readonly matched: true; readonly stamp: AnchoredStamp }
> {
  const { cached, current, restampAtAnchor } = input;
  if (cached.stamp === current.stamp) {
    return { matched: true, stamp: cached };
  }
  if (!cached.hasRacyHash) {
    return { matched: false };
  }
  const anchored = await restampAtAnchor(cached.stampedAtMs);
  if (anchored !== null && anchored.stamp === cached.stamp) {
    return {
      matched: true,
      stamp: {
        stamp: current.stamp,
        stampedAtMs: current.stampedAtMs,
        hasRacyHash: current.hasRacyHash,
      },
    };
  }
  return { matched: false };
}

/**
 * Runs an async read bracketed by `computeStamp` before and after. Returns `stableStamp`
 * only when both stamps are non-null and identical, preventing mid-flight edits from
 * poisoning a cache entry.
 */
export async function withBracketedStamp<T>(
  computeStamp: () => Promise<string | null>,
  read: () => Promise<T>,
): Promise<{ readonly value: T; readonly stableStamp: string | null }> {
  const before = await computeStamp();
  const value = await read();
  if (before === null) {
    return { value, stableStamp: null };
  }
  const after = await computeStamp();
  return {
    value,
    stableStamp: after !== null && after === before ? after : null,
  };
}
