import path from "node:path";
import { stripLocalImageQueryAndFragment } from "@getpaseo/protocol/path-utils";

/**
 * Canonical raster image extension -> MIME type mapping shared across file-explorer
 * classification and provider tool-call image materialization.
 * Excludes SVG (`image/svg+xml`), which is XML source code rather than a raster image.
 */
export const RASTER_IMAGE_MIME_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".tiff": "image/tiff",
  ".tif": "image/tiff",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".ico": "image/x-icon",
};

const RASTER_MIME_TO_EXTENSION = new Map<string, string>([
  ["image/jpeg", "jpg"],
  ["image/jpg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
  ["image/bmp", "bmp"],
  ["image/x-ms-bmp", "bmp"],
  ["image/tiff", "tiff"],
  ["image/avif", "avif"],
  ["image/heic", "heic"],
  ["image/heif", "heif"],
  ["image/x-icon", "ico"],
  ["image/vnd.microsoft.icon", "ico"],
]);

export function normalizeMimeType(mimeType: string | null | undefined): string | null {
  if (!mimeType) return null;
  const base = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return base.length > 0 ? base : null;
}

export function isSvgMimeType(mimeType: string | null | undefined): boolean {
  return normalizeMimeType(mimeType) === "image/svg+xml";
}

export function getRasterImageExtension(mimeType: string | null | undefined): string | null {
  const normalized = normalizeMimeType(mimeType);
  if (!normalized) return null;
  return RASTER_MIME_TO_EXTENSION.get(normalized) ?? null;
}

function decodeUriPathOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Checks whether an already-decoded path or URL pathname ends with `.svg`
 * without truncating literal `#` or `?` characters in directory names.
 */
export function hasSvgExtension(decodedPath: string): boolean {
  const trimmed = decodedPath.trim();
  if (!trimmed) return false;
  if (path.extname(trimmed).toLowerCase() === ".svg") return true;
  return path.extname(decodeUriPathOnce(trimmed)).toLowerCase() === ".svg";
}

/** Checks whether a raw path string (possibly carrying `?query#fragment`) targets an `.svg` file. */
export function isSvgPath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (hasSvgExtension(trimmed)) return true;
  return hasSvgExtension(stripLocalImageQueryAndFragment(trimmed));
}
