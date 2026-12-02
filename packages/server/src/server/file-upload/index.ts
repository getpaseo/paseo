import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { appendFile, mkdir, open, realpath, rm, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";

import { FileTransferOpcode, type FileTransferFrame } from "@getpaseo/protocol/binary-frames/index";
import { getErrorMessage } from "@getpaseo/protocol/error-utils";
import type { UploadedFileAttachment, UploadedImage } from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import type { FileUploadRequest, FileUploadResponse } from "../messages.js";
import { DEFAULT_SESSION_UPLOAD_LIMITS, UploadBudget, type UploadLimits } from "./upload-budget.js";

export const MAX_UPLOADED_IMAGE_BYTES = 50 * 1024 * 1024;
const UPLOAD_FRAME_OVERHEAD_BYTES = 64;
const DROPPED_FRAME_QUIET_INTERVAL_MS = 5000;
const READ_UPLOAD_OPEN_FLAGS =
  process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;

export interface ResolvedUploadedImageFile {
  bytes: Buffer;
  resolvedPath: string;
  size: number;
}

/**
 * Reads an uploaded image from disk after proving its canonical realpath is strictly
 * inside `join(paseoHome, "uploads")` and that the opened target is a bounded regular file.
 */
export async function readUploadedImageFile(input: {
  paseoHome: string;
  uploadedImage: UploadedImage;
}): Promise<ResolvedUploadedImageFile> {
  const uploadsRootPath = join(input.paseoHome, "uploads");
  let uploadsRoot: string;
  try {
    uploadsRoot = await realpath(uploadsRootPath);
  } catch {
    throw new Error("Uploaded image path is outside the uploads directory.");
  }

  const candidatePath = input.uploadedImage.path.trim();
  if (!candidatePath) {
    throw new Error("Uploaded image path is outside the uploads directory.");
  }

  let resolvedPath: string;
  try {
    resolvedPath = await realpath(candidatePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new Error(`Uploaded image not found: ${input.uploadedImage.fileName}`, {
        cause: error,
      });
    }
    throw error;
  }

  const rel = relative(uploadsRoot, resolvedPath);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("Uploaded image path is outside the uploads directory.");
  }

  const handle = await open(resolvedPath, READ_UPLOAD_OPEN_FLAGS);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new Error("Uploaded image path is not a regular file.");
    }
    if (stats.size > MAX_UPLOADED_IMAGE_BYTES) {
      throw new Error(
        `Uploaded image exceeds the ${MAX_UPLOADED_IMAGE_BYTES} byte limit (${stats.size} bytes).`,
      );
    }
    const bytes = await handle.readFile();
    return { bytes, resolvedPath, size: bytes.byteLength };
  } finally {
    await handle.close();
  }
}

/** Saves an image a client sent inline, so records can name the file instead of its bytes. */
export async function writeUploadedImage(input: {
  paseoHome: string;
  data: string;
  mimeType: string;
}): Promise<UploadedFileAttachment & { role: "image" }> {
  const bytes = Buffer.from(input.data, "base64");
  const id = `upload_${randomUUID()}`;
  const subtype = input.mimeType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "bin";
  const fileName = `image.${subtype}`;
  const directory = join(input.paseoHome, "uploads", id);
  const path = join(directory, fileName);
  await mkdir(directory, { recursive: true });
  await writeFile(path, bytes);
  return {
    type: "uploaded_file",
    role: "image",
    id,
    fileName,
    mimeType: input.mimeType,
    size: bytes.byteLength,
    path,
  };
}

export interface FileUploadStoreOptions {
  paseoHome: string;
  staleUploadTimeoutMs?: number;
  limits?: UploadLimits;
  principalBudget?: UploadBudget;
  hostLinkBudget?: (source: object) => UploadBudget | undefined;
  logger?: Pick<Logger, "warn" | "info">;
}

interface PendingUpload {
  requestId: string;
  id: string;
  source: object;
  budgets: readonly UploadBudget[];
  slotReleased: boolean;
  finished(response: FileUploadResponse | null): void;
  fileName: string;
  mimeType: string;
  size: number;
  path: string;
  receivedBytes: number;
  started: boolean;
  staleTimeout: ReturnType<typeof setTimeout>;
  queue: Promise<void>;
  cleanup?: Promise<void>;
}

export class FileUploadStore {
  private static readonly defaultStaleUploadTimeoutMs = 10 * 60 * 1000;

  private readonly paseoHome: string;
  private readonly staleUploadTimeoutMs: number;
  private readonly budget: UploadBudget;
  private readonly principalBudget?: UploadBudget;
  private readonly hostLinkBudget?: (source: object) => UploadBudget | undefined;
  private readonly logger?: Pick<Logger, "warn" | "info">;
  private droppedFramesInBurst = 0;
  private lastDroppedFrameAt?: number;
  private readonly defaultSource = {};
  private readonly pending = new Map<object, Map<string, PendingUpload>>();

