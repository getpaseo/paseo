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
import { createPreviewAttachmentId, getFileNameFromPath } from "@/attachments/utils";
import { resolveAssistantImageSource } from "@/utils/assistant-image-source";
import { measureImage as defaultMeasureImage } from "@/components/zoomable-viewport/image-size";
import { useMarkdownOccurrenceContext } from "@/components/markdown/occurrence-context";
import {
  createAssistantImageAcquisitionCache,
  type AssistantImageAcquisitionCache,
} from "./acquisition-cache";
import {
  createAssistantImageFileAcquisition,
  type LocatedAssistantImage,
} from "./file-acquisition";
import {
  computeSampledByteFingerprint,
  parseRasterImageDimensions,
  type RasterImageDimensions,
} from "./raster-dimensions";

interface AcquiredPreviewImage {
  uri: string;
  attachment: AttachmentMetadata;
  preDecoded: boolean;
  dimensions?: RasterImageDimensions;
}

const MAX_DECODED_IMAGE_URLS = 256;
const MAX_DECODED_CACHE_KEY_LENGTH = 4096;
const MAX_REMOTE_RASTER_IMAGE_BYTES = 20 * 1024 * 1024;
const decodedImageDimensions = new Map<string, RasterImageDimensions>();

function rememberDecodedImageDimensions(input: {
  uri: string;
  dimensions: RasterImageDimensions;
}): void {
  const { uri, dimensions } = input;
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

/**
 * Caller-resolved image acquisition target. Callers distinguish file reads, permitted direct URLs,
 * and blocked sources explicitly so blocked sources never reach file RPCs, network fetches, or
 * image decoders.
 */
export type AcquiredImageRequest =
  | { kind: "file"; source: string; resolvedSource: string }
  | { kind: "direct"; source: string; url: string }
  | { kind: "blocked"; source: string };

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
  /** Reject local and remote responses whose MIME or bytes fail raster validation. */
  rasterOnly?: boolean;
  /** Query key prefix for TanStack local queries. Defaults to `"assistantImage"`. */
  queryKeyPrefix?: string;
  unavailableMessage?: string;
  /** Image dimension measurer override (defaults to `measureImage` from zoomable-viewport). */
  measureImage?: (uri: string) => Promise<RasterImageDimensions>;
  /** Fetch implementation override for remote raster acquisition tests. */
  fetchRemoteImage?: typeof fetch;
}

export interface AcquiredImageEntry {
  source: string;
  status: "pending" | "ready" | "unavailable";
  uri: string | undefined;
  attachment: AttachmentMetadata | null;
  dimensions: RasterImageDimensions | null;
}

const REMOTE_HTTP_SCHEME = /^https?:/i;
const REMOTE_HTTPS_SCHEME = /^https:\/\//i;
const SVG_XML_PREFIX = /^(?:<\?xml[\s\S]*?<svg\b|<!doctype\s+svg\b|<svg\b)/i;

export interface AcquiredImageLoadState {
  canAcquire: boolean;
  url: string | undefined;
  acquisitionFailed: boolean;
  decodeFailed: boolean;
  decoded: boolean;
}

export function resolveAcquiredImageStatus(
  state: AcquiredImageLoadState,
): "pending" | "ready" | "unavailable" {
  const cannotResolve = !state.canAcquire && state.url === undefined;
  if (cannotResolve || state.acquisitionFailed || state.decodeFailed) return "unavailable";
  return state.decoded ? "ready" : "pending";
}

function isXmlOrSvgPayload(bytes: Uint8Array): boolean {
  let offset = 0;
  // Skip UTF-8 BOM if present.
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    offset = 3;
  }
  const head = bytes.subarray(offset, Math.min(bytes.length, offset + 512));
  const text = new TextDecoder("utf-8", { fatal: false }).decode(head).trimStart();
  return SVG_XML_PREFIX.test(text);
}

function resolveRemoteImageFileName(url: string): string | null {
  try {
    const parsed = new URL(url);
    return getFileNameFromPath(decodeURIComponent(parsed.pathname));
  } catch {
    return null;
  }
}

