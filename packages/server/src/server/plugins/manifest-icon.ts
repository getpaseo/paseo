import { open, realpath } from "node:fs/promises";
import path from "node:path";

export const MAX_PLUGIN_MANIFEST_ICON_BYTES = 512 * 1024;
export const MAX_PLUGIN_MANIFEST_ICON_DIMENSION = 2048;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IHDR_LENGTH = 13;

/**
 * Reads and validates a plugin manifest's PNG icon as a data URL.
 * Returns `undefined` if the file is missing, escapes the plugin directory,
 * exceeds the byte or dimension bounds, or is not a valid PNG.
 */
export async function readPluginManifestIcon(
  pluginDirectory: string,
  iconPath: string,
): Promise<string | undefined> {
  if (!iconPath || !/\.png$/i.test(iconPath)) return undefined;

  const resolvedDirectory = await realpath(path.resolve(pluginDirectory)).catch(() => null);
  if (!resolvedDirectory) return undefined;

  const requestedIcon = path.resolve(resolvedDirectory, iconPath);
  if (!isInsideDirectory(resolvedDirectory, requestedIcon)) return undefined;

  const resolvedIcon = await realpath(requestedIcon).catch(() => null);
  if (!resolvedIcon || !isInsideDirectory(resolvedDirectory, resolvedIcon)) return undefined;

  const bytes = await readBoundedFile(resolvedIcon, MAX_PLUGIN_MANIFEST_ICON_BYTES);
  if (!bytes || !isValidPng(bytes)) return undefined;

  return `data:image/png;base64,${bytes.toString("base64")}`;
}

function isInsideDirectory(resolvedDirectory: string, candidate: string): boolean {
  const relative = path.relative(resolvedDirectory, candidate);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

async function readBoundedFile(filePath: string, maxBytes: number): Promise<Buffer | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, "r");
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > maxBytes) return null;
    const buffer = Buffer.allocUnsafe(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset === 0 || offset > maxBytes) return null;
    return buffer.subarray(0, offset);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function isValidPng(bytes: Buffer): boolean {
  if (bytes.length < 24) return false;
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  if (bytes.readUInt32BE(8) !== PNG_IHDR_LENGTH) return false;
  if (bytes.toString("ascii", 12, 16) !== "IHDR") return false;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return (
    width > 0 &&
    height > 0 &&
    width <= MAX_PLUGIN_MANIFEST_ICON_DIMENSION &&
    height <= MAX_PLUGIN_MANIFEST_ICON_DIMENSION
  );
}