  constructor(options: FileUploadStoreOptions) {
    this.paseoHome = options.paseoHome;
    this.budget = new UploadBudget({
      maxUploads: options.limits?.maxUploads ?? DEFAULT_SESSION_UPLOAD_LIMITS.maxUploads,
      maxBufferBytes:
        options.limits?.maxBufferBytes ?? DEFAULT_SESSION_UPLOAD_LIMITS.maxBufferBytes,
    });
    this.principalBudget = options.principalBudget;
    this.hostLinkBudget = options.hostLinkBudget;
    this.logger = options.logger;
    this.staleUploadTimeoutMs =
      options.staleUploadTimeoutMs ?? FileUploadStore.defaultStaleUploadTimeoutMs;
  }

  get usage(): { openUploads: number; bufferedBytes: number } {
    let openUploads = 0;
    for (const uploads of this.pending.values()) openUploads += uploads.size;
    return { openUploads, bufferedBytes: this.budget.buffer.bufferedBytes };
  }

  beginUpload(
    request: FileUploadRequest,
    source: object = this.defaultSource,
    finished: (response: FileUploadResponse | null) => void = () => {},
  ): () => Promise<void> {
    const existingUpload = this.pending.get(source)?.get(request.requestId);
    if (existingUpload) void this.cancel(existingUpload).catch(() => {});
    const budgets = [this.budget];
    if (this.principalBudget) budgets.push(this.principalBudget);
    const hostLinkBudget = this.hostLinkBudget?.(source);
    if (hostLinkBudget) budgets.push(hostLinkBudget);
    if (budgets.some((budget) => budget.open.atCapacity)) {
      finished(buildResourceLimitResponse(request.requestId, "Too many concurrent uploads"));
      return async () => {};
    }
    const fileName = sanitizeFileName(request.fileName);
    for (const budget of budgets) budget.open.tryAcquire();
    const id = `upload_${randomUUID()}`;
    const uploadDir = join(this.paseoHome, "uploads", id);
    const upload: PendingUpload = {
      requestId: request.requestId,
      id,
      source,
      budgets,
      slotReleased: false,
      finished,
      fileName,
      mimeType: request.mimeType,
      size: request.size,
      path: join(uploadDir, fileName),
      receivedBytes: 0,
      started: false,
      staleTimeout: this.createStaleUploadTimeout(source, request.requestId),
      queue: Promise.resolve(),
    };
    const uploads = this.pending.get(source) ?? new Map<string, PendingUpload>();
    uploads.set(request.requestId, upload);
    this.pending.set(source, uploads);
    return () => this.cancel(upload);
  }

