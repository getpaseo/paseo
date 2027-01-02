import { useEffect, useId, useRef } from "react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { normalizeRasterImageMimeType } from "@getpaseo/protocol/raster-image";
import { useLocalQueries } from "@/data/query";
import {
  persistAttachmentFromBytes,
  releaseAttachmentPreviewUrl,
  resolveAttachmentPreviewUrl,
} from "@/attachments/service";
import { retainAttachmentForGarbageCollection } from "@/attachments/gc-retention";
import type { AttachmentMetadata } from "@/attachments/types";
import { resolveAssistantImageSource } from "@/utils/assistant-image-source";
import { measureImage as defaultMeasureImage } from "@/components/zoomable-viewport/image-size";
import { useMarkdownOccurrenceContext } from "@/components/markdown/occurrence-context";
import { createAssistantImageAcquisitionCache } from "./acquisition-cache";
import { createAssistantImageFileAcquisition } from "./file-acquisition";
import type { RasterImageDimensions } from "./raster-dimensions";

interface AcquiredPreviewImage {
  uri: string;
  attachment: AttachmentMetadata;
  preDecoded: boolean;
  dimensions?: RasterImageDimensions;
}

const MAX_DECODED_IMAGE_URLS = 256;
const MAX_DECODED_CACHE_KEY_LENGTH = 4096;
const decodedImageDimensions = new Map<string, RasterImageDimensions>();

function rememberDecodedImageDimensions(uri: string, dimensions: RasterImageDimensions): void {
  if (uri.length > MAX_DECODED_CACHE_KEY_LENGTH) return;
  if (decodedImageDimensions.has(uri)) {
    decodedImageDimensions.delete(uri);
  } else if (decodedImageDimensions.size >= MAX_DECODED_IMAGE_URLS) {
    const oldest = decodedImageDimensions.keys().next().value;
    if (oldest !== undefined) decodedImageDimensions.delete(oldest);
  }
  decodedImageDimensions.set(uri, dimensions);
}

function peekDecodedImageDimensions(uri: string): RasterImageDimensions | undefined {
  const existing = decodedImageDimensions.get(uri);
  if (!existing) return undefined;
  decodedImageDimensions.delete(uri);
  decodedImageDimensions.set(uri, existing);
  return existing;
}

function retainAcquiredImage({ uri, attachment }: AcquiredPreviewImage) {
  const release = retainAttachmentForGarbageCollection(attachment.id);
  return () => {
    decodedImageDimensions.delete(uri);
    release();
    void releaseAttachmentPreviewUrl({ attachment, url: uri });
  };
}

const urls = createAssistantImageAcquisitionCache<AcquiredPreviewImage>({
  capacity: 200,
  onRetain: retainAcquiredImage,
});

const ephemeralUrls = createAssistantImageAcquisitionCache<AcquiredPreviewImage>({
  capacity: 64,
  onRetain: retainAcquiredImage,
  evictOnRelease: true,
});

export function retainEphemeralImageOccurrence(scopeKey: string): () => void {
  return ephemeralUrls.retainScope(scopeKey);
}

export interface AcquiredImageRequest {
  /** Original source identifier (local path, `file:` URI, or remote URL). */
  source: string;
  /** Resolved source passed to `resolveAssistantImageSource`, or `null` when blocked. */
  resolvedSource: string | null;
}

export interface UseAcquiredImagesOptions {
  requests: readonly AcquiredImageRequest[];
  client?: Pick<DaemonClient, "readFileConditional"> | null;
  workspaceRoot?: string;
  serverId?: string;
  /** Stable occurrence identity for caching across virtualization remounts. */
  occurrenceKey?: string;
  /** Daemon-clock timestamp of the enclosing timeline item for snapshot reuse. */
  itemTimestampMs?: number;
  /** Force ephemeral cache (evicts on unmount). */
  ephemeral?: boolean;
  /** Reject fetched files whose MIME type fails `normalizeRasterImageMimeType`. */
  rasterOnly?: boolean;
  /** Query key prefix for TanStack local queries. Defaults to `"assistantImage"`. */
  queryKeyPrefix?: string;
  unavailableMessage?: string;
  /** Image dimension measurer override (defaults to `measureImage` from zoomable-viewport). */
  measureImage?: (uri: string) => Promise<RasterImageDimensions>;
}

