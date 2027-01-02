import type {
  ConditionalFileReadResult,
  FileReadResult,
} from "@getpaseo/client/internal/daemon-client";
import { normalizeRasterImageMimeType } from "@getpaseo/protocol/raster-image";
import { retainAttachmentForGarbageCollection } from "@/attachments/gc-retention";
import { findExistingAttachment } from "@/attachments/service";
import type { AttachmentMetadata, FindAttachmentInput } from "@/attachments/types";
import { getFileNameFromPath } from "@/attachments/utils";
import {
  defaultWorkspaceFileCache,
  type WorkspaceFileCache,
} from "@/attachments/workspace-file-cache";
import type { AssistantImageSourceResolution } from "@/utils/assistant-image-source";
import {
  createAssistantImageFileAcquisitionKey,
  createAssistantImageFilePreviewAttachmentId,
  createAssistantImageFileReadKey,
} from "./acquisition-cache";
import {
  computeSampledByteFingerprint,
  parseRasterImageDimensions,
  type RasterImageDimensions,
} from "./raster-dimensions";

export interface AssistantImageFileAcquisitionPort {
  readFileConditional(
    cwd: string,
    path: string,
    options?: { ifRevision?: string },
  ): Promise<ConditionalFileReadResult>;
  findAttachment?(input: FindAttachmentInput): Promise<AttachmentMetadata | null>;
  persist(input: {
    id: string;
    bytes: Uint8Array;
    mimeType: string;
    fileName: string | null;
  }): Promise<AttachmentMetadata>;
}

export interface LocatedAssistantImage {
  attachment: AttachmentMetadata;
  /** True when raster header dimensions were validated directly from the acquired bytes. */
  preDecoded: boolean;
  /** Natural pixel dimensions from raster headers or the workspace file cache, when known. */
  dimensions?: RasterImageDimensions;
}

export interface AssistantImageAcquisition {
  key: string;
  locate: () => Promise<LocatedAssistantImage>;
  seedSnapshot?: (result: LocatedAssistantImage, itemTimestampMs: number) => void;
}

export interface WorkspaceImageReadCoordinator {
  acquire(input: {
    hostKey: string;
    readKey: string;
    itemTimestampMs?: number;
    run: () => Promise<LocatedAssistantImage>;
  }): Promise<LocatedAssistantImage>;
  seedSnapshot(input: {
    readKey: string;
    result: LocatedAssistantImage;
    itemTimestampMs: number;
  }): void;
  clear(): void;
}

interface CachedHostFileSnapshot {
  result: LocatedAssistantImage;
  /** Daemon-clock timestamp of the newest completed item that observed this snapshot. */
  newestItemTimestampMs: number;
  /** Monotonic coordinator read sequence that produced `result`; prevents late completions from restoring older bytes. */
  readSequence: number;
  release: () => void;
}

interface InFlightHostFileRead {
  promise: Promise<LocatedAssistantImage>;
  /** Daemon-clock timestamp of the item that initiated the read; undefined means live/newest. */
  itemTimestampMs: number | undefined;
}

interface HostQueueState {
  active: number;
  queue: Array<() => void>;
}

const DEFAULT_MAX_CONCURRENT_READS_PER_HOST = 2;
const DEFAULT_SNAPSHOT_CACHE_CAPACITY = 128;

/**
 * Coordinates workspace image file reads per host:
 * 1. Coalesces concurrent in-flight reads for the same `(serverId, cwd, path)`.
 * 2. Reuses the latest acquired snapshot for older completed history messages
 *    (`itemTimestampMs < newestItemTimestampMs` on the same daemon clock), so scrolling back
 *    through repeated scenes avoids re-downloading identical files while newer replies after a
 *    file rewrite still read fresh without any host/client clock-skew sensitivity.
 *    Each cached snapshot retains its attachment ID against garbage collection until replaced,
 *    evicted, or cleared so reused snapshots never resolve to deleted files.
 * 3. Bounds concurrent host file reads so opening an image-heavy chat does not burst dozens of
 *    multi-megabyte binary transfers into the JS thread at once.
 */
