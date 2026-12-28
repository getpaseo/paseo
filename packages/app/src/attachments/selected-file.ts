import { getMimeTypeFromPath } from "@/attachments/file-types";
import { readDesktopFileBytes } from "@/attachments/read-desktop-file-bytes";
import { getFileNameFromPath } from "@/attachments/utils";

export interface SelectedFile {
  fileName: string;
  mimeType: string;
  /** Readers that can size a file first reject one over `maxBytes` without reading it. */
  readBytes(maxBytes: number | null): Promise<Uint8Array>;
}

export function selectedFileFromWebFile(file: File): SelectedFile {
  return {
    fileName: file.name,
    mimeType: file.type || getMimeTypeFromPath(file.name),
    readBytes: async () => new Uint8Array(await file.arrayBuffer()),
  };
}

export function selectedFileFromDesktopPath(
  path: string,
  readBytes: typeof readDesktopFileBytes = readDesktopFileBytes,
): SelectedFile {
  return {
    fileName: getFileNameFromPath(path) ?? path,
    mimeType: getMimeTypeFromPath(path),
    readBytes: (maxBytes) => readBytes(path, maxBytes),
  };
}
