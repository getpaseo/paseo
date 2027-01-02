import { stripLocalImageQueryAndFragment } from "./path-utils.js";

interface RasterImageFormat {
  readonly extension: string;
  readonly extensions: readonly string[];
  readonly mimeTypes: readonly string[];
}

/**
 * Single canonical registry of supported raster image formats shared across file-explorer
 * classification, ACP tool-call image extraction, and daemon tool-call image materialization.
 * Excludes SVG (`image/svg+xml`), which is XML source code rather than a raster image.
 */
const RASTER_IMAGE_FORMATS: readonly RasterImageFormat[] = [
  { extension: "png", extensions: [".png"], mimeTypes: ["image/png"] },
  { extension: "jpg", extensions: [".jpg", ".jpeg"], mimeTypes: ["image/jpeg", "image/jpg"] },
  { extension: "gif", extensions: [".gif"], mimeTypes: ["image/gif"] },
  { extension: "webp", extensions: [".webp"], mimeTypes: ["image/webp"] },
  { extension: "bmp", extensions: [".bmp"], mimeTypes: ["image/bmp", "image/x-ms-bmp"] },
  { extension: "tiff", extensions: [".tiff", ".tif"], mimeTypes: ["image/tiff"] },
  { extension: "avif", extensions: [".avif"], mimeTypes: ["image/avif"] },
  { extension: "heic", extensions: [".heic"], mimeTypes: ["image/heic"] },
  { extension: "heif", extensions: [".heif"], mimeTypes: ["image/heif"] },
  {
    extension: "ico",
    extensions: [".ico"],
    mimeTypes: ["image/x-icon", "image/vnd.microsoft.icon"],
  },
];

/** Canonical extension -> MIME type mapping derived from {@link RASTER_IMAGE_FORMATS}. */
export const RASTER_IMAGE_MIME_TYPES: Readonly<Record<string, string>> = Object.fromEntries(
  RASTER_IMAGE_FORMATS.flatMap((format) =>
    format.extensions.map((ext) => [ext, format.mimeTypes[0]] as const),
  ),
);

const RASTER_MIME_TO_EXTENSION = new Map<string, string>(
  RASTER_IMAGE_FORMATS.flatMap((format) =>
    format.mimeTypes.map((mimeType) => [mimeType, format.extension] as const),
  ),
);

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

export function isSupportedRasterImageMimeType(mimeType: string | null | undefined): boolean {
  return getRasterImageExtension(mimeType) !== null;
}

function decodeUriPathOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extnameLower(value: string, separators: "posix" | "win32"): string {
  const trimmed = separators === "win32" ? value.replace(/[/\\]+$/, "") : value.replace(/\/+$/, "");
  const slash =
    separators === "win32"
      ? Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"))
      : trimmed.lastIndexOf("/");
  const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot).toLowerCase();
}

function isSvgExtname(value: string): boolean {
  return extnameLower(value, "posix") === ".svg" || extnameLower(value, "win32") === ".svg";
}

/**
 * Checks whether an already-decoded path or URL pathname ends with `.svg`
 * without truncating literal `#` or `?` characters in directory names, and
 * treating literal backslashes as filename characters under POSIX/URL rules.
 */
export function hasSvgExtension(decodedPath: string): boolean {
  const trimmed = decodedPath.trim();
  if (!trimmed) return false;
  if (isSvgExtname(trimmed)) return true;
  return isSvgExtname(decodeUriPathOnce(trimmed));
}

/** Checks whether a raw path string (possibly carrying `?query#fragment`) targets an `.svg` file. */
export function isSvgPath(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (hasSvgExtension(trimmed)) return true;
  return hasSvgExtension(stripLocalImageQueryAndFragment(trimmed));
}