export function createWorkspaceImageReadCoordinator(options?: {
  maxConcurrentPerHost?: number;
  snapshotCapacity?: number;
  yieldTurn?: () => Promise<void>;
  retainAttachment?: (attachmentId: string) => () => void;
  onClear?: () => void;
}): WorkspaceImageReadCoordinator {
  const maxConcurrent = Math.max(
    1,
    options?.maxConcurrentPerHost ?? DEFAULT_MAX_CONCURRENT_READS_PER_HOST,
  );
  const snapshotCapacity = Math.max(
    1,
    options?.snapshotCapacity ?? DEFAULT_SNAPSHOT_CACHE_CAPACITY,
  );
  const yieldTurn =
    options?.yieldTurn ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  const retainAttachment = options?.retainAttachment ?? retainAttachmentForGarbageCollection;

  const inFlight = new Map<string, InFlightHostFileRead>();
  const snapshots = new Map<string, CachedHostFileSnapshot>();
  const hostQueues = new Map<string, HostQueueState>();
  const readSequenceByResult = new WeakMap<LocatedAssistantImage, number>();
  let nextReadSequence = 0;

  function touchSnapshot(key: string, entry: CachedHostFileSnapshot) {
    snapshots.delete(key);
    snapshots.set(key, entry);
  }

  function setSnapshot(
    key: string,
    result: LocatedAssistantImage,
    newestItemTimestampMs: number,
    readSequence: number,
  ) {
    const previous = snapshots.get(key);
    // Retain before releasing previous so replacing with the same attachment id never drops to 0.
    const release = retainAttachment(result.attachment.id);
    if (previous) {
      snapshots.delete(key);
      previous.release();
    }
    snapshots.set(key, { result, newestItemTimestampMs, readSequence, release });
    while (snapshots.size > snapshotCapacity) {
      const oldest = snapshots.entries().next().value;
      if (!oldest) break;
      const [oldestKey, oldestEntry] = oldest;
      snapshots.delete(oldestKey);
      oldestEntry.release();
    }
  }

  function runWithHostConcurrency<T>(hostKey: string, task: () => Promise<T>): Promise<T> {
    let state = hostQueues.get(hostKey);
    if (!state) {
      state = { active: 0, queue: [] };
      hostQueues.set(hostKey, state);
    }
    const hostState = state;

    const scheduleNext = async (next: () => void) => {
      await yieldTurn();
      next();
    };

    const runInReservedSlot = (work: () => Promise<T>): Promise<T> =>
      work().finally(() => {
        const next = hostState.queue.shift();
        if (next) {
          // Keep the slot reserved across yieldTurn so arrivals cannot exceed maxConcurrent.
          void scheduleNext(next);
          return;
        }
        hostState.active -= 1;
        if (hostState.active === 0) {
          hostQueues.delete(hostKey);
        }
      });

    if (hostState.active < maxConcurrent) {
      hostState.active += 1;
      return runInReservedSlot(task);
    }

    return new Promise<T>((resolve, reject) => {
      hostState.queue.push(() => {
        runInReservedSlot(task).then(resolve, reject);
      });
    });
  }

  return {
    acquire({ hostKey, readKey, itemTimestampMs, run }) {
      const hasTimestamp = typeof itemTimestampMs === "number" && Number.isFinite(itemTimestampMs);
      const normalizedTimestamp = hasTimestamp ? itemTimestampMs : undefined;

      const existingInFlight = inFlight.get(readKey);
      if (existingInFlight) {
        // Share an in-flight read only when it is at least as fresh as the caller's turn.
        const canShareInFlight =
          existingInFlight.itemTimestampMs === undefined ||
          (normalizedTimestamp !== undefined &&
            normalizedTimestamp <= existingInFlight.itemTimestampMs);
        if (canShareInFlight) {
          return existingInFlight.promise;
        }
      }

      if (normalizedTimestamp !== undefined) {
        const cached = snapshots.get(readKey);
        if (cached && normalizedTimestamp <= cached.newestItemTimestampMs) {
          touchSnapshot(readKey, cached);
          return Promise.resolve(cached.result);
        }
      }

      const readSequence = ++nextReadSequence;
      const promise = runWithHostConcurrency(hostKey, async () => {
        const result = await run();
        readSequenceByResult.set(result, readSequence);
        if (normalizedTimestamp !== undefined) {
          const prev = snapshots.get(readKey);
          if (
            !prev ||
            (normalizedTimestamp >= prev.newestItemTimestampMs && readSequence >= prev.readSequence)
          ) {
            setSnapshot(readKey, result, normalizedTimestamp, readSequence);
          }
        }
        return result;
      }).finally(() => {
        if (inFlight.get(readKey)?.promise === promise) {
          inFlight.delete(readKey);
        }
      });

      inFlight.set(readKey, { promise, itemTimestampMs: normalizedTimestamp });
      return promise;
    },
    seedSnapshot({ readKey, result, itemTimestampMs }) {
      if (typeof itemTimestampMs !== "number" || !Number.isFinite(itemTimestampMs)) {
        return;
      }
      const readSequence = readSequenceByResult.get(result) ?? 0;
      const prev = snapshots.get(readKey);
      if (
        !prev ||
        (itemTimestampMs >= prev.newestItemTimestampMs && readSequence >= prev.readSequence)
      ) {
        setSnapshot(readKey, result, itemTimestampMs, readSequence);
      }
    },
    clear() {
      inFlight.clear();
      for (const entry of snapshots.values()) {
        entry.release();
      }
      snapshots.clear();
      hostQueues.clear();
      options?.onClear?.();
    },
  };
}

