import { normalizeMimeType, RASTER_IMAGE_MIME_TYPES } from "@getpaseo/protocol/raster-image";

// `.ico` is a displayable raster icon for previews and File Explorer, not a prompt image
// attachment; keeping it out of prompt image detection preserves generic file attachment drops.
const EXCLUDED_PROMPT_IMAGE_EXTENSIONS = new Set([".ico"]);

const PROMPT_RASTER_IMAGE_MIME_TYPES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(RASTER_IMAGE_MIME_TYPES).filter(
    ([extension]) => !EXCLUDED_PROMPT_IMAGE_EXTENSIONS.has(extension),
  ),
);
const PROMPT_RASTER_IMAGE_MIME_TYPE_SET = new Set(Object.values(PROMPT_RASTER_IMAGE_MIME_TYPES));

const GENERIC_FILE_MIME_TYPE = "application/octet-stream";

export const RASTER_IMAGE_FILE_EXTENSIONS = Object.keys(PROMPT_RASTER_IMAGE_MIME_TYPES).map(
  (extension) => extension.slice(1),
);

export function getFileExtension(path: string): string {
  const normalizedPath = path.split("#", 1)[0]?.split("?", 1)[0] ?? path;
  const extensionIndex = normalizedPath.lastIndexOf(".");
  if (extensionIndex < 0) {
    return "";
  }
  return normalizedPath.slice(extensionIndex).toLowerCase();
}

export function getFileTypeLabel(path: string): string | null {
  const extension = getFileExtension(path).slice(1);
  return extension ? extension.toUpperCase() : null;
}

export function getMimeTypeFromPath(path: string): string {
  return getRasterImageMimeTypeFromPath(path) ?? GENERIC_FILE_MIME_TYPE;
}

export function getRasterImageMimeTypeFromPath(path: string): string | null {
  return PROMPT_RASTER_IMAGE_MIME_TYPES[getFileExtension(path)] ?? null;
}

export function resolveRasterImageMimeType(input: {
  mimeType?: string | null;
  path?: string | null;
}): string | null {
  const normalizedMimeType = normalizeMimeType(input.mimeType);
  if (normalizedMimeType) {
    if (normalizedMimeType === "image/jpg") {
      return "image/jpeg";
    }
    if (PROMPT_RASTER_IMAGE_MIME_TYPE_SET.has(normalizedMimeType)) {
      return normalizedMimeType;
    }
    return null;
  }
  if (!input.path) return null;
  return getRasterImageMimeTypeFromPath(input.path);
}

export function isRasterImagePath(path: string): boolean {
  return getRasterImageMimeTypeFromPath(path) !== null;
}

export function isRasterImageMimeType(mimeType: string | null | undefined): boolean {
  return resolveRasterImageMimeType({ mimeType }) !== null;
}

export function isRasterImageFile(file: Pick<File, "name" | "type">): boolean {
  return resolveRasterImageMimeType({ mimeType: file.type, path: file.name }) !== null;
}
