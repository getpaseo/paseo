import { useMemo } from "react";
import { isWeb } from "@/constants/platform";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  retainEphemeralImageOccurrence,
  useAcquiredImages,
  type AcquiredImageRequest,
} from "@/assistant-image/use-acquired-images";
import type { RasterImageDimensions } from "@/assistant-image/raster-dimensions";
import type { MarkdownMatcherPattern } from "@/markdown-matchers/pattern";
import { resolveMarkdownPreviewImageSource } from "./image-source";
import {
  prepareMarkdownSource,
  type MarkdownDestinations,
  type PreparedMarkdownSource,
} from "./source";

const EMPTY_IMAGE_SOURCES: Record<string, string> = Object.freeze({});
const DIRECT_URL_SCHEME = /^(https?:|data:|blob:)/i;
const HTTPS_URL_SCHEME = /^https:\/\//i;

export function retainEphemeralMarkdownOccurrence(scopeKey: string): () => void {
  return retainEphemeralImageOccurrence(scopeKey);
}

export interface MarkdownImageContext {
  client?: Pick<DaemonClient, "readFileConditional"> | null;
  workspaceRoot?: string;
  serverId?: string;
  filePath?: string;
  itemTimestampMs?: number;
}

export interface MarkdownSourceLinks {
  commandNames?: ReadonlySet<string>;
  forgeReferencePattern?: string;
  destinations?: MarkdownDestinations;
  /** Pass a stable array; a new one prepares the text again. */
  matcherPatterns?: readonly MarkdownMatcherPattern[];
}

export interface ResolvedMarkdownSource {
  markdown: string;
  linkRecognition: PreparedMarkdownSource["linkRecognition"];
  linkSource: PreparedMarkdownSource["linkSource"];
  isBuiltInLink: PreparedMarkdownSource["isBuiltInLink"];
  builtInLinkPattern: PreparedMarkdownSource["builtInLinkPattern"];
  imageSources: Record<string, string>;
}

export function usePreparedMarkdownSource(
  text: string,
  workspaceRoot: string | undefined,
  links: MarkdownSourceLinks = {},
  options?: { streaming?: boolean },
): PreparedMarkdownSource {
  const { commandNames, forgeReferencePattern, destinations = "host", matcherPatterns } = links;
  const resolvedWorkspaceRoot = destinations === "https" ? undefined : workspaceRoot;
  const streaming = options?.streaming === true;
  return useMemo(
    () =>
      prepareMarkdownSource(text, resolvedWorkspaceRoot, {
        supportsSvg: isWeb,
        commandNames,
        forgeReferencePattern,
        destinations,
        matcherPatterns,
        // Every reveal of a live reply is new text; caching them would push out settled messages.
        cache: !streaming,
      }),
    [
      text,
      resolvedWorkspaceRoot,
      commandNames,
      forgeReferencePattern,
      destinations,
      matcherPatterns,
      streaming,
    ],
  );
}

/** Fast path for image-free Markdown so callers skip TanStack query observers altogether. */
export function finalizeImageFreeMarkdownSource(
  prepared: PreparedMarkdownSource,
): ResolvedMarkdownSource {
  return {
    markdown: prepared.render(),
    linkRecognition: prepared.linkRecognition,
    linkSource: prepared.linkSource,
    isBuiltInLink: prepared.isBuiltInLink,
    builtInLinkPattern: prepared.builtInLinkPattern,
    imageSources: EMPTY_IMAGE_SOURCES,
  };
}

function buildMarkdownImageRequest(input: {
  source: string;
  httpsOnly: boolean;
  filePath: string | undefined;
  workspaceRoot: string | undefined;
}): AcquiredImageRequest {
  const { source, httpsOnly, filePath, workspaceRoot } = input;
  if (httpsOnly) {
    if (HTTPS_URL_SCHEME.test(source)) {
      return { kind: "direct", source, url: source };
    }
    return { kind: "blocked", source };
  }
  if (DIRECT_URL_SCHEME.test(source)) {
    return { kind: "direct", source, url: source };
  }
  const resolved = resolveMarkdownPreviewImageSource({
    source,
    markdownPath: filePath ?? "",
    workspaceRoot,
  });
  if (!resolved) {
    return { kind: "blocked", source };
  }
  return { kind: "file", source, resolvedSource: resolved };
}

export function useResolvedMarkdownImages(
  prepared: PreparedMarkdownSource,
  context: MarkdownImageContext,
  destinations: MarkdownDestinations = "host",
  /** Identity of this occurrence's image acquisitions. Defaults to context or one per call site. */
  occurrence?: string,
  options?: {
    ephemeral?: boolean;
    measureImage?: (uri: string) => Promise<RasterImageDimensions>;
  },
): ResolvedMarkdownSource {
  const httpsOnly = destinations === "https";
  const sources = [...new Set(prepared.images.map((image) => image.source))];
  const requests = sources.map((source) =>
    buildMarkdownImageRequest({
      source,
      httpsOnly,
      filePath: context.filePath,
      workspaceRoot: context.workspaceRoot,
    }),
  );

  const entries = useAcquiredImages({
    requests,
    client: context.client,
    workspaceRoot: context.workspaceRoot,
    serverId: context.serverId,
    occurrenceKey: occurrence,
    itemTimestampMs: context.itemTimestampMs,
    ephemeral: options?.ephemeral,
    queryKeyPrefix: "markdownImage",
    unavailableMessage: "Image unavailable",
    measureImage: options?.measureImage,
  });

  const resolved = new Map<string, string>();
  const unavailableImages = new Set<string>();
  const pendingImages = new Set<string>();
  for (const entry of entries) {
    if (entry.attachment && entry.uri) {
      resolved.set(entry.source, entry.uri);
    }
    if (entry.status === "unavailable") {
      unavailableImages.add(entry.source);
    } else if (entry.status === "pending") {
      pendingImages.add(entry.source);
    }
  }

  return {
    markdown: prepared.render(resolved, unavailableImages, pendingImages),
    linkRecognition: prepared.linkRecognition,
    linkSource: prepared.linkSource,
    isBuiltInLink: prepared.isBuiltInLink,
    builtInLinkPattern: prepared.builtInLinkPattern,
    imageSources: Object.fromEntries([...resolved].map(([source, url]) => [url, source])),
  };
}

export function useMarkdownSource(
  text: string,
  context: MarkdownImageContext,
  links: MarkdownSourceLinks = {},
  /** Identity of this occurrence's image acquisitions. Defaults to context or one per call site. */
  occurrence?: string,
  options?: {
    ephemeral?: boolean;
    streaming?: boolean;
    measureImage?: (uri: string) => Promise<RasterImageDimensions>;
  },
): ResolvedMarkdownSource {
  const prepared = usePreparedMarkdownSource(text, context.workspaceRoot, links, {
    streaming: options?.streaming,
  });
  return useResolvedMarkdownImages(prepared, context, links.destinations, occurrence, options);
}