export const defaultWorkspaceImageReadCoordinator = createWorkspaceImageReadCoordinator({
  onClear: () => defaultWorkspaceFileCache.clear(),
});

async function lookupVerifiedCachedImage(input: {
  target: { serverId: string; cwd: string; path: string };
  fileCache: WorkspaceFileCache;
  findAttachment: (query: FindAttachmentInput) => Promise<AttachmentMetadata | null>;
  rasterOnly: boolean;
}) {
  const { target, fileCache, findAttachment, rasterOnly } = input;
  const cached = await fileCache.get(target);
  if (!cached) {
    return { cached: null, verifiedAttachment: null };
  }
  const found = await findAttachment({
    id: cached.attachment.id,
    mimeType: cached.attachment.mimeType,
    fileName: cached.attachment.fileName,
    storageKey: cached.attachment.storageKey,
  });
  const rasterAllowed = !rasterOnly || normalizeRasterImageMimeType(cached.mimeType) !== null;
  const localValid =
    found !== null &&
    rasterAllowed &&
    (cached.size <= 0 || found.byteSize == null || found.byteSize === cached.size);
  if (localValid) {
    return { cached, verifiedAttachment: found };
  }
  if (rasterAllowed) {
    await fileCache.delete(target);
  }
  return { cached: null, verifiedAttachment: null };
}

async function resolveNotModifiedCachedImage(input: {
  cached: NonNullable<Awaited<ReturnType<WorkspaceFileCache["get"]>>> | null;
  verifiedAttachment: AttachmentMetadata | null;
  findAttachment: (query: FindAttachmentInput) => Promise<AttachmentMetadata | null>;
  rasterOnly: boolean;
  unavailableMessage: string;
}): Promise<LocatedAssistantImage | null> {
  const { cached, verifiedAttachment, findAttachment, rasterOnly, unavailableMessage } = input;
  if (!cached || !verifiedAttachment) {
    return null;
  }
  const stillExists = await findAttachment({
    id: verifiedAttachment.id,
    mimeType: verifiedAttachment.mimeType,
    fileName: verifiedAttachment.fileName,
    storageKey: verifiedAttachment.storageKey,
  });
  if (!stillExists) {
    return null;
  }
  if (rasterOnly && normalizeRasterImageMimeType(stillExists.mimeType) === null) {
    throw new Error(unavailableMessage);
  }
  const dimensions =
    cached.width !== undefined && cached.height !== undefined
      ? { width: cached.width, height: cached.height }
      : undefined;
  return {
    attachment: stillExists,
    preDecoded: dimensions !== undefined,
    ...(dimensions ? { dimensions } : {}),
  };
}

