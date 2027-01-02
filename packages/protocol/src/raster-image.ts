import { z } from "zod";
import {
  decodeFileUriComponentOnce,
  parseLocalImagePath,
  stripLocalImageQueryAndFragment,
} from "./path-utils.js";

export const ToolCallImageSchema = z.object({
  source: z.string(),
  mimeType: z.string().optional(),
  alt: z.string().optional(),
});

export interface RasterImageFormat {
  readonly mimeType: string;
  readonly extension: string;
}

interface RasterImageFormatSpec extends RasterImageFormat {
  readonly extensions: readonly string[];
  readonly mimeAliases?: readonly string[];
}

const RASTER_IMAGE_FORMATS: readonly RasterImageFormatSpec[] = [
  { mimeType: "image/png", extension: "png", extensions: [".png"] },
  {
    mimeType: "image/jpeg",
    extension: "jpg",
    extensions: [".jpg", ".jpeg"],
    mimeAliases: ["image/jpg"],
  },
  { mimeType: "image/gif", extension: "gif", extensions: [".gif"] },
  { mimeType: "image/webp", extension: "webp", extensions: [".webp"] },
  { mimeType: "image/bmp", extension: "bmp", extensions: [".bmp"] },
  { mimeType: "image/tiff", extension: "tiff", extensions: [".tiff", ".tif"] },
  { mimeType: "image/avif", extension: "avif", extensions: [".avif"] },
  { mimeType: "image/heic", extension: "heic", extensions: [".heic"] },
  { mimeType: "image/heif", extension: "heif", extensions: [".heif"] },
  {
    mimeType: "image/x-icon",
    extension: "ico",
    extensions: [".ico"],
    mimeAliases: ["image/vnd.microsoft.icon"],
  },
];

const mimeTypeByExtension: Record<string, string> = {};
const formatByMimeType: Record<string, RasterImageFormat> = {};
for (const spec of RASTER_IMAGE_FORMATS) {
  const format: RasterImageFormat = { mimeType: spec.mimeType, extension: spec.extension };
  formatByMimeType[spec.mimeType] = format;
  for (const alias of spec.mimeAliases ?? []) {
    formatByMimeType[alias] = format;
  }
  for (const ext of spec.extensions) {
    mimeTypeByExtension[ext] = spec.mimeType;
  }
}

export const RASTER_IMAGE_MIME_TYPE_BY_EXTENSION: Readonly<Record<string, string>> =
  mimeTypeByExtension;

const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_DRIVE_PREFIX = /^[a-z]:[\\/]/i;

function getBasenameExtension(filePath: string): string {
  const lastSlash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  const dotIndex = filePath.lastIndexOf(".");
  if (dotIndex < 0 || dotIndex < lastSlash) {
    return "";
  }
  return filePath.slice(dotIndex).toLowerCase();
}

function hasDisallowedControlChar(value: string): boolean {
  return value.includes("\0") || value.includes("\r") || value.includes("\n");
}

function isDisallowedScheme(lower: string): boolean {
  return (
    lower.startsWith("http://") ||
    lower.startsWith("data:") ||
    lower.startsWith("blob:") ||
    lower.startsWith("javascript:")
  );
}

/**
 * Parses and validates a local path, `file:` URI, or `https://` URL once, rejecting control
 * characters, disallowed/unknown URI schemes, Win32 device paths, and malformed `file:` URIs.
 * Returns the normalized path component for extension inspection, or `null` if rejected.
 */
function resolveSafeImageSourcePath(source: string): string | null {
  const trimmed = source.trim();
  if (!trimmed || hasDisallowedControlChar(trimmed)) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (isDisallowedScheme(lower)) {
    return null;
  }
  if (lower.startsWith("https://")) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:" || parsed.hostname.length === 0) {
        return null;
      }
      return decodeFileUriComponentOnce(parsed.pathname);
    } catch {
      return null;
    }
  }
  const isFileUri = lower.startsWith("file:");
  if (SCHEME_PREFIX.test(trimmed) && !WINDOWS_DRIVE_PREFIX.test(trimmed) && !isFileUri) {
    return null;
  }
  const parsed = parseLocalImagePath(trimmed);
  if (!parsed) {
    return null;
  }
  const resolved = parsed.kind === "unc" ? parsed.canonical : parsed.path;
  // `file:` URIs already stripped query/fragment before decoding, so literal decoded `#`/`?`
  // characters remain part of the filename; plain paths still strip trailing query/fragment syntax.
  return isFileUri ? resolved : stripLocalImageQueryAndFragment(resolved);
}

/**
 * Normalizes a supplied MIME type (stripping parameters and mapping known aliases) and returns
 * its canonical `{ mimeType, extension }`, or `null` for non-raster types including `image/svg+xml`.
 */
export function resolveRasterImageFormat(
  mimeType: string | null | undefined,
): RasterImageFormat | null {
  const trimmed = mimeType?.trim();
  if (!trimmed) {
    return null;
  }
  const base = trimmed.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return Object.hasOwn(formatByMimeType, base) ? formatByMimeType[base]! : null;
}

/**
 * Normalizes a supplied MIME type and returns the canonical raster MIME type, or `null` for
 * non-raster types including `image/svg+xml`.
 */
export function normalizeRasterImageMimeType(mimeType: string | null | undefined): string | null {
  return resolveRasterImageFormat(mimeType)?.mimeType ?? null;
}

/**
 * Infers a raster MIME type from a file path, `file:` URI, or `https://` URL.
 * Rejects `http://`, `data:`, `blob:`, `javascript:`, unknown schemes, device paths, and `.svg`.
 */
export function getRasterImageMimeTypeFromPath(filePath: string): string | null {
  const resolvedPath = resolveSafeImageSourcePath(filePath);
  if (resolvedPath === null) {
    return null;
  }
  const ext = getBasenameExtension(resolvedPath);
  return Object.hasOwn(RASTER_IMAGE_MIME_TYPE_BY_EXTENSION, ext)
    ? RASTER_IMAGE_MIME_TYPE_BY_EXTENSION[ext]!
    : null;
}

/**
 * Returns true when `source` is a safe non-SVG local filesystem path, `file:` URI, or `https://`
 * URL suitable for `ToolCallImage.source`. Rejects `http://`, `data:`, `blob:`, `javascript:`,
 * unknown URI schemes, Win32 device paths, malformed `file:` URIs, and `.svg` paths.
 */
export function isSafeToolCallImageSource(source: string): boolean {
  const resolvedPath = resolveSafeImageSourcePath(source);
  return resolvedPath !== null && getBasenameExtension(resolvedPath) !== ".svg";
}