  async receiveFrame(
    frame: FileTransferFrame,
    source: object = this.defaultSource,
  ): Promise<FileUploadResponse | null> {
    const upload = this.pending.get(source)?.get(frame.requestId);
    if (!upload) {
      this.recordDroppedFrame(frame.requestId);
      return null;
    }
    const bytes =
      frame.payload.byteLength + Buffer.byteLength(frame.requestId) + UPLOAD_FRAME_OVERHEAD_BYTES;
    if (!this.acquireBufferedBytes(upload.budgets, bytes)) {
      const response = buildResourceLimitResponse(frame.requestId, "Upload queue limit exceeded");
      void this.cancel(upload, response).catch(() => {});
      return response;
    }
    this.refreshStaleUploadTimeout(upload);
    const { opcode, payload } = frame;
    const operation = upload.queue
      .then(() => this.applyFrame(upload, opcode, payload))
      .finally(() => {
        for (const budget of upload.budgets) budget.buffer.release(bytes);
      });
    void operation.then(
      (response) => {
        if (response) upload.finished(response);
        return undefined;
      },
      () => upload.finished(null),
    );
    upload.queue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private recordDroppedFrame(requestId: string): void {
    const now = Date.now();
    if (
      this.lastDroppedFrameAt === undefined ||
      now - this.lastDroppedFrameAt > DROPPED_FRAME_QUIET_INTERVAL_MS
    ) {
      this.logger?.warn(
        { requestId, previousBurstDroppedFrames: this.droppedFramesInBurst },
        "Dropping frames for unknown uploads",
      );
      this.droppedFramesInBurst = 0;
    }
    this.lastDroppedFrameAt = now;
    this.droppedFramesInBurst++;
  }

  private acquireBufferedBytes(budgets: readonly UploadBudget[], bytes: number): boolean {
    const rejectedIndex = budgets.findIndex((budget) => !budget.buffer.tryAcquire(bytes));
    if (rejectedIndex === -1) return true;
    for (const budget of budgets.slice(0, rejectedIndex)) budget.buffer.release(bytes);
    return false;
  }

  private async applyFrame(
    upload: PendingUpload,
    opcode: FileTransferOpcode,
    payload: Uint8Array,
  ): Promise<FileUploadResponse | null> {
    if (this.pending.get(upload.source)?.get(upload.requestId) !== upload) {
      return null;
    }

    try {
      if (opcode === FileTransferOpcode.FileBegin) {
        await this.startWriting(upload);
        return null;
      }
      if (opcode === FileTransferOpcode.FileChunk) {
        await this.writeChunk(upload, payload);
        return null;
      }
      return await this.completeUpload(upload);
    } catch (error) {
      await this.removeFailedUpload(upload);
      return buildUploadResponse(upload, getErrorMessage(error));
    }
  }

  private async startWriting(upload: PendingUpload): Promise<void> {
    await mkdir(join(this.paseoHome, "uploads", upload.id), { recursive: true });
    upload.started = true;
    await writeFile(upload.path, new Uint8Array());
  }

  private async writeChunk(upload: PendingUpload, bytes: Uint8Array): Promise<void> {
    if (!upload.started) {
      throw new Error("Upload chunks arrived before file begin.");
    }
    const nextReceivedBytes = upload.receivedBytes + bytes.byteLength;
    if (nextReceivedBytes > upload.size) {
      throw new Error(
        `Upload exceeded declared size: expected ${upload.size}, received ${nextReceivedBytes}.`,
      );
    }
    await appendFile(upload.path, bytes);
    upload.receivedBytes += bytes.byteLength;
  }

  private async completeUpload(upload: PendingUpload): Promise<FileUploadResponse> {
    this.clearPendingUpload(upload);
    if (upload.receivedBytes !== upload.size) {
      await this.removeUploadDirectory(upload);
      this.releaseOpenSlot(upload);
      return buildUploadResponse(
        upload,
        `Upload size mismatch: expected ${upload.size}, received ${upload.receivedBytes}.`,
      );
    }
    this.releaseOpenSlot(upload);
    return buildUploadResponse(upload, null);
  }

  private createStaleUploadTimeout(
    source: object,
    requestId: string,
  ): ReturnType<typeof setTimeout> {
    const timeout = setTimeout(() => {
      const upload = this.pending.get(source)?.get(requestId);
      if (upload) void this.cancel(upload).catch(() => {});
    }, this.staleUploadTimeoutMs);
    timeout.unref?.();
    return timeout;
  }

  private refreshStaleUploadTimeout(upload: PendingUpload): void {
    clearTimeout(upload.staleTimeout);
    upload.staleTimeout = this.createStaleUploadTimeout(upload.source, upload.requestId);
  }

  private cancel(upload: PendingUpload, response: FileUploadResponse | null = null): Promise<void> {
    if (upload.cleanup) return upload.cleanup;
    if (!this.clearPendingUpload(upload)) return upload.queue;
    upload.cleanup = upload.queue
      .then(() => this.removeUploadDirectory(upload))
      .finally(() => this.releaseOpenSlot(upload));
    upload.finished(response);
    return upload.cleanup;
  }

  private clearPendingUpload(upload: PendingUpload): boolean {
    clearTimeout(upload.staleTimeout);
    const uploads = this.pending.get(upload.source);
    if (uploads?.get(upload.requestId) !== upload) return false;
    uploads.delete(upload.requestId);
    if (uploads.size === 0) this.pending.delete(upload.source);
    return true;
  }

  private releaseOpenSlot(upload: PendingUpload): void {
    if (upload.slotReleased) return;
    upload.slotReleased = true;
    for (const budget of upload.budgets) budget.open.release();
  }

  private async removeFailedUpload(upload: PendingUpload): Promise<void> {
    if (upload.cleanup) return;
    this.clearPendingUpload(upload);
    try {
      await this.removeUploadDirectory(upload);
    } finally {
      this.releaseOpenSlot(upload);
    }
  }

  private async removeUploadDirectory(upload: PendingUpload): Promise<void> {
    if (!upload.started) return;
    await rm(join(this.paseoHome, "uploads", upload.id), { recursive: true, force: true });
  }
}

function buildResourceLimitResponse(requestId: string, error: string): FileUploadResponse {
  return {
    type: "file.upload.response",
    payload: { requestId, file: null, error, code: "resource_limit" },
  };
}

function buildUploadResponse(upload: PendingUpload, error: string | null): FileUploadResponse {
  return {
    type: "file.upload.response",
    payload: {
      requestId: upload.requestId,
      file: error
        ? null
        : {
            type: "uploaded_file",
            id: upload.id,
            fileName: upload.fileName,
            mimeType: upload.mimeType,
            size: upload.size,
            path: upload.path,
          },
      error,
    },
  };
}

// Most file systems cap a single file name at 255 bytes.
const MAX_FILE_NAME_BYTES = 255;

// Keeps the client's file name, replacing only what cannot appear in a single
// file name on Linux, macOS, or Windows.
function sanitizeFileName(value: string): string {
  const name = basename(value)
    .replace(/[\p{Cc}\\/:*?"<>|]/gu, "_")
    .trim();
  return fitFileNameLength(name.length > 0 && name !== "." && name !== ".." ? name : "upload");
}

function fitFileNameLength(name: string): string {
  if (Buffer.byteLength(name) <= MAX_FILE_NAME_BYTES) return name;
  const extension = extname(name);
  const keptExtension = Buffer.byteLength(extension) < MAX_FILE_NAME_BYTES ? extension : "";
  let stem = "";
  for (const char of name.slice(0, name.length - keptExtension.length)) {
    if (Buffer.byteLength(stem + char + keptExtension) > MAX_FILE_NAME_BYTES) break;
    stem += char;
  }
  return stem + keptExtension;
}