interface ImageAcquisitionPlan {
  key: string;
  cache: AssistantImageAcquisitionCache<AcquiredPreviewImage>;
  scopeKey: string | undefined;
  allowCacheSeed: boolean;
  enabled: boolean;
  locate: (signal?: AbortSignal) => Promise<LocatedAssistantImage>;
  seedSnapshot?: (result: LocatedAssistantImage, itemTimestampMs: number) => void;
}

async function fetchAndPersistRemoteRasterImage(input: {
  url: string;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  unavailableMessage: string;
}): Promise<LocatedAssistantImage> {
  const { url, fetchImpl, signal, unavailableMessage } = input;
  const response = await fetchImpl(url, { signal });
  if (!response.ok || response.type === "opaque") {
    throw new Error(unavailableMessage);
  }
  const mimeType = normalizeRasterImageMimeType(response.headers.get("content-type"));
  if (!mimeType) {
    throw new Error(unavailableMessage);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (
    bytes.byteLength === 0 ||
    bytes.byteLength > MAX_REMOTE_RASTER_IMAGE_BYTES ||
    isXmlOrSvgPayload(bytes)
  ) {
    throw new Error(unavailableMessage);
  }
  const dimensions = parseRasterImageDimensions(bytes) ?? undefined;
  const byteFingerprint = computeSampledByteFingerprint(bytes);
  const id = createPreviewAttachmentId({
    mimeType,
    path: url,
    size: bytes.byteLength,
    contentLength: bytes.byteLength,
    contentKey: `remote:${byteFingerprint}`,
  });
  const attachment = await persistAttachmentFromBytes({
    id,
    bytes,
    mimeType,
    fileName: resolveRemoteImageFileName(url),
  });
  return {
    attachment,
    preDecoded: dimensions !== undefined,
    dimensions,
  };
}

function resolveDisplayUrl(input: {
  request: AcquiredImageRequest;
  acquiredUri: string | undefined;
  invalidRasterMime: boolean;
  rasterOnly: boolean;
}): string | undefined {
  const { request, acquiredUri, invalidRasterMime, rasterOnly } = input;
  if (invalidRasterMime || request.kind === "blocked") {
    return undefined;
  }
  if (acquiredUri) {
    return acquiredUri;
  }
  // In rasterOnly mode, remote HTTPS images must come through the verified single-GET acquisition
  // path above rather than handing raw remote URLs to image decoders.
  if (request.kind === "direct" && !rasterOnly) {
    return request.url;
  }
  return undefined;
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
    fetchRemoteImage = fetch,
  } = options;
  const ownOccurrence = useId();
  const occurrenceContext = useMarkdownOccurrenceContext();
  const explicitOccurrence = options.occurrenceKey ?? occurrenceContext.occurrenceKey;
  const isEphemeral =
    ephemeral === true || explicitOccurrence === undefined || occurrenceContext.ephemeral === true;
  const occurrenceKey = explicitOccurrence ?? ownOccurrence;
  const fileTargetCache = isEphemeral ? ephemeralUrls : urls;
  const hasRemoteRasterRequest =
    rasterOnly &&
    requests.some((request) => request.kind === "direct" && REMOTE_HTTPS_SCHEME.test(request.url));

  useEffect(
    () => (isEphemeral ? retainEphemeralImageOccurrence(occurrenceKey) : undefined),
    [isEphemeral, occurrenceKey],
  );
  useEffect(
    () =>
      hasRemoteRasterRequest && (!isEphemeral || occurrenceKey !== ownOccurrence)
        ? retainEphemeralImageOccurrence(ownOccurrence)
        : undefined,
    [hasRemoteRasterRequest, isEphemeral, occurrenceKey, ownOccurrence],
  );

  const itemTimestampMs = options.itemTimestampMs ?? occurrenceContext.itemTimestampMs;

  const acquisitions: Array<ImageAcquisitionPlan | null> = requests.map((request) => {
    if (request.kind === "file") {
      const resolution = resolveAssistantImageSource({
        source: request.resolvedSource,
        workspaceRoot,
      });
      const fileAcquisition = createAssistantImageFileAcquisition({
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
      if (!fileAcquisition) return null;
      return {
        key: fileAcquisition.key,
        cache: fileTargetCache,
        scopeKey: isEphemeral ? occurrenceKey : undefined,
        allowCacheSeed: true,
        // A host that hasn't connected yet has no client. Its images stay pending until it does:
        // the key doesn't change when the client arrives, so a failed read would not run again.
        enabled: client != null || !serverId,
        locate: () => fileAcquisition.locate(),
        seedSnapshot: fileAcquisition.seedSnapshot,
      };
    }
    if (request.kind === "direct" && rasterOnly && REMOTE_HTTPS_SCHEME.test(request.url)) {
      // Single-GET remote acquisition: validates response status, MIME type, and bytes once, then
      // renders/measures/lightboxes the exact verified local preview URL. Scoped to this mount's
      // ephemeral occurrence so reopening a URL whose response changed always re-validates.
      return {
        key: `remote-raster:${ownOccurrence}:${request.url}`,
        cache: ephemeralUrls,
        scopeKey: ownOccurrence,
        allowCacheSeed: false,
        enabled: true,
        locate: (signal) =>
          fetchAndPersistRemoteRasterImage({
            url: request.url,
            fetchImpl: fetchRemoteImage,
            signal,
            unavailableMessage,
          }),
      };
    }
    return null;
  });

  const results = useLocalQueries(
    acquisitions.map((acquisition, index) => {
      // Seed file reads from the bounded acquisition cache synchronously so revisits never flash
      // pending. Keep gcTime: 0 so TanStack Query drops unmounted queries instead of holding URLs.
      const cached =
        acquisition && acquisition.allowCacheSeed
          ? acquisition.cache.peek(acquisition.key)
          : undefined;
      return {
        queryKey: [queryKeyPrefix, acquisition?.key ?? requests[index]!.source],
        enabled: acquisition !== null && acquisition.enabled,
        immutableWhen: () => true,
        dataShape: "value" as const,
        gcTime: 0,
        ...(cached !== undefined ? { initialData: cached } : {}),
        queryFn: async ({ signal }) => {
          if (!acquisition) throw new Error("No image acquisition");
          return acquisition.cache.acquire(
            acquisition.key,
            async () => {
              const { attachment, preDecoded, dimensions } = await acquisition.locate(signal);
              if (rasterOnly && normalizeRasterImageMimeType(attachment.mimeType) === null) {
                throw new Error(unavailableMessage);
              }
              const uri = await resolveAttachmentPreviewUrl(attachment);
              return { attachment, uri, preDecoded, dimensions };
            },
            acquisition.scopeKey,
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
      ({ key, value, acquisition }) =>
        acquisition.cache.acquireRetained(key, async () => value, acquisition.scopeKey).release,
    );
    return () => releases.forEach((release) => release());
  }, [retainedSignature]);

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

  const displayUrls = requests.map((request, index) =>
    resolveDisplayUrl({
      request,
      acquiredUri: results[index]?.data?.uri,
      invalidRasterMime: invalidRasterMimeFlags[index]!,
      rasterOnly,
    }),
  );

  const decoded = useLocalQueries(
    displayUrls.map((uri, index) => {
      const isRemoteUrl = uri !== undefined && REMOTE_HTTP_SCHEME.test(uri);
      const cachedDimensions =
        uri !== undefined && !preDecodedFlags[index] && !isEphemeral && !rasterOnly
          ? peekDecodedImageDimensions(uri)
          : undefined;
      return {
        queryKey: [`${queryKeyPrefix}Decode`, occurrenceKey, uri ?? requests[index]!.source],
        refetchOnReconnect: true,
        refetchOnWindowFocus: false,
        enabled: uri !== undefined && !preDecodedFlags[index],
        // Local/blob URLs stay valid for the cache entry's lifetime; direct remote HTTP(S) URLs
        // (Markdown) render synchronously from the last decode and revalidate in the background so
        // expired links restore their unavailable fallback.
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
            if (!isEphemeral && !rasterOnly) {
              rememberDecodedImageDimensions({ uri, dimensions });
            }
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
    const status = resolveAcquiredImageStatus({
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
