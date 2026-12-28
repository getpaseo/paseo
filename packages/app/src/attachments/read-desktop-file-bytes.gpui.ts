import {
  createExpoAttachmentFileSystem,
  type AttachmentFileSystem,
} from "@/attachments/attachment-file-system";
import { assertUploadSize } from "@/attachments/upload-limit";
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
  maxBytes: number | null,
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
  if (typeof info.size === "number") {
    const fileName = getFileNameFromPath(path) ?? path;
    assertUploadSize({ fileName, size: info.size, maxBytes });
  }
  return await fileSystem.readBytes(uri);
}
