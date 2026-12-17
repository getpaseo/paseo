import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";

export const MAX_REF_FILE_BYTES = 4096;
export const MAX_GITFILE_BYTES = 1024 * 1024; // 1 MiB (Git's read_gitfile_gently cap)
export const MAX_PACKED_REFS_BYTES = 64 * 1024 * 1024; // 64 MiB

const READ_CHUNK_CAP_BYTES = 512 * 1024;
const NO_FOLLOW_FLAG = constants.O_NOFOLLOW;
const NON_BLOCK_FLAG = constants.O_NONBLOCK ?? 0;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Sentinel separating transient I/O errors (`EBUSY`, `EACCES`, `EPERM`, `EIO`, non-regular files)
 * from genuinely absent paths (`null` for `ENOENT`/`ENOTDIR`).
 */
export const UNREADABLE = Symbol("git-metadata.unreadable");
export type Unreadable = typeof UNREADABLE;

export type SafeBufferReadOutcome =
  | { readonly kind: "ok"; readonly buffer: Buffer }
  | { readonly kind: "missing" }
  | { readonly kind: "directory" }
  | { readonly kind: "symlink" }
  | { readonly kind: "too_large" }
  | { readonly kind: "unreadable"; readonly sentinel: Unreadable };

export type SafeTextReadOutcome =
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "missing" }
  | { readonly kind: "directory" }
  | { readonly kind: "symlink" }
  | { readonly kind: "too_large" }
  | { readonly kind: "invalid_utf8" }
  | { readonly kind: "unreadable"; readonly sentinel: Unreadable };

export interface SafeFileReadOptions {
  readonly maxBytes: number;
  /** Refuse symlinks (`O_NOFOLLOW` on POSIX, `lstat` pre-check on Windows). */
  readonly noFollow?: boolean;
}

export function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export function isMissingEntryError(error: unknown): boolean {
  const code = getErrnoCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function isSymlinkOpenError(code: string | undefined): boolean {
  // POSIX returns ELOOP for O_NOFOLLOW on symlinks; FreeBSD/macOS can also report EMLINK.
  return code === "ELOOP" || code === "EMLINK";
}

async function precheckNoFollowWithoutKernelFlag(
  filePath: string,
): Promise<SafeBufferReadOutcome | null> {
  try {
    const entry = await lstat(filePath);
    if (entry.isSymbolicLink()) {
      return { kind: "symlink" };
    }
    if (entry.isDirectory()) {
      return { kind: "directory" };
    }
    if (!entry.isFile()) {
      return { kind: "unreadable", sentinel: UNREADABLE };
    }
    return null;
  } catch (error) {
    if (isMissingEntryError(error)) {
      return { kind: "missing" };
    }
    return { kind: "unreadable", sentinel: UNREADABLE };
  }
}

function classifyOpenError(error: unknown, noFollow: boolean): SafeBufferReadOutcome {
  const code = getErrnoCode(error);
  if (isMissingEntryError(error)) {
    return { kind: "missing" };
  }
  if (noFollow && isSymlinkOpenError(code)) {
    return { kind: "symlink" };
  }
  if (code === "EISDIR") {
    return { kind: "directory" };
  }
  // Opening a FIFO with O_NONBLOCK when no writer is attached fails with ENXIO on some platforms.
  return { kind: "unreadable", sentinel: UNREADABLE };
}

function concatBoundedChunks(chunks: readonly Buffer[], total: number): Buffer {
  if (chunks.length === 0) {
    return Buffer.alloc(0);
  }
  if (chunks.length === 1) {
    return chunks[0];
  }
  return Buffer.concat(chunks, total);
}

async function readHandleBounded(
  handle: FileHandle,
  expectedSize: number,
  maxBytes: number,
): Promise<SafeBufferReadOutcome> {
  const chunks: Buffer[] = [];
  let total = 0;
  let nextChunkSize = Math.min(Math.max(expectedSize + 1, 64), maxBytes + 1, READ_CHUNK_CAP_BYTES);

  for (;;) {
    const remainingCap = maxBytes + 1 - total;
    const chunkSize = Math.min(nextChunkSize, remainingCap);
    const chunk = Buffer.allocUnsafe(chunkSize);
    const { bytesRead } = await handle.read(chunk, 0, chunkSize, total);
    if (bytesRead === 0) {
      break;
    }
    total += bytesRead;
    if (total > maxBytes) {
      return { kind: "too_large" };
    }
    chunks.push(chunk.subarray(0, bytesRead));
    if (bytesRead < chunkSize) {
      // Short read on a regular file indicates EOF.
      break;
    }
    nextChunkSize = Math.min(Math.max(chunkSize * 2, 4096), READ_CHUNK_CAP_BYTES);
  }

  return { kind: "ok", buffer: concatBoundedChunks(chunks, total) };
}

/**
 * Opens and reads a bounded regular file without blocking on POSIX FIFOs (`O_NONBLOCK`),
 * rejecting non-regular files via `fstat().isFile()`, and optionally refusing symlinks
 * (`O_NOFOLLOW` on POSIX; `lstat` on Windows where `O_NOFOLLOW` is undefined).
 */
export async function readSafeFileBuffer(
  filePath: string,
  options: SafeFileReadOptions,
): Promise<SafeBufferReadOutcome> {
  const noFollow = options.noFollow === true;
  if (noFollow && NO_FOLLOW_FLAG === undefined) {
    const precheck = await precheckNoFollowWithoutKernelFlag(filePath);
    if (precheck !== null) {
      return precheck;
    }
  }

  const flags =
    constants.O_RDONLY |
    NON_BLOCK_FLAG |
    (noFollow && NO_FOLLOW_FLAG !== undefined ? NO_FOLLOW_FLAG : 0);

  let handle: FileHandle;
  try {
    handle = await open(filePath, flags);
  } catch (error) {
    return classifyOpenError(error, noFollow);
  }

  try {
    const info = await handle.stat();
    if (info.isDirectory()) {
      return { kind: "directory" };
    }
    if (!info.isFile()) {
      return { kind: "unreadable", sentinel: UNREADABLE };
    }
    if (info.size > options.maxBytes) {
      return { kind: "too_large" };
    }
    return await readHandleBounded(handle, info.size, options.maxBytes);
  } catch (error) {
    if (isMissingEntryError(error)) {
      return { kind: "missing" };
    }
    return { kind: "unreadable", sentinel: UNREADABLE };
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Reads a bounded regular UTF-8 file using strict UTF-8 decoding (`fatal: true`).
 */
export async function readSafeUtf8File(
  filePath: string,
  options: SafeFileReadOptions,
): Promise<SafeTextReadOutcome> {
  const outcome = await readSafeFileBuffer(filePath, options);
  if (outcome.kind !== "ok") {
    return outcome;
  }
  try {
    return { kind: "ok", text: STRICT_UTF8_DECODER.decode(outcome.buffer) };
  } catch {
    return { kind: "invalid_utf8" };
  }
}

/**
 * Convenience wrapper for simple callers that distinguish content (`string`),
 * missing (`null`), and transient/unsafe read failure (`UNREADABLE`).
 */
export async function readSafeTextOrNull(
  filePath: string,
  options: SafeFileReadOptions,
): Promise<string | null | Unreadable> {
  const outcome = await readSafeUtf8File(filePath, options);
  if (outcome.kind === "ok") {
    return outcome.text;
  }
  if (outcome.kind === "missing") {
    return null;
  }
  return UNREADABLE;
}
