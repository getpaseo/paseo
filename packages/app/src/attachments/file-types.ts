import {
  RASTER_IMAGE_MIME_TYPE_BY_EXTENSION,
  getRasterImageMimeTypeFromPath as getProtocolRasterImageMimeTypeFromPath,
  normalizeRasterImageMimeType,
} from "@getpaseo/protocol/raster-image";

const GENERIC_FILE_MIME_TYPE = "application/octet-stream";

export const RASTER_IMAGE_FILE_EXTENSIONS = Object.keys(RASTER_IMAGE_MIME_TYPE_BY_EXTENSION).map(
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
  return getProtocolRasterImageMimeTypeFromPath(path);
}

export function resolveRasterImageMimeType(input: {
  mimeType?: string | null;
  path?: string | null;
}): string | null {
  const suppliedMimeType = input.mimeType?.trim();
  if (suppliedMimeType) {
    return normalizeRasterImageMimeType(suppliedMimeType);
  }
  return input.path ? getRasterImageMimeTypeFromPath(input.path) : null;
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
