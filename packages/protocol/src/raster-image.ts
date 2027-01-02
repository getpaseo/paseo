import {
  decodeFileUriComponentOnce,
  parseLocalImagePath,
  stripLocalImageQueryAndFragment,
} from "./path-utils.js";

export const RASTER_IMAGE_MIME_TYPE_BY_EXTENSION: Readonly<Record<string, string>> = {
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

const RASTER_IMAGE_EXTENSION_BY_MIME_TYPE: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "image/avif": "avif",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/x-icon": "ico",
};

const RASTER_IMAGE_MIME_TYPE_ALIASES: Readonly<Record<string, string>> = {
  "image/jpg": "image/jpeg",
  "image/vnd.microsoft.icon": "image/x-icon",
};

const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_DRIVE_PREFIX = /^[a-z]:[\\/]/i;

function getBasenameExtension(filePath: string): string {
  const stripped = stripLocalImageQueryAndFragment(filePath);
  const lastSlash = Math.max(stripped.lastIndexOf("/"), stripped.lastIndexOf("\\"));
  const dotIndex = stripped.lastIndexOf(".");
  if (dotIndex < 0 || dotIndex < lastSlash) {
    return "";
  }
  return stripped.slice(dotIndex).toLowerCase();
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
 * Normalizes a supplied MIME type (stripping parameters and mapping known aliases) and returns
 * the canonical raster MIME type, or `null` for non-raster types including `image/svg+xml`.
 */
export function normalizeRasterImageMimeType(mimeType: string | null | undefined): string | null {
  const trimmed = mimeType?.trim();
  if (!trimmed) {
    return null;
  }
  const base = trimmed.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const canonical = RASTER_IMAGE_MIME_TYPE_ALIASES[base] ?? base;
  return Object.hasOwn(RASTER_IMAGE_EXTENSION_BY_MIME_TYPE, canonical) ? canonical : null;
}

/** Returns the canonical file extension (without leading dot) for a supported raster MIME type. */
export function getRasterImageExtension(mimeType: string | null | undefined): string | null {
  const canonical = normalizeRasterImageMimeType(mimeType);
  return canonical ? (RASTER_IMAGE_EXTENSION_BY_MIME_TYPE[canonical] ?? null) : null;
}

/**
 * Infers a raster MIME type from a file path, `file:` URI, or `https://` URL.
 * Rejects `http://`, `data:`, `blob:`, `javascript:`, unknown schemes, and `.svg`.
 */
export function getRasterImageMimeTypeFromPath(filePath: string): string | null {
  const trimmed = filePath.trim();
  if (!trimmed || hasDisallowedControlChar(trimmed)) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (isDisallowedScheme(lower)) {
    return null;
  }

  let targetPath: string;
  if (lower.startsWith("https://")) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:" || parsed.hostname.length === 0) {
        return null;
      }
      targetPath = decodeFileUriComponentOnce(parsed.pathname);
    } catch {
      return null;
    }
  } else if (lower.startsWith("file:")) {
    const parsed = parseLocalImagePath(trimmed);
    if (!parsed) {
      return null;
    }
    targetPath = parsed.kind === "unc" ? parsed.canonical : parsed.path;
  } else if (SCHEME_PREFIX.test(trimmed) && !WINDOWS_DRIVE_PREFIX.test(trimmed)) {
    return null;
  } else {
    targetPath = trimmed;
  }

  const ext = getBasenameExtension(targetPath);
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
  const trimmed = source.trim();
  if (!trimmed || hasDisallowedControlChar(trimmed)) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (isDisallowedScheme(lower)) {
    return false;
  }
  if (lower.startsWith("https://")) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "https:" || parsed.hostname.length === 0) {
        return false;
      }
      return getBasenameExtension(decodeFileUriComponentOnce(parsed.pathname)) !== ".svg";
    } catch {
      return false;
    }
  }
  if (
    SCHEME_PREFIX.test(trimmed) &&
    !WINDOWS_DRIVE_PREFIX.test(trimmed) &&
    !lower.startsWith("file:")
  ) {
    return false;
  }
  const parsed = parseLocalImagePath(trimmed);
  if (!parsed) {
    return false;
  }
  const resolvedPath = parsed.kind === "unc" ? parsed.canonical : parsed.path;
  return getBasenameExtension(resolvedPath) !== ".svg";
}
