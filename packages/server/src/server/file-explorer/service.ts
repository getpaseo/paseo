import { constants, promises as fs, type BigIntStats, type Stats } from "fs";
import type { FileHandle } from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import pLimit from "p-limit";
import { expandUserPath, resolvePathFromBase } from "../path-utils.js";
import { runGitCommand } from "../../utils/run-git-command.js";

export type ExplorerEntryKind = "file" | "directory";
export type ExplorerFileKind = "text" | "image" | "binary";
export type ExplorerEncoding = "utf-8" | "base64" | "none";

export interface ListDirectoryParams {
  root: string;
  relativePath?: string;
  /** Serves the per-entry lookups. Defaults to the real filesystem. */
  entryFileSystem?: EntryFileSystem;
}

export interface EntryFileSystem {
  realpath(path: string): Promise<string>;
  stat(path: string): Promise<Stats>;
}

export interface ReadFileParams {
  root: string;
  relativePath: string;
}

export interface WriteFileParams extends ReadFileParams {
  content: string;
  /** `base64` writes the decoded bytes, so binary files can be written too. */
  contentEncoding?: "utf-8" | "base64";
  expectedModifiedAt: string;
  expectedRevision?: string;
}

export type ExplorerFileVersion =
  | {
      status: "ready";
      cwd: string;
      path: string;
      size: number;
      modifiedAt: string;
      revision: string;
      kind?: ExplorerFileKind;
      mimeType?: string;
    }
  | { status: "missing"; cwd: string; path: string }
  | { status: "error"; cwd: string; path: string; error: string };

export type ExplorerFileWriteResult =
  | { status: "written"; modifiedAt: string; size: number; revision: string }
  | { status: "conflict"; version: ExplorerFileVersion }
  | { status: "error"; error: string };

export interface FileExplorerEntry {
  name: string;
  path: string;
  kind: ExplorerEntryKind;
  size: number;
  modifiedAt: string;
}

export interface FileExplorerDirectory {
  path: string;
  entries: FileExplorerEntry[];
}

export interface FileExplorerFile {
  path: string;
  kind: ExplorerFileKind;
  encoding: ExplorerEncoding;
  content?: string;
  mimeType?: string;
  size: number;
  modifiedAt: string;
  revision: string;
}

export interface FileExplorerFileBytes {
  path: string;
  kind: ExplorerFileKind;
  encoding: "utf-8" | "binary";
  bytes: Uint8Array;
  mimeType: string;
  size: number;
  modifiedAt: string;
  revision: string;
}

export interface FileExplorerFileStream {
  path: string;
  kind: ExplorerFileKind;
  encoding: "utf-8" | "binary";
  mimeType: string;
  size: number;
  modifiedAt: string;
  revision: string;
  chunks: AsyncIterable<Uint8Array>;
}

const TEXT_MIME_TYPES: Record<string, string> = {
  ".json": "application/json",
};

const BINARY_MIME_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".woff2": "font/woff2",
};

const DEFAULT_TEXT_MIME_TYPE = "text/plain";
const FILE_TYPE_SAMPLE_BYTES = 8192;
export const FILE_EXPLORER_STREAM_CHUNK_BYTES = 256 * 1024;
export const MAX_EDITABLE_FILE_BYTES = 1024 * 1024;
const MAX_CONCURRENT_DIRECTORY_ENTRY_STATS = 16;
/**
 * Server-side cap for inline file reads (`readExplorerFileBytes` /
 * `readExplorerFile`): the bytes are buffered whole and sent over the JSON
 * channel, so without a cap a huge file could OOM the daemon. Applied inside
 * the read regardless of any client-supplied `maxBytes`; the streaming
 * download path (`streamExplorerFile`) is not subject to it. 10 MiB keeps
 * inline display generous while bounding a single allocation.
 */
export const MAX_EXPLORER_INLINE_FILE_BYTES = 10 * 1024 * 1024;
const FILE_TOO_LARGE_TO_DISPLAY_MESSAGE = "File is too large to display";
const READ_FILE_OPEN_FLAGS =
  process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;
const ACCESS_OUTSIDE_WORKSPACE_MESSAGE = "Access outside of workspace is not allowed";

