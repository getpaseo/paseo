import { getFileExtension, getMimeTypeFromPath } from "@/attachments/file-types";
import {
  copyDesktopAttachmentFile,
  deleteDesktopAttachmentFile,
} from "@/desktop/attachments/desktop-file-commands";
import { readDesktopFileBase64 } from "@/desktop/attachments/desktop-preview-url";

export interface SelectedFile {
  fileName: string;
  mimeType: string;
  readBytes(): Promise<Uint8Array>;
}

export function selectedFileFromWebFile(file: File): SelectedFile {
  return {
    fileName: file.name,
    mimeType: file.type || getMimeTypeFromPath(file.name),
    readBytes: async () => new Uint8Array(await file.arrayBuffer()),
  };
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binaryString = atob(base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

export async function readDesktopFileBytes(path: string): Promise<Uint8Array> {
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
