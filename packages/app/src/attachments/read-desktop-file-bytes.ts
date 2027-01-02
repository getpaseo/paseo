import { getFileExtension } from "@/attachments/file-types";
import {
  copyDesktopAttachmentFile,
  deleteDesktopAttachmentFile,
} from "@/desktop/attachments/desktop-file-commands";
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
  // Electron reads through IPC without sizing the file; the uploader checks the bytes.
  _maxBytes: number | null,
): Promise<Uint8Array> {
  const { path: managedPath } = await copyDesktopAttachmentFile({
    attachmentId: crypto.randomUUID(),
    sourcePath: path,
    extension: getFileExtension(path) || null,
  });
  try {
    return base64ToUint8Array(await readDesktopFileBase64(managedPath));
  } finally {
    // The copy only exists for this read. Failing to remove it must not fail the read;
    // attachment garbage collection removes whatever is left.
    await deleteDesktopAttachmentFile({ path: managedPath }).catch(() => undefined);
  }
}