function fileRevision(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}`;
}

function matchesExpectedRevision(
  stats: BigIntStats,
  expectedModifiedAt: string,
  expectedRevision?: string,
): boolean {
  return expectedRevision
    ? fileRevision(stats) === expectedRevision
    : stats.mtime.toISOString() === expectedModifiedAt;
}

/**
 * Per-path async mutex serializing the revision re-check + rename inside
 * `writeExplorerFile`, keyed by resolved absolute path: writes to different
 * files never block each other, while two in-process writes to the same file
 * cannot both pass the expected-revision check against the same revision.
 * This only excludes writers in this process; an external writer can still
 * land between the re-check and the rename.
 */
const explorerWriteLocks = new Map<string, Promise<void>>();

async function withExplorerWriteLock<T>(resolvedPath: string, run: () => Promise<T>): Promise<T> {
  const previous = explorerWriteLocks.get(resolvedPath) ?? Promise.resolve();
  let releaseLock: () => void = () => undefined;
  const currentLock = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  // A rejected predecessor must neither block this waiter nor reject the
  // chain: queue behind it either way and swallow its rejection below, so
  // the lock can never leak and FIFO order is preserved.
  const chained = previous.then(
    () => currentLock,
    () => currentLock,
  );
  explorerWriteLocks.set(resolvedPath, chained);
  try {
    await previous.catch(() => undefined);
    return await run();
  } finally {
    releaseLock();
    if (explorerWriteLocks.get(resolvedPath) === chained) {
      explorerWriteLocks.delete(resolvedPath);
    }
  }
}

const IMAGE_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

interface ScopedPathParams {
  root: string;
  relativePath?: string;
  /** The realpath of `root`, when this request has already resolved it. */
  canonicalRoot?: string;
  /** Resolves a path below the root. */
  fileSystem?: Pick<EntryFileSystem, "realpath">;
}

interface ScopedPath {
  canonicalRoot: string;
  requestedPath: string;
  resolvedPath: string;
}

interface EntryPayloadParams {
  root: string;
  canonicalRoot: string;
  relativeDirectory: string;
  name: string;
  fileSystem: EntryFileSystem;
}

export async function listDirectoryEntries({
  root,
  relativePath = ".",
  entryFileSystem = fs,
}: ListDirectoryParams): Promise<FileExplorerDirectory> {
  const directoryPath = await resolveScopedPath({ root, relativePath });
  const stats = await fs.stat(directoryPath.resolvedPath);

  if (!stats.isDirectory()) {
    throw new Error("Requested path is not a directory");
  }

  const relativeDirectory = normalizeRelativePath({
    root,
    targetPath: directoryPath.requestedPath,
  });
  const names = await fs.readdir(directoryPath.resolvedPath);

  // Bounds one listing, so a large directory cannot fill the libuv queue ahead of unrelated reads.
  const limit = pLimit(MAX_CONCURRENT_DIRECTORY_ENTRY_STATS);
  const entriesWithNulls = await limit.map(names, async (name) => {
    try {
      return await buildEntryPayload({
        root,
        canonicalRoot: directoryPath.canonicalRoot,
        relativeDirectory,
        name,
        fileSystem: entryFileSystem,
      });
    } catch (error) {
      // One unavailable child must not hide the rest of the directory.
      if (
        isMissingEntryError(error) ||
        isEntryPermissionError(error) ||
        isOutsideWorkspaceError(error)
      ) {
        return null;
      }
      throw error;
    }
  });
  const entries = entriesWithNulls.filter((entry): entry is FileExplorerEntry => entry !== null);

  entries.sort((a, b) => {
    const modifiedComparison = new Date(b.modifiedAt).getTime() - new Date(a.modifiedAt).getTime();
    if (modifiedComparison !== 0) {
      return modifiedComparison;
    }
    return a.name.localeCompare(b.name);
  });

  return { path: relativeDirectory, entries };
}

export async function readExplorerFile({
  root,
  relativePath,
}: ReadFileParams): Promise<FileExplorerFile> {
  const file = await readExplorerFileBytes({ root, relativePath });

  if (file.kind === "image") {
    return {
      path: file.path,
      kind: file.kind,
      encoding: "base64",
      content: Buffer.from(file.bytes).toString("base64"),
      mimeType: file.mimeType,
      size: file.size,
      modifiedAt: file.modifiedAt,
      revision: file.revision,
    };
  }

  if (file.kind === "binary") {
    return {
      path: file.path,
      kind: file.kind,
      encoding: "none",
      mimeType: file.mimeType,
      size: file.size,
      modifiedAt: file.modifiedAt,
      revision: file.revision,
    };
  }

  return {
    path: file.path,
    kind: file.kind,
    encoding: "utf-8",
    content: Buffer.from(file.bytes).toString("utf-8"),
    mimeType: file.mimeType,
    size: file.size,
    modifiedAt: file.modifiedAt,
    revision: file.revision,
  };
}

export async function readExplorerFileBytes({
  root,
  relativePath,
}: ReadFileParams): Promise<FileExplorerFileBytes> {
  const filePath = await resolveScopedPath({ root, relativePath });
  const handle = await openFileForRead(filePath.resolvedPath);

  try {
    const stats = await handle.stat({ bigint: true });

    if (!stats.isFile()) {
      throw new Error("Requested path is not a file");
    }
    if (stats.size > BigInt(MAX_EXPLORER_INLINE_FILE_BYTES)) {
      throw new Error(FILE_TOO_LARGE_TO_DISPLAY_MESSAGE);
    }

    const ext = path.extname(filePath.resolvedPath).toLowerCase();
    const basePayload = {
      path: normalizeRelativePath({ root, targetPath: filePath.requestedPath }),
      size: Number(stats.size),
      modifiedAt: stats.mtime.toISOString(),
      revision: fileRevision(stats),
    };

    const buffer = await readFileHandleBounded(handle, MAX_EXPLORER_INLINE_FILE_BYTES);
    if (buffer.byteLength > MAX_EXPLORER_INLINE_FILE_BYTES) {
      throw new Error(FILE_TOO_LARGE_TO_DISPLAY_MESSAGE);
    }
    if (ext in IMAGE_MIME_TYPES) {
      return {
        ...basePayload,
        kind: "image",
        encoding: "binary",
        bytes: buffer,
        mimeType: IMAGE_MIME_TYPES[ext],
      };
    }

    if (ext in BINARY_MIME_TYPES || isLikelyBinary(buffer) || !isValidUtf8(buffer)) {
      return {
        ...basePayload,
        kind: "binary",
        encoding: "binary",
        bytes: buffer,
        mimeType: BINARY_MIME_TYPES[ext] ?? "application/octet-stream",
      };
    }

    return {
      ...basePayload,
      kind: "text",
      encoding: "utf-8",
      bytes: buffer,
      mimeType: textMimeTypeForExtension(ext),
    };
  } finally {
    await handle.close();
  }
}

export async function streamExplorerFile(
  { root, relativePath }: ReadFileParams,
  consume: (file: FileExplorerFileStream) => Promise<void>,
): Promise<void> {
  const filePath = await resolveScopedPath({ root, relativePath });
  const handle = await openFileForRead(filePath.resolvedPath);

  try {
    const stats = await handle.stat({ bigint: true });
    if (!stats.isFile()) {
      throw new Error("Requested path is not a file");
    }

    const advertisedSize = Number(stats.size);
    const advertisedRevision = fileRevision(stats);
    const ext = path.extname(filePath.resolvedPath).toLowerCase();
    const isImage = ext in IMAGE_MIME_TYPES;
    const isBinary =
      isImage || ext in BINARY_MIME_TYPES || (await isFileHandleBinary(handle, advertisedSize));
    let kind: ExplorerFileKind = "text";
    let mimeType = textMimeTypeForExtension(ext);
    if (isImage) {
      kind = "image";
      mimeType = IMAGE_MIME_TYPES[ext];
    } else if (isBinary) {
      kind = "binary";
      mimeType = BINARY_MIME_TYPES[ext] ?? "application/octet-stream";
    }

    await consume({
      path: normalizeRelativePath({ root, targetPath: filePath.requestedPath }),
      kind,
      encoding: isBinary ? "binary" : "utf-8",
      mimeType,
      size: advertisedSize,
      modifiedAt: stats.mtime.toISOString(),
      revision: advertisedRevision,
      chunks: readFileHandleChunks(handle, advertisedSize, advertisedRevision),
    });
  } finally {
    await handle.close();
  }
}

async function isFileHandleBinary(handle: FileHandle, advertisedSize: number): Promise<boolean> {
  if (advertisedSize === 0) return false;

  const decoder = new TextDecoder("utf-8", { fatal: true });
  let position = 0;
  let suspiciousBytes = 0;
  while (position < advertisedSize) {
    const block = Buffer.allocUnsafe(
      Math.min(FILE_EXPLORER_STREAM_CHUNK_BYTES, advertisedSize - position),
    );
    const { bytesRead } = await handle.read(block, 0, block.byteLength, position);
    if (bytesRead === 0) {
      throw new Error("File changed during transfer");
    }
    const bytes = block.subarray(0, bytesRead);
    for (const byte of bytes) {
      if (byte === 0) return true;
      const isControl = byte < 32 && byte !== 9 && byte !== 10 && byte !== 13;
      if (isControl || byte === 127) suspiciousBytes += 1;
    }
    try {
      decoder.decode(bytes, { stream: true });
    } catch {
      return true;
    }
    position += bytesRead;
  }

  try {
    decoder.decode();
  } catch {
    return true;
  }
  return suspiciousBytes / advertisedSize > 0.3;
}

/**
 * Reads at most `maxBytes + 1` bytes, so a file that grows past the cap
 * between the stat pre-check and the read is detected (by the caller's
 * length check) without ever buffering the whole grown file.
 */
async function readFileHandleBounded(handle: FileHandle, maxBytes: number): Promise<Buffer> {
  const limit = maxBytes + 1;
  const chunks: Buffer[] = [];
  let total = 0;
  let position = 0;
  while (total < limit) {
    const toRead = Math.min(FILE_EXPLORER_STREAM_CHUNK_BYTES, limit - total);
    const chunk = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await handle.read(chunk, 0, toRead, position);
    if (bytesRead === 0) {
      break;
    }
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
    position += bytesRead;
  }
  return Buffer.concat(chunks, total);
}

async function* readFileHandleChunks(
  handle: FileHandle,
  advertisedSize: number,
  advertisedRevision: string,
): AsyncIterable<Uint8Array> {
  let position = 0;
  while (position < advertisedSize) {
    const chunk = Buffer.allocUnsafe(
      Math.min(FILE_EXPLORER_STREAM_CHUNK_BYTES, advertisedSize - position),
    );
    const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, position);
    if (bytesRead === 0) {
      throw new Error("File changed during transfer");
    }
    position += bytesRead;
    yield chunk.subarray(0, bytesRead);
  }

  const finalStats = await handle.stat({ bigint: true });
  if (fileRevision(finalStats) !== advertisedRevision) {
    throw new Error("File changed during transfer");
  }
}

export async function getExplorerFileVersion({
  root,
  relativePath,
}: ReadFileParams): Promise<ExplorerFileVersion> {
  const cwd = expandUserPath(root);
  try {
    const filePath = await resolveScopedPath({ root, relativePath });
    const handle = await openFileForRead(filePath.resolvedPath);
    try {
      const stats = await handle.stat({ bigint: true });
      if (!stats.isFile()) {
        return { status: "error", cwd, path: relativePath, error: "Requested path is not a file" };
      }
      const type = await sniffFileType(handle, path.extname(filePath.resolvedPath).toLowerCase());
      return {
        status: "ready",
        cwd,
        path: normalizeRelativePath({ root, targetPath: filePath.requestedPath }),
        size: Number(stats.size),
        modifiedAt: stats.mtime.toISOString(),
        revision: fileRevision(stats),
        kind: type.kind,
        mimeType: type.mimeType,
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isMissingEntryError(error)) {
      return { status: "missing", cwd, path: relativePath };
    }
    return {
      status: "error",
      cwd,
      path: relativePath,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function resolveExplorerFilePath({
  root,
  relativePath,
}: ReadFileParams): Promise<string> {
  return (await resolveScopedPath({ root, relativePath })).resolvedPath;
}

export async function writeExplorerFile({
  root,
  relativePath,
  content,
  contentEncoding = "utf-8",
  expectedModifiedAt,
  expectedRevision,
}: WriteFileParams): Promise<ExplorerFileWriteResult> {
  const encoded = Buffer.from(content, contentEncoding === "base64" ? "base64" : "utf8");
  if (encoded.byteLength > MAX_EDITABLE_FILE_BYTES) {
    return { status: "error", error: "File is too large to edit" };
  }

  let filePath: ScopedPath;
  let currentMode = 0o600;
  try {
    filePath = await resolveScopedPath({ root, relativePath });
    const handle = await openFileForRead(filePath.resolvedPath);
    try {
      const stats = await handle.stat({ bigint: true });
      if (!stats.isFile()) {
        return { status: "error", error: "Requested path is not a file" };
      }
      if (stats.size > BigInt(MAX_EDITABLE_FILE_BYTES)) {
        return { status: "error", error: "File is too large to edit" };
      }
      if (contentEncoding === "utf-8") {
        const current = await handle.readFile();
        if (isLikelyBinary(current) || !isValidUtf8(current)) {
          return { status: "error", error: "Binary files cannot be edited" };
        }
      }
      currentMode = Number(stats.mode);
      const modifiedAt = stats.mtime.toISOString();
      if (!matchesExpectedRevision(stats, expectedModifiedAt, expectedRevision)) {
        return {
          status: "conflict",
          version: {
            status: "ready",
            cwd: expandUserPath(root),
            path: normalizeRelativePath({ root, targetPath: filePath.requestedPath }),
            size: Number(stats.size),
            modifiedAt,
            revision: fileRevision(stats),
          },
        };
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isMissingEntryError(error)) {
      return {
        status: "conflict",
        version: { status: "missing", cwd: expandUserPath(root), path: relativePath },
      };
    }
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  }

  const temporaryPath = path.join(
    path.dirname(filePath.resolvedPath),
    `.paseo-${randomUUID()}.tmp`,
  );
  let temporaryHandle: FileHandle | null = null;
  try {
    temporaryHandle = await fs.open(temporaryPath, "wx", currentMode);
    if (process.platform !== "win32") {
      await temporaryHandle.chmod(currentMode & 0o7777);
    }
    await temporaryHandle.writeFile(encoded);
    await temporaryHandle.sync();
    await temporaryHandle.close();
    temporaryHandle = null;
    // The revision re-check and the rename must be atomic against other
    // in-process writes to this path: without the lock, two concurrent
    // writers with the same expected revision could both pass the re-check
    // and the later rename would silently overwrite the earlier write.
    return await withExplorerWriteLock(filePath.resolvedPath, async () => {
      const latestStats = await fs.stat(filePath.resolvedPath, { bigint: true });
      if (!matchesExpectedRevision(latestStats, expectedModifiedAt, expectedRevision)) {
        return {
          status: "conflict",
          version: {
            status: "ready",
            cwd: expandUserPath(root),
            path: normalizeRelativePath({ root, targetPath: filePath.requestedPath }),
            size: Number(latestStats.size),
            modifiedAt: latestStats.mtime.toISOString(),
            revision: fileRevision(latestStats),
          },
        } as ExplorerFileWriteResult;
      }
      await fs.rename(temporaryPath, filePath.resolvedPath);
      const stats = await fs.stat(filePath.resolvedPath, { bigint: true });
      return {
        status: "written",
        modifiedAt: stats.mtime.toISOString(),
        size: Number(stats.size),
        revision: fileRevision(stats),
      } as ExplorerFileWriteResult;
    });
  } catch (error) {
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  } finally {
    await temporaryHandle?.close().catch(() => undefined);
    await fs.unlink(temporaryPath).catch(() => undefined);
  }
}

export async function getDownloadableFileInfo({ root, relativePath }: ReadFileParams): Promise<{
  path: string;
  absolutePath: string;
  fileName: string;
  mimeType: string;
  size: number;
}> {
  const filePath = await resolveScopedPath({ root, relativePath });
  const handle = await openFileForRead(filePath.resolvedPath);

  try {
    const stats = await handle.stat();

    if (!stats.isFile()) {
      throw new Error("Requested path is not a file");
    }

    const { mimeType } = await sniffFileType(
      handle,
      path.extname(filePath.resolvedPath).toLowerCase(),
    );

    return {
      path: normalizeRelativePath({ root, targetPath: filePath.requestedPath }),
      absolutePath: filePath.resolvedPath,
      fileName: path.basename(filePath.requestedPath),
      mimeType,
      size: stats.size,
    };
  } finally {
    await handle.close();
  }
}

export interface ExplorerCreateEntryParams {
  root: string;
  parentPath: string;
  name: string;
  kind: ExplorerEntryKind;
}

export interface ExplorerRenameEntryParams {
  root: string;
  relativePath: string;
  name: string;
}

export type ExplorerEntryMutationResult =
  | { status: "ok"; path: string }
  | { status: "error"; error: string };

export async function createExplorerEntry({
  root,
  parentPath,
  name,
  kind,
}: ExplorerCreateEntryParams): Promise<ExplorerEntryMutationResult> {
  const trimmedName = name.trim();
  if (!trimmedName || trimmedName === "." || trimmedName === "..") {
    return { status: "error", error: "Invalid name" };
  }
  if (trimmedName.includes("/") || trimmedName.includes("\\")) {
    return { status: "error", error: "Name cannot contain path separators" };
  }

  try {
    const parent = await resolveScopedPath({ root, relativePath: parentPath });
    const parentStats = await fs.stat(parent.resolvedPath);
    if (!parentStats.isDirectory()) {
      return { status: "error", error: "Parent path is not a directory" };
    }
    const targetPath = path.join(parent.resolvedPath, trimmedName);
    if (kind === "directory") {
      await fs.mkdir(targetPath);
    } else {
      const handle = await fs.open(targetPath, "wx", 0o644);
      await handle.close();
    }
    return {
      status: "ok",
      path: normalizeRelativePath({
        root,
        targetPath: path.join(parent.requestedPath, trimmedName),
      }),
    };
  } catch (error) {
    if (isEntryExistsError(error)) {
      return { status: "error", error: `"${trimmedName}" already exists` };
    }
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  }
}

export async function duplicateExplorerEntry({
  root,
  relativePath,
}: ReadFileParams): Promise<ExplorerEntryMutationResult> {
  try {
    const source = await resolveScopedPath({ root, relativePath });
    const realRoot = await fs.realpath(expandUserPath(root));
    if (source.resolvedPath === realRoot) {
      return { status: "error", error: "Cannot duplicate the workspace root" };
    }

    const stats = await fs.lstat(source.requestedPath);
    const sourceName = path.basename(source.requestedPath);
    const extension = stats.isDirectory() ? "" : path.extname(sourceName);
    const baseName = extension ? sourceName.slice(0, -extension.length) : sourceName;
    let targetPath = "";
    for (let copyNumber = 1; ; copyNumber += 1) {
      const suffix = copyNumber === 1 ? " copy" : ` copy ${copyNumber}`;
      targetPath = path.join(
        path.dirname(source.requestedPath),
        `${baseName}${suffix}${extension}`,
      );
      try {
        await fs.lstat(targetPath);
      } catch (error) {
        if (isMissingEntryError(error)) {
          break;
        }
        throw error;
      }
    }

    await fs.cp(source.requestedPath, targetPath, {
      recursive: stats.isDirectory(),
      errorOnExist: true,
      force: false,
      preserveTimestamps: true,
      verbatimSymlinks: true,
    });
    return { status: "ok", path: normalizeRelativePath({ root, targetPath }) };
  } catch (error) {
    if (isMissingEntryError(error)) {
      return { status: "error", error: "File or folder no longer exists" };
    }
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  }
}

export async function renameExplorerEntry({
  root,
  relativePath,
  name,
}: ExplorerRenameEntryParams): Promise<ExplorerEntryMutationResult> {
  const trimmedName = name.trim();
  if (!trimmedName || trimmedName === "." || trimmedName === "..") {
    return { status: "error", error: "Invalid name" };
  }
  if (trimmedName.includes("/") || trimmedName.includes("\\")) {
    return { status: "error", error: "Name cannot contain path separators" };
  }

  try {
    const source = await resolveScopedPath({ root, relativePath });
    const realRoot = await fs.realpath(expandUserPath(root));
    if (source.resolvedPath === realRoot) {
      return { status: "error", error: "Cannot rename the workspace root" };
    }

    const targetPath = path.join(path.dirname(source.requestedPath), trimmedName);
    const sourceStats = await fs.lstat(source.requestedPath);
    const targetStats = await fs.lstat(targetPath).catch((error: unknown) => {
      if (isMissingEntryError(error)) {
        return null;
      }
      throw error;
    });
    if (targetStats) {
      if (!(await isCaseOnlyRename(source, targetPath, sourceStats, targetStats))) {
        return { status: "error", error: `"${trimmedName}" already exists` };
      }
    }

    const sourcePath = normalizeRelativePath({ root, targetPath: source.requestedPath });
    const renamedPath = normalizeRelativePath({ root, targetPath });
    if (sourcePath === renamedPath) {
      return { status: "ok", path: renamedPath };
    }
    const repository = await runGitCommand(["rev-parse", "--is-inside-work-tree"], {
      cwd: realRoot,
      acceptExitCodes: [0, 128],
    });
    const tracked =
      repository.exitCode === 0
        ? await runGitCommand(["ls-files", "-z", "--", `:(literal)${sourcePath}`], {
            cwd: realRoot,
            // Inherited literal mode disables the :(literal) pathspec magic.
            envOverlay: { GIT_LITERAL_PATHSPECS: undefined },
          })
        : null;
    if (tracked?.stdout) {
      await runGitCommand(["mv", "--", sourcePath, renamedPath], { cwd: realRoot });
    } else {
      await fs.rename(source.requestedPath, targetPath);
    }
    return { status: "ok", path: renamedPath };
  } catch (error) {
    if (isEntryExistsError(error)) {
      return { status: "error", error: `"${trimmedName}" already exists` };
    }
    if (isMissingEntryError(error)) {
      return { status: "error", error: "File or folder no longer exists" };
    }
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  }
}

export async function deleteExplorerEntry({
  root,
  relativePath,
}: ReadFileParams): Promise<ExplorerEntryMutationResult> {
  try {
    const scoped = await resolveScopedPath({ root, relativePath });
    const realRoot = await fs.realpath(expandUserPath(root));
    if (scoped.resolvedPath === realRoot) {
      return { status: "error", error: "Cannot delete the workspace root" };
    }
    // Remove the requested path, not the realpath: deleting a symlink must
    // remove the link, never its target. lstat keeps the same guarantee.
    const stats = await fs.lstat(scoped.requestedPath);
    await fs.rm(scoped.requestedPath, {
      recursive: stats.isDirectory(),
      force: false,
    });
    return {
      status: "ok",
      path: normalizeRelativePath({ root, targetPath: scoped.requestedPath }),
    };
  } catch (error) {
    if (isMissingEntryError(error)) {
      return { status: "error", error: "File or folder no longer exists" };
    }
    return { status: "error", error: error instanceof Error ? error.message : String(error) };
  }
}

function isEntryExistsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "EEXIST"
  );
}

async function isCaseOnlyRename(
  source: ScopedPath,
  targetPath: string,
  sourceStats: Stats,
  targetStats: Stats,
): Promise<boolean> {
  const hasStableFileIds =
    sourceStats.dev !== 0 ||
    sourceStats.ino !== 0 ||
    targetStats.dev !== 0 ||
    targetStats.ino !== 0;
  const isSameEntry = hasStableFileIds
    ? targetStats.dev === sourceStats.dev && targetStats.ino === sourceStats.ino
    : !sourceStats.isSymbolicLink() &&
      !targetStats.isSymbolicLink() &&
      (await fs.realpath(targetPath)) === source.resolvedPath;
  return isSameEntry && source.requestedPath.toLowerCase() === targetPath.toLowerCase();
}

async function resolveScopedPath({
  root,
  relativePath = ".",
  canonicalRoot: knownRoot,
  fileSystem = fs,
}: ScopedPathParams): Promise<ScopedPath> {
  const workspacePath = expandUserPath(root);
  const requestedPath = resolvePathFromBase(workspacePath, relativePath);
  assertWithinWorkspace(workspacePath, requestedPath);
  const canonicalRoot = knownRoot ?? (await fs.realpath(workspacePath));
  if (requestedPath === workspacePath) {
    return { canonicalRoot, requestedPath, resolvedPath: canonicalRoot };
  }
  try {
    const canonicalPath = await fileSystem.realpath(requestedPath);
    assertWithinWorkspace(canonicalRoot, canonicalPath);
    return { canonicalRoot, requestedPath, resolvedPath: canonicalPath };
  } catch (error) {
    if (isMissingEntryError(error)) {
      return { canonicalRoot, requestedPath, resolvedPath: requestedPath };
    }
    throw error;
  }
}

function assertWithinWorkspace(root: string, candidate: string): void {
  const relative = path.relative(root, candidate);
  const isOutsideWorkspace =
    relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  if (isOutsideWorkspace) throw new Error(ACCESS_OUTSIDE_WORKSPACE_MESSAGE);
}

async function openFileForRead(filePath: string): Promise<FileHandle> {
  return fs.open(filePath, READ_FILE_OPEN_FLAGS);
}

async function buildEntryPayload({
  root,
  canonicalRoot,
  relativeDirectory,
  name,
  fileSystem,
}: EntryPayloadParams): Promise<FileExplorerEntry> {
  const listedPath = path.posix.join(relativeDirectory, name);
  // Resolve the listed path the way a later request for it will.
  const entry = await resolveScopedPath({
    root,
    canonicalRoot,
    relativePath: listedPath,
    fileSystem,
  });
  // Follow symlinks for metadata, but keep the requested path in the listing.
  const stats = await fileSystem.stat(entry.resolvedPath);
  const kind: ExplorerEntryKind = stats.isDirectory() ? "directory" : "file";
  return {
    name,
    path: listedPath,
    kind,
    size: stats.size,
    modifiedAt: stats.mtime.toISOString(),
  };
}

function isMissingEntryError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

function isEntryPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "EACCES" || code === "EPERM";
}

function isOutsideWorkspaceError(error: unknown): boolean {
  return error instanceof Error && error.message === ACCESS_OUTSIDE_WORKSPACE_MESSAGE;
}

function normalizeRelativePath({ root, targetPath }: { root: string; targetPath: string }): string {
  const normalizedRoot = expandUserPath(root);
  const relative = path.relative(normalizedRoot, targetPath);
  return relative === "" ? "." : relative.split(path.sep).join("/");
}

function textMimeTypeForExtension(ext: string): string {
  return TEXT_MIME_TYPES[ext] ?? DEFAULT_TEXT_MIME_TYPE;
}

function isLikelyBinary(buffer: Buffer): boolean {
  if (buffer.length === 0) {
    return false;
  }

  let suspicious = 0;
  for (let idx = 0; idx < buffer.length; idx += 1) {
    const byte = buffer[idx];
    if (byte === 0) {
      return true;
    }

    const isControl =
      byte < 32 &&
      byte !== 9 && // tab
      byte !== 10 && // newline
      byte !== 13; // carriage return

    if (isControl || byte === 127) {
      suspicious += 1;
    }
  }

  return suspicious / buffer.length > 0.3;
}

/** Classifies a file from its extension and first bytes, without reading the rest of it. */
async function sniffFileType(
  handle: FileHandle,
  ext: string,
): Promise<{ kind: ExplorerFileKind; mimeType: string }> {
  if (ext in IMAGE_MIME_TYPES) return { kind: "image", mimeType: IMAGE_MIME_TYPES[ext] };
  const binary = {
    kind: "binary" as const,
    mimeType: BINARY_MIME_TYPES[ext] ?? "application/octet-stream",
  };
  if (ext in BINARY_MIME_TYPES) return binary;
  const sample = Buffer.alloc(FILE_TYPE_SAMPLE_BYTES);
  const { bytesRead } = await handle.read(sample, 0, sample.length, 0);
  const chunk = sample.subarray(0, bytesRead);
  if (isLikelyBinary(chunk) || !isValidUtf8Prefix(chunk)) return binary;
  return { kind: "text", mimeType: textMimeTypeForExtension(ext) };
}

/** A sample can end inside a multi-byte character, so only a complete invalid sequence fails. */
function isValidUtf8Prefix(buffer: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buffer, { stream: true });
    return true;
  } catch {
    return false;
  }
}

function isValidUtf8(buffer: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}
