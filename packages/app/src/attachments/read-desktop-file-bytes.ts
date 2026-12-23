import { getFileExtension } from "@/attachments/file-types";
import { assertWithinUploadLimit, type UploadLimit } from "@/attachments/upload-limit";
import { getFileNameFromPath } from "@/attachments/utils";
import { copyDesktopAttachmentFile } from "@/desktop/attachments/desktop-file-commands";
import { readDesktopFileBase64 } from "@/desktop/attachments/desktop-preview-url";

function base64ToUint8Array(base64: string): Uint8Array {
  const binaryString = atob(base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

export async function readDesktopFileBytes(
  path: string,
  limit: UploadLimit | null,
): Promise<Uint8Array> {
  const { path: managedPath, byteSize } = await copyDesktopAttachmentFile({
    attachmentId: crypto.randomUUID(),
    sourcePath: path,
    extension: getFileExtension(path) || null,
  });
  assertWithinUploadLimit(getFileNameFromPath(path) ?? path, byteSize, limit);
  const base64 = await readDesktopFileBase64(managedPath);
  return base64ToUint8Array(base64);
}
