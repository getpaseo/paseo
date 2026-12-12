import {
  getMimeTypeFromPath,
  isRasterImageFile,
  isRasterImagePath,
} from "@/attachments/file-types";
import {
  readDesktopFileBytes,
  selectedFileFromWebFile,
  type SelectedFile,
} from "@/attachments/selected-file";
import { getClientFilePath } from "@/components/file-drop/client-file-path";
import type { DroppedItem } from "@/components/file-drop/types";
import type { DesktopHostBridge } from "@/desktop/host";

interface DroppedAttachmentsRuntime {
  readDesktopFileBytes(path: string): Promise<Uint8Array>;
}

const defaultRuntime: DroppedAttachmentsRuntime = {
  readDesktopFileBytes,
};

function fileNameFromPath(path: string): string {
  const segments = path.split(/[/\\]/);
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index];
    if (segment) {
      return segment;
    }
  }
  return path;
}

export function droppedItemsToSelectedFiles(
  items: DroppedItem[],
  runtime: DroppedAttachmentsRuntime = defaultRuntime,
): SelectedFile[] {
  const files: SelectedFile[] = [];

  for (const item of items) {
    if (item.kind === "web-folder") {
      continue;
    }
    if (item.kind === "web-file") {
      if (isRasterImageFile(item.file)) {
        continue;
      }
      files.push(selectedFileFromWebFile(item.file));
      continue;
    }

    if (isRasterImagePath(item.path)) {
      continue;
    }
    const path = item.path;
    files.push({
      fileName: fileNameFromPath(path),
      mimeType: getMimeTypeFromPath(path),
      readBytes: () => runtime.readDesktopFileBytes(path),
    });
  }

  return files;
}

function formatFolderPath(path: string): string {
  return /\s/.test(path) ? `"${path}"` : path;
}

/**
 * A folder can't be uploaded, so the composer names it by its path instead. Only a host on
 * the client's own machine can open that path; anywhere else the folder is refused.
 */
export function resolveDroppedFolders(
  items: DroppedItem[],
  input: { hostIsLocal: boolean; bridge: DesktopHostBridge | null },
): { text: string; refused: number } {
  const paths: string[] = [];
  let refused = 0;
  for (const item of items) {
    if (item.kind !== "web-folder") {
      continue;
    }
    const path = input.hostIsLocal ? getClientFilePath(item.file, input.bridge) : null;
    if (path) {
      paths.push(formatFolderPath(path));
    } else {
      refused += 1;
    }
  }
  return { text: paths.join(" "), refused };
}
