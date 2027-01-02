import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { getPaseoHome } from "../paseo-home.js";

const ATTACHMENTS_DIRNAME = "desktop-attachments";
const ATTACHMENT_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const EXTENSION_PATTERN = /^\.[A-Za-z0-9]{1,16}$/;
const DEFAULT_WINDOW_ID = 0;

export interface AttachmentFileResult {
  path: string;
  byteSize: number;
}

interface WindowAttachmentState {
  /**
   * Last complete set of referenced attachment IDs reported by this window.
   * `null` means the window is open or reloading and has not reported yet, so
   * pruning must wait rather than deleting attachments that window still needs.
   */
  reportedIds: Set<string> | null;
  /**
   * Monotonic sequence incremented on every read/write touch by this window.
   * A queued GC report captures the sequence when it arrives so later reads or
   * writes that occur while it waits behind another sweep are never cleared.
   */
  touchSeq: number;
  /**
   * Attachment IDs written or read by this window since its last report, mapped
   * to the `touchSeq` of the most recent touch.
   */
  touchedAt: Map<string, number>;
}

export interface DesktopAttachmentManager {
  registerWindow(windowId: number): void;
  windowLoading(windowId: number): void;
  unregisterWindow(windowId: number): void;
  writeAttachmentBase64(
    input: { attachmentId?: unknown; base64?: unknown; extension?: unknown },
    windowId?: number,
  ): Promise<AttachmentFileResult>;
  writeAttachmentBytes(
    input: { attachmentId?: unknown; bytes?: unknown; extension?: unknown },
    windowId?: number,
  ): Promise<AttachmentFileResult>;
  copyAttachmentFileToManagedStorage(
    input: { attachmentId?: unknown; sourcePath?: unknown; extension?: unknown },
    windowId?: number,
  ): Promise<AttachmentFileResult>;
  findManagedAttachmentFile(
    input: { attachmentId?: unknown; extension?: unknown; path?: unknown },
    windowId?: number,
  ): Promise<AttachmentFileResult | null>;
  readManagedFileBase64(input: { path?: unknown }, windowId?: number): Promise<string>;
  deleteManagedAttachmentFile(input: { path?: unknown }, windowId?: number): Promise<boolean>;
  garbageCollectManagedAttachmentFiles(
    input: { referencedIds?: unknown },
    windowId?: number,
  ): Promise<number>;
}

async function attachmentsDirPath(): Promise<string> {
  return path.join(await getPaseoHome(), ATTACHMENTS_DIRNAME);
}

async function ensureAttachmentsDir(): Promise<string> {
  const dirPath = await attachmentsDirPath();
  await mkdir(dirPath, { recursive: true });
  return dirPath;
}

function normalizeAttachmentId(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Attachment id is required.");
  }
  const normalized = value.trim();
  if (!ATTACHMENT_ID_PATTERN.test(normalized)) {
    throw new Error(`Invalid attachment id: ${value}`);
  }
  return normalized;
}

function normalizeExtension(value: unknown): string {
  if (value == null || value === "") {
    return ".bin";
  }
  if (typeof value !== "string") {
    throw new Error("Attachment extension must be a string.");
  }
  const normalized = value.trim().toLowerCase();
  const extension = normalized.startsWith(".") ? normalized : `.${normalized}`;
  if (!EXTENSION_PATTERN.test(extension)) {
    throw new Error(`Invalid attachment extension: ${value}`);
  }
  return extension;
}

function parseAttachmentPath(inputPath: unknown): string {
  if (typeof inputPath !== "string" || inputPath.trim().length === 0) {
    throw new Error("Attachment path is required.");
  }
  return path.resolve(inputPath.trim());
}

async function assertManagedAttachmentPath(filePath: string): Promise<void> {
  const resolvedDir = `${path.resolve(await attachmentsDirPath())}${path.sep}`;
  if (!filePath.startsWith(resolvedDir)) {
    throw new Error("Attachment path must stay within desktop-managed storage.");
  }
}

function parseAttachmentIdFromPath(filePath: string): string | null {
  const stem = path.parse(filePath).name;
  return ATTACHMENT_ID_PATTERN.test(stem) ? stem : null;
}

function normalizeBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (Array.isArray(value)) {
    return Uint8Array.from(value);
  }
  throw new Error("Attachment byte payload is required.");
}

function parseReferencedIds(value: unknown): Set<string> {
  if (!Array.isArray(value)) {
    return new Set();
  }
  return new Set(
    value
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter((entry) => ATTACHMENT_ID_PATTERN.test(entry)),
  );
}

/**
 * Owns `~/.paseo/desktop-attachments/` across all Electron renderer windows.
 * Each window reports only what lives in its own renderer memory; pruning deletes
 * a file only when every live window has reported and none reference or touched it.
 */
export function createDesktopAttachmentManager(): DesktopAttachmentManager {
  const windows = new Map<number, WindowAttachmentState>();
  const inFlightWriteCounts = new Map<string, number>();
  // Per-attachment lock tails: writes and deletes for the same ID run serially,
  // so a delete can never land on a file a concurrent write just produced.
  const attachmentLockTails = new Map<string, Promise<void>>();
  let gcTail: Promise<void> = Promise.resolve();

  function withAttachmentLock<T>(attachmentId: string, operation: () => Promise<T>): Promise<T> {
    const previous = attachmentLockTails.get(attachmentId) ?? Promise.resolve();
    const result = previous.then(operation, operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    attachmentLockTails.set(attachmentId, tail);
    void tail.finally(() => {
      if (attachmentLockTails.get(attachmentId) === tail) {
        attachmentLockTails.delete(attachmentId);
      }
    });
    return result;
  }

  function getOrCreateWindow(windowId: number): WindowAttachmentState {
    let state = windows.get(windowId);
    if (!state) {
      state = { reportedIds: null, touchSeq: 0, touchedAt: new Map() };
      windows.set(windowId, state);
    }
    return state;
  }

  function touchWindowAttachment(windowId: number, attachmentId: string): void {
    const state = getOrCreateWindow(windowId);
    state.touchSeq += 1;
    state.touchedAt.set(attachmentId, state.touchSeq);
  }

  async function withInFlightWrite<T>(
    windowId: number,
    attachmentId: string,
    write: () => Promise<T>,
  ): Promise<T> {
    touchWindowAttachment(windowId, attachmentId);
    inFlightWriteCounts.set(attachmentId, (inFlightWriteCounts.get(attachmentId) ?? 0) + 1);
    try {
      return await withAttachmentLock(attachmentId, async () => {
        // Re-touch once the lock is held so an earlier queued delete on this
        // window cannot leave the freshly written file unprotected from GC.
        touchWindowAttachment(windowId, attachmentId);
        return await write();
      });
    } finally {
      const nextCount = (inFlightWriteCounts.get(attachmentId) ?? 1) - 1;
      if (nextCount <= 0) {
        inFlightWriteCounts.delete(attachmentId);
      } else {
        inFlightWriteCounts.set(attachmentId, nextCount);
      }
    }
  }

  function collectProtectedIds(): Set<string> {
    const protectedIds = new Set<string>();
    for (const state of windows.values()) {
      if (state.reportedIds) {
        for (const id of state.reportedIds) {
          protectedIds.add(id);
        }
      }
      for (const id of state.touchedAt.keys()) {
        protectedIds.add(id);
      }
    }
    for (const id of inFlightWriteCounts.keys()) {
      protectedIds.add(id);
    }
    return protectedIds;
  }

  function hasUnreportedWindow(): boolean {
    for (const state of windows.values()) {
      if (state.reportedIds === null) {
        return true;
      }
    }
    return false;
  }

  return {
    registerWindow(windowId) {
      getOrCreateWindow(windowId);
    },

    windowLoading(windowId) {
      const state = getOrCreateWindow(windowId);
      state.reportedIds = null;
    },

    unregisterWindow(windowId) {
      windows.delete(windowId);
    },

    async writeAttachmentBase64(input, windowId = DEFAULT_WINDOW_ID) {
      const base64 = typeof input.base64 === "string" ? input.base64.trim() : "";
      if (base64.length === 0) {
        throw new Error("Attachment base64 payload is required.");
      }
      const attachmentId = normalizeAttachmentId(input.attachmentId);
      const extension = normalizeExtension(input.extension);

      return await withInFlightWrite(windowId, attachmentId, async () => {
        const dirPath = await ensureAttachmentsDir();
        const targetPath = path.join(dirPath, `${attachmentId}${extension}`);
        await writeFile(targetPath, Buffer.from(base64, "base64"));
        const fileInfo = await stat(targetPath);
        return {
          path: targetPath,
          byteSize: fileInfo.size,
        };
      });
    },

    async writeAttachmentBytes(input, windowId = DEFAULT_WINDOW_ID) {
      const bytes = normalizeBytes(input.bytes);
      const attachmentId = normalizeAttachmentId(input.attachmentId);
      const extension = normalizeExtension(input.extension);

      return await withInFlightWrite(windowId, attachmentId, async () => {
        const dirPath = await ensureAttachmentsDir();
        const targetPath = path.join(dirPath, `${attachmentId}${extension}`);
        await writeFile(targetPath, bytes);
        const fileInfo = await stat(targetPath);
        return {
          path: targetPath,
          byteSize: fileInfo.size,
        };
      });
    },

    async copyAttachmentFileToManagedStorage(input, windowId = DEFAULT_WINDOW_ID) {
      if (typeof input.sourcePath !== "string" || input.sourcePath.trim().length === 0) {
        throw new Error("Attachment source path is required.");
      }
      const sourcePath = path.resolve(input.sourcePath.trim());
      const attachmentId = normalizeAttachmentId(input.attachmentId);
      const extension = normalizeExtension(input.extension);

      return await withInFlightWrite(windowId, attachmentId, async () => {
        const dirPath = await ensureAttachmentsDir();
        const targetPath = path.join(dirPath, `${attachmentId}${extension}`);
        if (sourcePath !== targetPath) {
          await copyFile(sourcePath, targetPath);
        }
        const fileInfo = await stat(targetPath);
        return {
          path: targetPath,
          byteSize: fileInfo.size,
        };
      });
    },

    async readManagedFileBase64(input, windowId = DEFAULT_WINDOW_ID) {
      const filePath = parseAttachmentPath(input.path);
      const attachmentId = parseAttachmentIdFromPath(filePath);
      // Touch before waiting for the home, so a report already queued cannot prune this file.
      if (attachmentId) {
        touchWindowAttachment(windowId, attachmentId);
      }
      await assertManagedAttachmentPath(filePath);
      const bytes = await readFile(filePath);
      return bytes.toString("base64");
    },

    async findManagedAttachmentFile(input, windowId = DEFAULT_WINDOW_ID) {
      let targetPath: string;
      let attachmentId: string | null;
      if (typeof input.path === "string" && input.path.trim().length > 0) {
        targetPath = parseAttachmentPath(input.path);
        await assertManagedAttachmentPath(targetPath);
        attachmentId = parseAttachmentIdFromPath(targetPath);
      } else {
        const normalizedId = normalizeAttachmentId(input.attachmentId);
        const extension = normalizeExtension(input.extension);
        targetPath = path.join(await attachmentsDirPath(), `${normalizedId}${extension}`);
        attachmentId = normalizedId;
      }
      try {
        const fileInfo = await stat(targetPath);
        if (!fileInfo.isFile()) {
          return null;
        }
        if (attachmentId) {
          touchWindowAttachment(windowId, attachmentId);
        }
        return {
          path: targetPath,
          byteSize: fileInfo.size,
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
          return null;
        }
        throw error;
      }
    },

    async deleteManagedAttachmentFile(input, windowId = DEFAULT_WINDOW_ID) {
      const filePath = parseAttachmentPath(input.path);
      const attachmentId = parseAttachmentIdFromPath(filePath);
      const remove = async () => {
        await assertManagedAttachmentPath(filePath);
        const windowState = windows.get(windowId);
        if (attachmentId && windowState) {
          windowState.touchedAt.delete(attachmentId);
          windowState.reportedIds?.delete(attachmentId);
        }
        await rm(filePath, { force: true });
      };
      if (attachmentId) {
        await withAttachmentLock(attachmentId, remove);
      } else {
        await remove();
      }
      return true;
    },

    async garbageCollectManagedAttachmentFiles(input, windowId = DEFAULT_WINDOW_ID) {
      const referencedIds = parseReferencedIds(input.referencedIds);
      const windowState = getOrCreateWindow(windowId);
      const snapshotTouchSeq = windowState.touchSeq;
      const previous = gcTail;
      let deletedCount = 0;

      const current = (async () => {
        await previous;
        // Wait for the home first: windows can close meanwhile, and the checks below must see that.
        const dirPath = await attachmentsDirPath();
        if (windows.get(windowId) !== windowState) {
          return;
        }
        windowState.reportedIds = referencedIds;
        for (const [id, touchedSeq] of windowState.touchedAt) {
          if (touchedSeq <= snapshotTouchSeq && !inFlightWriteCounts.has(id)) {
            windowState.touchedAt.delete(id);
          }
        }

        if (hasUnreportedWindow()) {
          return;
        }

        await mkdir(dirPath, { recursive: true });
        const entries = await readdir(dirPath, { withFileTypes: true });
        // Re-check after async readdir in case another window opened, reloaded, or wrote.
        if (hasUnreportedWindow()) {
          return;
        }
        const protectedIds = collectProtectedIds();
        const toDelete = entries.filter(
          (entry) => entry.isFile() && !protectedIds.has(path.parse(entry.name).name),
        );

        const results = await Promise.all(
          toDelete.map((entry) => {
            const id = path.parse(entry.name).name;
            return withAttachmentLock(id, async () => {
              // Re-check window readiness and protection inside the per-ID lock:
              // a write or window reload that started after the snapshot (or while
              // this delete waited on the lock) must not lose its file.
              if (hasUnreportedWindow() || collectProtectedIds().has(id)) {
                return false;
              }
              await rm(path.join(dirPath, entry.name), { force: true });
              return true;
            });
          }),
        );
        deletedCount = results.filter(Boolean).length;
      })();

      gcTail = current.catch(() => undefined);
      await current;
      return deletedCount;
    },
  };
}

const defaultDesktopAttachmentManager = createDesktopAttachmentManager();

export function writeAttachmentBase64(
  input: { attachmentId?: unknown; base64?: unknown; extension?: unknown },
  windowId?: number,
): Promise<AttachmentFileResult> {
  return defaultDesktopAttachmentManager.writeAttachmentBase64(input, windowId);
}

export function writeAttachmentBytes(
  input: { attachmentId?: unknown; bytes?: unknown; extension?: unknown },
  windowId?: number,
): Promise<AttachmentFileResult> {
  return defaultDesktopAttachmentManager.writeAttachmentBytes(input, windowId);
}

export function copyAttachmentFileToManagedStorage(
  input: { attachmentId?: unknown; sourcePath?: unknown; extension?: unknown },
  windowId?: number,
): Promise<AttachmentFileResult> {
  return defaultDesktopAttachmentManager.copyAttachmentFileToManagedStorage(input, windowId);
}

export function readManagedFileBase64(
  input: { path?: unknown },
  windowId?: number,
): Promise<string> {
  return defaultDesktopAttachmentManager.readManagedFileBase64(input, windowId);
}

export function findManagedAttachmentFile(
  input: { attachmentId?: unknown; extension?: unknown; path?: unknown },
  windowId?: number,
): Promise<AttachmentFileResult | null> {
  return defaultDesktopAttachmentManager.findManagedAttachmentFile(input, windowId);
}

export function deleteManagedAttachmentFile(
  input: { path?: unknown },
  windowId?: number,
): Promise<boolean> {
  return defaultDesktopAttachmentManager.deleteManagedAttachmentFile(input, windowId);
}

export function garbageCollectManagedAttachmentFiles(
  input: { referencedIds?: unknown },
  windowId?: number,
): Promise<number> {
  return defaultDesktopAttachmentManager.garbageCollectManagedAttachmentFiles(input, windowId);
}
