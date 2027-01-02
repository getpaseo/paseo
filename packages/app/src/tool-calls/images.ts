import type { ToolCallDetail, ToolCallImage } from "@getpaseo/protocol/agent-types";
import {
  getRasterImageMimeTypeFromPath,
  isSafeToolCallImageSource,
  normalizeRasterImageMimeType,
} from "@getpaseo/protocol/raster-image";

export type ToolCallImageStatus = "executing" | "running" | "completed" | "failed" | "canceled";

const SYNTHETIC_IMAGE_PLACEHOLDER_PATTERN = /^\[image\](?:\s*\[image\])*$/i;
const GEMINI_READ_IMAGE_STATUS_PATTERN = /^Read image file:\s+\S/i;
const HTTP_URL_SCHEME_PATTERN = /^https?:/i;

/**
 * Returns true when `filePath` is a safe local raster image path (not `.svg`, not an HTTP(S) URL,
 * and not an unsafe URI scheme or Win32 device path).
 */
export function isRasterImagePath(filePath: string | null | undefined): boolean {
  const trimmed = filePath?.trim();
  if (!trimmed || HTTP_URL_SCHEME_PATTERN.test(trimmed)) {
    return false;
  }
  return getRasterImageMimeTypeFromPath(trimmed) !== null;
}

/**
 * Defense-in-depth client filter rejecting `.svg`, `image/svg+xml`, non-raster MIME types, and
 * unsafe URI schemes on `ToolCallImage` references.
 */
export function filterSafeToolCallImages(
  images: readonly ToolCallImage[] | undefined,
): ToolCallImage[] {
  if (!images || images.length === 0) {
    return [];
  }
  const kept: ToolCallImage[] = [];
  for (const image of images) {
    if (!isSafeToolCallImageSource(image.source)) {
      continue;
    }
    if (image.mimeType !== undefined && normalizeRasterImageMimeType(image.mimeType) === null) {
      continue;
    }
    kept.push(image);
  }
  return kept;
}

export interface ResolveToolCallImagesInput {
  images?: readonly ToolCallImage[];
  detail?: ToolCallDetail;
  status?: ToolCallImageStatus;
  serverId?: string;
  /** Explicitly disables image previews (for example on permission request cards). */
  disableImagePreviews?: boolean;
}

/**
 * Resolves the raster image references to preview inside an expanded tool call detail.
 *
 * Uses explicit `toolCall.images` when present (filtering out SVG and unsafe entries). When
 * absent or empty, falls back to `detail.filePath` strictly for completed `read` tool calls on a
 * connected host (`serverId` present) targeting a raster image path.
 */
export function resolveToolCallImages(input: ResolveToolCallImagesInput): ToolCallImage[] {
  if (input.disableImagePreviews) {
    return [];
  }
  if (input.images !== undefined && input.images.length > 0) {
    return filterSafeToolCallImages(input.images);
  }
  if (input.status !== "completed" || !input.serverId?.trim()) {
    return [];
  }
  if (input.detail?.type === "read" && isRasterImagePath(input.detail.filePath)) {
    return [{ source: input.detail.filePath }];
  }
  return [];
}

/**
 * True when `text` consists solely of legacy `[image]` placeholder tokens (single- or multi-line).
 */
export function isSyntheticImagePlaceholderText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && SYNTHETIC_IMAGE_PLACEHOLDER_PATTERN.test(trimmed);
}

/**
 * True when `text` is Gemini CLI's synthetic single-line `"Read image file: <file>"` status text.
 */
export function isGeminiReadImageStatusLine(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.length > 0 && !/[\r\n]/.test(trimmed) && GEMINI_READ_IMAGE_STATUS_PATTERN.test(trimmed)
  );
}

/**
 * Strips synthetic image-only placeholder text (`[image]` or Gemini's single-line
 * `"Read image file: <file>"` status line) when image previews are rendered, while preserving all
 * real text, structured inputs, errors, and `.svg` XML source untouched.
 */
export function sanitizeDetailForRenderedImages(
  detail: ToolCallDetail | undefined,
  hasRenderedImages: boolean,
): ToolCallDetail | undefined {
  if (!hasRenderedImages || !detail) {
    return detail;
  }
  if (
    detail.type === "read" &&
    typeof detail.content === "string" &&
    (isSyntheticImagePlaceholderText(detail.content) || isGeminiReadImageStatusLine(detail.content))
  ) {
    return { ...detail, content: undefined };
  }
  if (
    detail.type === "plain_text" &&
    typeof detail.text === "string" &&
    isSyntheticImagePlaceholderText(detail.text)
  ) {
    return { ...detail, text: "" };
  }
  if (detail.type === "unknown") {
    if (typeof detail.output === "string" && isSyntheticImagePlaceholderText(detail.output)) {
      return { ...detail, output: null };
    }
    if (
      detail.output === null &&
      typeof detail.input === "string" &&
      isSyntheticImagePlaceholderText(detail.input)
    ) {
      return { ...detail, input: null };
    }
  }
  return detail;
}

const SINGLE_IMAGE_MAX_HEIGHT = 280;
const SINGLE_IMAGE_FALLBACK_WIDTH = 320;
const SINGLE_IMAGE_FALLBACK_ASPECT_RATIO = 16 / 9;

const MULTI_IMAGE_MAX_HEIGHT = 160;
const MULTI_IMAGE_MAX_WIDTH = 260;
const MULTI_IMAGE_SKELETON_WIDTH = 180;
const MULTI_IMAGE_SKELETON_HEIGHT = 128;

export function computeToolCallImageFrameSize(
  dimensions: { width: number; height: number } | null,
  multiple: boolean,
): { width: number; aspectRatio: number } {
  const maxHeight = multiple ? MULTI_IMAGE_MAX_HEIGHT : SINGLE_IMAGE_MAX_HEIGHT;
  if (!dimensions || dimensions.width <= 0 || dimensions.height <= 0) {
    return multiple
      ? {
          width: MULTI_IMAGE_SKELETON_WIDTH,
          aspectRatio: MULTI_IMAGE_SKELETON_WIDTH / MULTI_IMAGE_SKELETON_HEIGHT,
        }
      : {
          width: SINGLE_IMAGE_FALLBACK_WIDTH,
          aspectRatio: SINGLE_IMAGE_FALLBACK_ASPECT_RATIO,
        };
  }
  const aspectRatio = dimensions.width / dimensions.height;
  // Never upscale small raster images past their natural size; cap height to keep details compact.
  let width = Math.min(dimensions.width, Math.round(maxHeight * aspectRatio));
  if (multiple) {
    width = Math.min(width, MULTI_IMAGE_MAX_WIDTH);
  }
  return { width: Math.max(1, width), aspectRatio };
}
