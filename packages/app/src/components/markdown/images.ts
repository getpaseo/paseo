import { Image } from "react-native";
import { isWeb } from "@/constants/platform";
import { useMemo, useEffect, useId, useRef } from "react";
import { useFetchQueries } from "@/data/query";
import { createAssistantImageFileAcquisition } from "@/assistant-image/file-acquisition";
import {
  persistAttachmentFromBytes,
  resolveAttachmentPreviewUrl,
  releaseAttachmentPreviewUrl,
} from "@/attachments/service";
import { createAssistantImageAcquisitionCache } from "@/assistant-image/acquisition-cache";
import { retainAttachmentForGarbageCollection } from "@/attachments/gc-retention";
import { resolveAssistantImageSource } from "@/utils/assistant-image-source";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AttachmentMetadata } from "@/attachments/types";
import { resolveMarkdownPreviewImageSource } from "./image-source";
import { prepareMarkdownSource, type MarkdownDestinations } from "./source";
import {
  decodeMarkdownImage,
  getMarkdownImageStatus,
  type MarkdownImageStatus,
} from "./image-decoding";
import { useMarkdownOccurrenceContext } from "./occurrence-context";

interface AcquiredMarkdownImage {
  uri: string;
  attachment: AttachmentMetadata;
  preDecoded: boolean;
}

function retainAcquiredImage({ uri, attachment }: AcquiredMarkdownImage) {
  const release = retainAttachmentForGarbageCollection(attachment.id);
  return () => {
    release();
    void releaseAttachmentPreviewUrl({ attachment, url: uri });
  };
}

const urls = createAssistantImageAcquisitionCache<AcquiredMarkdownImage>({
  capacity: 200,
  onRetain: retainAcquiredImage,
});

const ephemeralUrls = createAssistantImageAcquisitionCache<AcquiredMarkdownImage>({
  capacity: 64,
  onRetain: retainAcquiredImage,
  evictOnRelease: true,
});

export function retainEphemeralMarkdownOccurrence(scopeKey: string): () => void {
  return ephemeralUrls.retainScope(scopeKey);
}

export interface MarkdownImageContext {
  client?: Pick<DaemonClient, "readFileConditional"> | null;
  workspaceRoot?: string;
  serverId?: string;
  filePath?: string;
  itemTimestampMs?: number;
}

/** Where one image of a piece of Markdown stands. */
export interface MarkdownImageLoad {
  status: MarkdownImageStatus;
  /** The URL to draw it from once it is ready. */
  uri: string | undefined;
  /** The URL the host's file was read into, for an image the Markdown names by path. */
  acquiredUri: string | undefined;
}

export interface UseMarkdownImagesInput {
  /** Image destinations as the Markdown names them, decoded. */
  sources: readonly string[];
  context: MarkdownImageContext;
  /** Only absolute `https://` images are drawn; nothing reads the host. */
  httpsOnly?: boolean;
  /** Identity of this occurrence's image acquisitions. Defaults to context or one per call site. */
  occurrence?: string;
  ephemeral?: boolean;
}

