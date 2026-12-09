import type { FileReadResult } from "@getpaseo/client/internal/daemon-client";
import type { AttachmentMetadata } from "@/attachments/types";
import { getFileNameFromPath } from "@/attachments/utils";
import type { AssistantImageSourceResolution } from "@/utils/assistant-image-source";
import {
  createAssistantImageFileAcquisitionKey,
  createAssistantImageFilePreviewAttachmentId,
  createAssistantImageFileReadKey,
} from "./acquisition-cache";
import { computeSampledByteFingerprint, parseRasterImageDimensions } from "./raster-dimensions";

export interface AssistantImageFileAcquisitionPort {
  readFile(cwd: string, path: string): Promise<FileReadResult>;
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
}

export interface AssistantImageAcquisition {
  key: string;
  locate: () => Promise<LocatedAssistantImage>;
}

export interface WorkspaceImageReadCoordinator {
  acquire(input: {
    hostKey: string;
    readKey: string;
    itemTimestampMs?: number;
    run: () => Promise<LocatedAssistantImage>;
  }): Promise<LocatedAssistantImage>;
  clear(): void;
}

interface CachedHostFileSnapshot {
  result: LocatedAssistantImage;
  /** Daemon-clock timestamp of the newest completed item that observed this snapshot. */
  newestItemTimestampMs: number;
}

interface HostQueueState {
  active: number;
  queue: Array<() => void>;
}

const DEFAULT_MAX_CONCURRENT_READS_PER_HOST = 2;
const DEFAULT_SNAPSHOT_CACHE_CAPACITY = 256;

/**
 * Coordinates workspace image file reads per host:
 * 1. Coalesces concurrent in-flight reads for the same `(serverId, cwd, path)`.
 * 2. Reuses the latest acquired snapshot for older completed history messages
 *    (`itemTimestampMs < newestItemTimestampMs` on the same daemon clock), so scrolling back
 *    through repeated scenes avoids re-downloading identical files while newer replies after a
 *    file rewrite still read fresh without any host/client clock-skew sensitivity.
 * 3. Bounds concurrent host file reads so opening an image-heavy chat does not burst dozens of
 *    multi-megabyte binary transfers into the JS thread at once.
 */
export function createWorkspaceImageReadCoordinator(options?: {
  maxConcurrentPerHost?: number;
  snapshotCapacity?: number;
  yieldTurn?: () => Promise<void>;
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

  const inFlight = new Map<string, Promise<LocatedAssistantImage>>();
  const snapshots = new Map<string, CachedHostFileSnapshot>();
  const hostQueues = new Map<string, HostQueueState>();

  function touchSnapshot(key: string, entry: CachedHostFileSnapshot) {
    snapshots.delete(key);
    snapshots.set(key, entry);
    while (snapshots.size > snapshotCapacity) {
      const oldestKey = snapshots.keys().next().value;
      if (oldestKey === undefined) break;
      snapshots.delete(oldestKey);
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

    const execute = (): Promise<T> => {
      hostState.active += 1;
      return task().finally(() => {
        hostState.active -= 1;
        const next = hostState.queue.shift();
        if (next) {
          void scheduleNext(next);
        } else if (hostState.active === 0) {
          hostQueues.delete(hostKey);
        }
      });
    };

    if (hostState.active < maxConcurrent) {
      return execute();
    }

    return new Promise<T>((resolve, reject) => {
      hostState.queue.push(() => {
        execute().then(resolve, reject);
      });
    });
  }

  return {
    acquire({ hostKey, readKey, itemTimestampMs, run }) {
      const existingInFlight = inFlight.get(readKey);
      if (existingInFlight) {
        return existingInFlight;
      }

      const hasTimestamp = typeof itemTimestampMs === "number" && Number.isFinite(itemTimestampMs);
      if (hasTimestamp) {
        const cached = snapshots.get(readKey);
        if (cached && itemTimestampMs < cached.newestItemTimestampMs) {
          touchSnapshot(readKey, cached);
          return Promise.resolve(cached.result);
        }
      }

      const promise = runWithHostConcurrency(hostKey, async () => {
        const result = await run();
        if (hasTimestamp) {
          const prev = snapshots.get(readKey);
          const newestItemTimestampMs = prev
            ? Math.max(prev.newestItemTimestampMs, itemTimestampMs)
            : itemTimestampMs;
          touchSnapshot(readKey, { result, newestItemTimestampMs });
        }
        return result;
      }).finally(() => {
        if (inFlight.get(readKey) === promise) {
          inFlight.delete(readKey);
        }
      });

      inFlight.set(readKey, promise);
      return promise;
    },
    clear() {
      inFlight.clear();
      snapshots.clear();
      hostQueues.clear();
    },
  };
}

export const defaultWorkspaceImageReadCoordinator = createWorkspaceImageReadCoordinator();

export function createAssistantImageFileAcquisition(input: {
  port: AssistantImageFileAcquisitionPort | null;
  resolution: AssistantImageSourceResolution | null;
  serverId?: string;
  occurrenceKey: string;
  itemTimestampMs?: number;
  unavailableMessage: string;
  coordinator?: WorkspaceImageReadCoordinator;
}): AssistantImageAcquisition | null {
  if (input.resolution?.kind !== "file_rpc") {
    return null;
  }
  const { port, resolution } = input;
  const coordinator = input.coordinator ?? defaultWorkspaceImageReadCoordinator;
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
        run: async () => {
          const file = await port.readFile(resolution.cwd, resolution.path);
          if (file.kind !== "image") {
            throw new Error(input.unavailableMessage);
          }
          const preDecoded = parseRasterImageDimensions(file.bytes) !== null;
          const attachment = await port.persist({
            id: createAssistantImageFilePreviewAttachmentId({
              serverId: input.serverId,
              mimeType: file.mime,
              path: file.path || resolution.path,
              size: file.size,
              modifiedAt: file.modifiedAt,
              revision: file.revision,
              byteFingerprint: computeSampledByteFingerprint(file.bytes),
              contentLength: file.bytes.byteLength,
            }),
            bytes: file.bytes,
            mimeType: file.mime,
            fileName: getFileNameFromPath(file.path || resolution.path),
          });
          return { attachment, preDecoded };
        },
      });
    },
  };
}