async function readAssistantImageFile(input: {
  port: AssistantImageFileAcquisitionPort;
  hostKey: string;
  cwd: string;
  path: string;
  unavailableMessage: string;
  fileCache: WorkspaceFileCache;
  rasterOnly?: boolean;
}): Promise<LocatedAssistantImage> {
  const { port, hostKey, cwd, path, unavailableMessage, fileCache, rasterOnly = false } = input;
  const target = { serverId: hostKey, cwd, path };
  const findAttachment = port.findAttachment ?? findExistingAttachment;

  const { cached, verifiedAttachment } = await lookupVerifiedCachedImage({
    target,
    fileCache,
    findAttachment,
    rasterOnly,
  });

  let file: FileReadResult;
  const conditional = await port.readFileConditional(
    cwd,
    path,
    cached && verifiedAttachment ? { ifRevision: cached.revision } : undefined,
  );
  if (conditional.status === "not_modified") {
    const reused = await resolveNotModifiedCachedImage({
      cached,
      verifiedAttachment,
      findAttachment,
      rasterOnly,
      unavailableMessage,
    });
    if (reused) {
      return reused;
    }
    await fileCache.delete(target);
    const fullConditional = await port.readFileConditional(cwd, path);
    if (fullConditional.status !== "modified") {
      throw new Error(unavailableMessage);
    }
    const { status: _status, ...modifiedFile } = fullConditional;
    file = modifiedFile;
  } else {
    const { status: _status, ...modifiedFile } = conditional;
    file = modifiedFile;
  }

  if (file.kind !== "image") {
    throw new Error(unavailableMessage);
  }
  if (rasterOnly && normalizeRasterImageMimeType(file.mime) === null) {
    throw new Error(unavailableMessage);
  }

  const dimensions = parseRasterImageDimensions(file.bytes);
  const resolvedPath = file.path || path;
  const attachment = await port.persist({
    id: createAssistantImageFilePreviewAttachmentId({
      serverId: hostKey === "unknown-server" ? undefined : hostKey,
      mimeType: file.mime,
      path: resolvedPath,
      size: file.size,
      modifiedAt: file.modifiedAt,
      revision: file.revision,
      byteFingerprint: computeSampledByteFingerprint(file.bytes),
      contentLength: file.bytes.byteLength,
    }),
    bytes: file.bytes,
    mimeType: file.mime,
    fileName: getFileNameFromPath(resolvedPath),
  });

  if (file.revision) {
    await fileCache.set({
      ...target,
      revision: file.revision,
      attachment,
      size: file.size,
      mimeType: file.mime,
      modifiedAt: file.modifiedAt,
      ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
    });
  }

  return {
    attachment,
    preDecoded: dimensions !== null,
    ...(dimensions ? { dimensions } : {}),
  };
}

export function createAssistantImageFileAcquisition(input: {
  port: AssistantImageFileAcquisitionPort | null;
  resolution: AssistantImageSourceResolution | null;
  serverId?: string;
  occurrenceKey: string;
  itemTimestampMs?: number;
  unavailableMessage: string;
  rasterOnly?: boolean;
  coordinator?: WorkspaceImageReadCoordinator;
  fileCache?: WorkspaceFileCache;
}): AssistantImageAcquisition | null {
  if (input.resolution?.kind !== "file_rpc") {
    return null;
  }
  const { port, resolution } = input;
  const coordinator = input.coordinator ?? defaultWorkspaceImageReadCoordinator;
  const fileCache = input.fileCache ?? defaultWorkspaceFileCache;
  const hostKey = input.serverId ?? "unknown-server";
  const readKey = createAssistantImageFileReadKey({
    serverId: input.serverId,
    cwd: resolution.cwd,
    path: resolution.path,
  });

  return {
    key: createAssistantImageFileAcquisitionKey({
      serverId: input.serverId,
      occurrenceKey: input.occurrenceKey,
      cwd: resolution.cwd,
      path: resolution.path,
    }),
    locate: async () => {
      if (!port) {
        throw new Error(input.unavailableMessage);
      }
      return await coordinator.acquire({
        hostKey,
        readKey,
        itemTimestampMs: input.itemTimestampMs,
        run: async () =>
          await readAssistantImageFile({
            port,
            hostKey,
            cwd: resolution.cwd,
            path: resolution.path,
            unavailableMessage: input.unavailableMessage,
            fileCache,
            rasterOnly: input.rasterOnly,
          }),
      });
    },
    seedSnapshot: (result, itemTimestampMs) => {
      coordinator.seedSnapshot({ readKey, result, itemTimestampMs });
    },
  };
}