/** Reads and decodes the images of a piece of Markdown, by source. */
export function useMarkdownImages({
  sources,
  context,
  httpsOnly = false,
  occurrence,
  ephemeral = false,
}: UseMarkdownImagesInput): ReadonlyMap<string, MarkdownImageLoad> {
  const ownOccurrence = useId();
  const occurrenceContext = useMarkdownOccurrenceContext();
  const explicitOccurrence = occurrence ?? occurrenceContext.occurrenceKey;
  const isEphemeral =
    ephemeral || explicitOccurrence === undefined || occurrenceContext.ephemeral === true;
  const occurrenceKey = explicitOccurrence ?? ownOccurrence;
  const targetCache = isEphemeral ? ephemeralUrls : urls;
  useEffect(
    () => (isEphemeral ? retainEphemeralMarkdownOccurrence(occurrenceKey) : undefined),
    [isEphemeral, occurrenceKey],
  );
  const itemTimestampMs = context.itemTimestampMs ?? occurrenceContext.itemTimestampMs;
  const acquisitions = sources.map((source) => {
    if (httpsOnly) return null;
    const resolved = resolveMarkdownPreviewImageSource({
      source,
      markdownPath: context.filePath ?? "",
      workspaceRoot: context.workspaceRoot,
    });
    return createAssistantImageFileAcquisition({
      port: context.client
        ? {
            readFileConditional: (cwd, path, readOptions) =>
              context.client!.readFileConditional(cwd, path, readOptions),
            persist: persistAttachmentFromBytes,
          }
        : null,
      resolution: resolved
        ? resolveAssistantImageSource({ source: resolved, workspaceRoot: context.workspaceRoot })
        : null,
      serverId: context.serverId,
      occurrenceKey,
      itemTimestampMs,
      unavailableMessage: "Image unavailable",
    });
  });
  const results = useFetchQueries(
    acquisitions.map((acquisition, index) => ({
      queryKey: ["markdownImage", acquisition?.key ?? sources[index]],
      // A host that hasn't connected yet has no client. Its images stay pending until it does: the
      // key doesn't change when the client arrives, so a read that already failed would not run
      // again. Markdown with no host has no client to wait for and falls back to its alt text.
      enabled: acquisition !== null && (context.client != null || !context.serverId),
      immutableWhen: () => true,
      dataShape: "value",
      gcTime: 0,
      queryFn: async () => {
        if (!acquisition) throw new Error("No image acquisition");
        return targetCache.acquire(
          acquisition.key,
          async () => {
            const { attachment, preDecoded } = await acquisition.locate();
            const uri = await resolveAttachmentPreviewUrl(attachment);
            return { attachment, uri, preDecoded };
          },
          isEphemeral ? occurrenceKey : undefined,
        );
      },
    })),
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
        { attachment: value.attachment, preDecoded: value.preDecoded },
        itemTimestampMs,
      );
    }
  }, [itemTimestampMs, retainedSignature]);
  const resolved = new Map<string, string>();
  const preDecodedFlags = sources.map(
    (_source, index) => results[index]?.data?.preDecoded === true,
  );
  results.forEach((result, index) => {
    if (result.data) resolved.set(sources[index]!, result.data.uri);
  });
  const displayUrls = sources.map(
    (source) =>
      resolved.get(source) ?? (/^(https?:|data:|blob:)/i.test(source) ? source : undefined),
  );
  const decoded = useFetchQueries(
    displayUrls.map((uri, index) => ({
      queryKey: ["markdownImageDecode", occurrenceKey, uri ?? sources[index]],
      refetchOnReconnect: true,
      enabled: uri !== undefined && !preDecodedFlags[index],
      immutableWhen: () => true,
      dataShape: "value",
      gcTime: 0,
      queryFn: () => {
        if (!uri) throw new Error("No image URL to decode");
        return decodeMarkdownImage(uri, Image.getSize);
      },
    })),
  );
  const statuses = sources.map((_source, index) =>
    getMarkdownImageStatus({
      canAcquire: acquisitions[index] !== null,
      url: displayUrls[index],
      acquisitionFailed: results[index].isError,
      decodeFailed: !preDecodedFlags[index] && decoded[index].isError,
      decoded: preDecodedFlags[index] || decoded[index].data === true,
    }),
  );
  const loads = new Map<string, MarkdownImageLoad>();
  sources.forEach((source, index) => {
    loads.set(source, {
      status: statuses[index],
      uri: displayUrls[index],
      acquiredUri: resolved.get(source),
    });
  });
  return loads;
}

export function useMarkdownSource(
  text: string,
  context: MarkdownImageContext,
  links: {
    commandNames?: ReadonlySet<string>;
    forgeReferencePattern?: string;
    destinations?: MarkdownDestinations;
  } = {},
  /** Identity of this occurrence's image acquisitions. Defaults to context or one per call site. */
  occurrence?: string,
  options?: { ephemeral?: boolean },
) {
  const { commandNames, forgeReferencePattern, destinations = "host" } = links;
  const httpsOnly = destinations === "https";
  const workspaceRoot = httpsOnly ? undefined : context.workspaceRoot;
  const prepared = useMemo(
    () =>
      prepareMarkdownSource(text, workspaceRoot, {
        supportsSvg: isWeb,
        commandNames,
        forgeReferencePattern,
        destinations,
      }),
    [text, workspaceRoot, commandNames, forgeReferencePattern, destinations],
  );
  const sources = [...new Set(prepared.images.map((image) => image.source))];
  const loads = useMarkdownImages({
    sources,
    context,
    httpsOnly,
    occurrence,
    ephemeral: options?.ephemeral === true,
  });
  const resolved = new Map<string, string>();
  const unavailableImages = new Set<string>();
  const pendingImages = new Set<string>();
  for (const [source, load] of loads) {
    if (load.acquiredUri) resolved.set(source, load.acquiredUri);
    if (load.status === "unavailable") unavailableImages.add(source);
    if (load.status === "pending") pendingImages.add(source);
  }
  return {
    markdown: prepared.render(resolved, unavailableImages, pendingImages),
    linkRecognition: prepared.linkRecognition,
    linkSource: prepared.linkSource,
    imageSources: Object.fromEntries([...resolved].map(([source, url]) => [url, source])),
  };
}
