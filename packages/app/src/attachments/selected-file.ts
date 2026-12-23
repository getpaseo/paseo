import { getMimeTypeFromPath } from "@/attachments/file-types";
import { assertWithinUploadLimit, type UploadLimit } from "@/attachments/upload-limit";
export { readDesktopFileBytes } from "@/attachments/read-desktop-file-bytes";

export interface SelectedFile {
  fileName: string;
  mimeType: string;
  /** Reads the file. One over `limit` is rejected before it is loaded into memory. */
  readBytes(limit: UploadLimit | null): Promise<Uint8Array>;
}

export function selectedFileFromWebFile(file: File): SelectedFile {
  return {
    fileName: file.name,
    mimeType: file.type || getMimeTypeFromPath(file.name),
    readBytes: async (limit) => {
      assertWithinUploadLimit(file.name, file.size, limit);
      return new Uint8Array(await file.arrayBuffer());
    },
  };
}
