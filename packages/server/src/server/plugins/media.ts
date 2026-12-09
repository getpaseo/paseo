import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { PluginMediaAsset } from "@getpaseo/protocol/messages";
import { PluginAssetPathSchema } from "./manifest.js";

export const MAX_PLUGIN_MEDIA_BYTES = 5 * 1024 * 1024;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Reads a declared local preview image from an installed plugin directory.
 * Returns `null` when the file is missing, oversized, or not a supported raster image.
 * Throws when `mediaPath` is invalid, undeclared in `manifest.media`, or escapes the plugin root.
 */
export async function readPluginMediaAsset(
  pluginDirectory: string,
  manifestMedia: readonly string[] | undefined,
  mediaPath: string,
): Promise<PluginMediaAsset | null> {
  if (!PluginAssetPathSchema.safeParse(mediaPath).success) {
    throw mediaError(mediaPath, "expected a relative file path inside the plugin package");
  }
  if (!manifestMedia?.includes(mediaPath)) {
    throw mediaError(mediaPath, "path is not declared in manifest media");
  }

  const resolvedDirectory = await realpath(path.resolve(pluginDirectory));
  const requestedMedia = path.resolve(resolvedDirectory, mediaPath);
  assertInsidePluginDirectory(resolvedDirectory, requestedMedia, mediaPath);

  const resolvedMedia = await realpath(requestedMedia).catch(() => null);
  if (!resolvedMedia) return null;
  assertInsidePluginDirectory(resolvedDirectory, resolvedMedia, mediaPath);

  const info = await stat(resolvedMedia).catch(() => null);
  if (!info?.isFile()) return null;
  if (info.size === 0 || info.size > MAX_PLUGIN_MEDIA_BYTES) return null;

  const bytes = await readFile(resolvedMedia).catch(() => null);
  if (!bytes || bytes.length === 0 || bytes.length > MAX_PLUGIN_MEDIA_BYTES) return null;

  const mimeType = detectPluginMediaMimeType(bytes);
  if (!mimeType) return null;

  return { mimeType, data: bytes.toString("base64") };
}

function detectPluginMediaMimeType(buffer: Buffer): string | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (buffer.length >= 6) {
    const header = buffer.toString("ascii", 0, 6);
    if (header === "GIF87a" || header === "GIF89a") {
      return "image/gif";
    }
  }
  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function assertInsidePluginDirectory(
  resolvedDirectory: string,
  resolvedMedia: string,
  mediaPath: string,
): void {
  const relative = path.relative(resolvedDirectory, resolvedMedia);
  const escapesDirectory =
    relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  if (escapesDirectory) throw mediaError(mediaPath, "path leaves the plugin directory");
}

function mediaError(mediaPath: string, reason: string): Error {
  return new Error(`Invalid plugin media "${mediaPath}": ${reason}`);
}
