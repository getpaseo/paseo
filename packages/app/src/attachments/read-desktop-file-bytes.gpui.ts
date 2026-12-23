import {
  createExpoAttachmentFileSystem,
  type AttachmentFileSystem,
} from "@/attachments/attachment-file-system";
import { assertWithinUploadLimit, type UploadLimit } from "@/attachments/upload-limit";
import { getFileNameFromPath, pathToFileUri } from "@/attachments/utils";

type DesktopByteReaderFileSystem = Pick<AttachmentFileSystem, "getInfo" | "readBytes">;

let defaultFileSystem: DesktopByteReaderFileSystem | null = null;

function getDefaultFileSystem(): DesktopByteReaderFileSystem {
  if (!defaultFileSystem) {
    defaultFileSystem = createExpoAttachmentFileSystem();
  }
  return defaultFileSystem;
}

/**
 * GPUI desktop implementation: reads local OS file paths directly through the GPUI
 * `expo-file-system` adapter (`@react-native-gpui/fs`) instead of Electron IPC.
 */
export async function readDesktopFileBytes(
  path: string,
  limit: UploadLimit | null,
  fileSystem: DesktopByteReaderFileSystem = getDefaultFileSystem(),
): Promise<Uint8Array> {
  const uri = pathToFileUri(path);
  const info = await fileSystem.getInfo(uri);
  if (!info.exists) {
    throw new Error(`File does not exist: ${path}`);
  }
  if (info.isDirectory) {
    throw new Error(`Cannot read directory as file: ${path}`);
  }
  const fileName = getFileNameFromPath(path) ?? path;
  if (typeof info.size === "number") {
    assertWithinUploadLimit(fileName, info.size, limit);
  }
  const bytes = await fileSystem.readBytes(uri);
  assertWithinUploadLimit(fileName, bytes.byteLength, limit);
  return bytes;
}
