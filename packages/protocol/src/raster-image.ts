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

interface ResolvedImageSource {
  readonly path: string;
  readonly isWindowsPath: boolean;
}

/**
 * Parses and validates a local path, `file:` URI, or `https://` URL once, rejecting control
 * characters (both raw and percent-decoded), disallowed/unknown URI schemes, Win32 device paths,
 * and malformed `file:` URIs. Returns the normalized path component for extension inspection, or
 * `null` if rejected.
 */
function resolveSafeImageSourcePath(source: string): ResolvedImageSource | null {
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
      const decoded = decodeFileUriComponentOnce(parsed.pathname);
      return hasDisallowedControlChar(decoded) ? null : { path: decoded, isWindowsPath: false };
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
  const rawResolved = parsed.kind === "unc" ? parsed.canonical : parsed.path;
  // `file:` URIs already stripped query/fragment before decoding, so literal decoded `#`/`?`
  // characters remain part of the filename; plain paths still strip trailing query/fragment syntax.
  const resolved = isFileUri ? rawResolved : stripLocalImageQueryAndFragment(rawResolved);
  if (hasDisallowedControlChar(resolved)) {
    return null;
  }
  return {
    path: resolved,
    isWindowsPath: parsed.kind === "drive" || parsed.kind === "unc",
  };
}

const MAX_DATA_URI_HEADER_CHARS = 256;

/**
 * Splits an optional `data:<mime>;base64,<payload>` prefix (bounded to a 256-char header)
 * from a base64 string, returning `{ data, mimeType? }`.
 */
export function parseBase64DataUri(raw: string): { data: string; mimeType?: string } {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("data:")) {
    return { data: trimmed };
  }
  const separator = trimmed.indexOf(";base64,");
  if (separator < 0 || separator >= MAX_DATA_URI_HEADER_CHARS) {
    return { data: trimmed };
  }
  return {
    mimeType: trimmed.slice(5, separator),
    data: trimmed.slice(separator + 8),
  };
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
  const resolved = resolveSafeImageSourcePath(filePath);
  if (resolved === null) {
    return null;
  }
  const ext = getBasenameExtension(resolved.path);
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
  const resolved = resolveSafeImageSourcePath(source);
  if (resolved === null) {
    return false;
  }
  // Windows strips trailing dots and ASCII spaces from path components on drive and UNC paths.
  const pathForSvgCheck = resolved.isWindowsPath
    ? resolved.path.replace(/[. ]+$/, "")
    : resolved.path;
  return getBasenameExtension(pathForSvgCheck) !== ".svg";
}