export interface AcquiredImageEntry {
  source: string;
  status: "pending" | "ready" | "unavailable";
  uri: string | undefined;
  attachment: AttachmentMetadata | null;
  dimensions: RasterImageDimensions | null;
}

const DIRECT_URL_SCHEME = /^(https?:|data:|blob:)/i;
const REMOTE_HTTP_SCHEME = /^https?:/i;

function resolveImageStatus(state: {
  canAcquire: boolean;
  url: string | undefined;
  acquisitionFailed: boolean;
  decodeFailed: boolean;
  decoded: boolean;
}): "pending" | "ready" | "unavailable" {
  const cannotResolve = !state.canAcquire && state.url === undefined;
  if (cannotResolve || state.acquisitionFailed || state.decodeFailed) return "unavailable";
  return state.decoded ? "ready" : "pending";
}

/**
 * Shared image acquisition, preview-URL lifecycle, GC retention, and dimension measurement hook.
 * Used by both Markdown images and tool-call detail image previews so both surfaces share one
 * bounded cache, preview-URL release path, GC pin lifecycle, and `measureImage` decoder.
 */
export function useAcquiredImages(options: UseAcquiredImagesOptions): AcquiredImageEntry[] {
  const {
    requests,
    client,
    workspaceRoot,
    serverId,
    ephemeral,
    rasterOnly = false,
    queryKeyPrefix = "assistantImage",
    unavailableMessage = "Image unavailable",
    measureImage = defaultMeasureImage,
  } = options;
  const ownOccurrence = useId();
  const occurrenceContext = useMarkdownOccurrenceContext();
  const explicitOccurrence = options.occurrenceKey ?? occurrenceContext.occurrenceKey;
  const isEphemeral =
    ephemeral === true || explicitOccurrence === undefined || occurrenceContext.ephemeral === true;
  const occurrenceKey = explicitOccurrence ?? ownOccurrence;
  const targetCache = isEphemeral ? ephemeralUrls : urls;
  useEffect(
    () => (isEphemeral ? retainEphemeralImageOccurrence(occurrenceKey) : undefined),
    [isEphemeral, occurrenceKey],
  );
  const itemTimestampMs = options.itemTimestampMs ?? occurrenceContext.itemTimestampMs;

  const acquisitions = requests.map((request) => {
    if (request.resolvedSource === null) return null;
    const resolution = resolveAssistantImageSource({
      source: request.resolvedSource,
      workspaceRoot,
    });
    return createAssistantImageFileAcquisition({
      port: client
        ? {
            readFileConditional: (cwd, path, readOptions) =>
              client.readFileConditional(cwd, path, readOptions),
            persist: persistAttachmentFromBytes,
          }
        : null,
      resolution,
      serverId,
      occurrenceKey,
      itemTimestampMs,
      unavailableMessage,
      rasterOnly,
    });
  });

  const results = useLocalQueries(
    acquisitions.map((acquisition, index) => {
      // Seed from the bounded acquisition cache synchronously so revisits never flash pending.
      // Keep gcTime: 0 so TanStack Query drops unmounted queries instead of holding evicted URLs.
      const cached = acquisition ? targetCache.peek(acquisition.key) : undefined;
      return {
        queryKey: [queryKeyPrefix, acquisition?.key ?? requests[index]!.source],
        // A host that hasn't connected yet has no client. Its images stay pending until it does:
        // the key doesn't change when the client arrives, so a failed read would not run again.
        enabled: acquisition !== null && (client != null || !serverId),
        immutableWhen: () => true,
        dataShape: "value" as const,
        gcTime: 0,
        ...(cached !== undefined ? { initialData: cached } : {}),
        queryFn: async () => {
          if (!acquisition) throw new Error("No image acquisition");
          return targetCache.acquire(
            acquisition.key,
            async () => {
              const { attachment, preDecoded, dimensions } = await acquisition.locate();
              if (rasterOnly && normalizeRasterImageMimeType(attachment.mimeType) === null) {
                throw new Error(unavailableMessage);
              }
              const uri = await resolveAttachmentPreviewUrl(attachment);
              return { attachment, uri, preDecoded, dimensions };
            },
            isEphemeral ? occurrenceKey : undefined,
          );
        },
      };
    }),
  );

  const retainedEntries = results.flatMap((result, index) => {
    const acquisition = acquisitions[index];
    if (!result.data || !acquisition) return [];
    return [{ key: acquisition.key, value: result.data, acquisition }];
  });
  const retainedSignature = retainedEntries
    .map((entry) => `${entry.key}\0${entry.value.uri}`)
    .join("\u0001");
  const retainedEntriesRef = useRef(retainedEntries);
  retainedEntriesRef.current = retainedEntries;

  useEffect(() => {
    const releases = retainedEntriesRef.current.map(
      ({ key, value }) =>
        targetCache.acquireRetained(key, async () => value, isEphemeral ? occurrenceKey : undefined)
          .release,
    );
    return () => releases.forEach((release) => release());
  }, [isEphemeral, occurrenceKey, retainedSignature, targetCache]);

  useEffect(() => {
    if (typeof itemTimestampMs !== "number" || !Number.isFinite(itemTimestampMs)) {
      return;
    }
    for (const { acquisition, value } of retainedEntriesRef.current) {
      acquisition.seedSnapshot?.(
        {
          attachment: value.attachment,
          preDecoded: value.preDecoded,
          dimensions: value.dimensions,
        },
        itemTimestampMs,
      );
    }
  }, [itemTimestampMs, retainedSignature]);

  const invalidRasterMimeFlags = results.map((result) => {
    if (!rasterOnly || !result.data) return false;
    return normalizeRasterImageMimeType(result.data.attachment.mimeType) === null;
  });

  const preDecodedFlags = results.map(
    (result, index) => !invalidRasterMimeFlags[index] && result.data?.preDecoded === true,
  );

  const displayUrls = requests.map((request, index) => {
    if (invalidRasterMimeFlags[index]) return undefined;
    const acquiredUri = results[index]?.data?.uri;
    if (acquiredUri) return acquiredUri;
    const candidate = request.resolvedSource ?? request.source;
    if (rasterOnly) {
      return /^https:\/\//i.test(candidate) ? candidate : undefined;
    }
    return DIRECT_URL_SCHEME.test(candidate) ? candidate : undefined;
  });

  const decoded = useLocalQueries(
    displayUrls.map((uri, index) => {
      const isRemoteUrl = uri !== undefined && REMOTE_HTTP_SCHEME.test(uri);
      const cachedDimensions =
        uri !== undefined && !preDecodedFlags[index] && !isEphemeral
          ? peekDecodedImageDimensions(uri)
          : undefined;
      return {
        queryKey: [`${queryKeyPrefix}Decode`, occurrenceKey, uri ?? requests[index]!.source],
        refetchOnReconnect: true,
        refetchOnWindowFocus: false,
        enabled: uri !== undefined && !preDecodedFlags[index],
        // Local/blob URLs stay valid for the cache entry's lifetime; remote HTTP(S) URLs render
        // synchronously from the last decode and revalidate in the background so expired links
        // restore their unavailable fallback.
        ...(isRemoteUrl ? { staleTimeMs: 0 } : { immutableWhen: () => true }),
        dataShape: "value" as const,
        gcTime: 0,
        ...(cachedDimensions !== undefined ? { initialData: cachedDimensions } : {}),
        queryFn: async () => {
          if (!uri) throw new Error("No image URL to decode");
          try {
            const dimensions = await measureImage(uri);
            if (dimensions.width <= 0 || dimensions.height <= 0) {
              throw new Error("Image has no decodable dimensions");
            }
            if (!isEphemeral) rememberDecodedImageDimensions(uri, dimensions);
            return dimensions;
          } catch (error) {
            decodedImageDimensions.delete(uri);
            throw error;
          }
        },
      };
    }),
  );

  return requests.map((request, index) => {
    const acquired = invalidRasterMimeFlags[index] ? undefined : results[index]?.data;
    const uri = displayUrls[index];
    const dimensions =
      (preDecodedFlags[index] ? acquired?.dimensions : undefined) ?? decoded[index]?.data ?? null;
    const status = resolveImageStatus({
      canAcquire: acquisitions[index] !== null,
      url: uri,
      acquisitionFailed: results[index]!.isError || invalidRasterMimeFlags[index]!,
      decodeFailed:
        !preDecodedFlags[index] && (decoded[index]!.isError || decoded[index]!.isRefetchError),
      decoded: preDecodedFlags[index]! || decoded[index]!.data !== undefined,
    });
    return {
      source: request.source,
      status,
      uri,
      attachment: acquired?.attachment ?? null,
      dimensions,
    };
  });
}
