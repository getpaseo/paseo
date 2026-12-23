import { isRasterImageFile, isRasterImagePath } from "@/attachments/file-types";
import { readDesktopFileBytes } from "@/attachments/read-desktop-file-bytes";
import {
  selectedFileFromDesktopPath,
  selectedFileFromWebFile,
  type SelectedFile,
} from "@/attachments/selected-file";
import type { DroppedItem } from "@/components/file-drop/types";

interface DroppedAttachmentsRuntime {
  readDesktopFileBytes(path: string, maxBytes: number | null): Promise<Uint8Array>;
}

const defaultRuntime: DroppedAttachmentsRuntime = {
  readDesktopFileBytes,
};

export function droppedItemsToSelectedFiles(
  items: DroppedItem[],
  runtime: DroppedAttachmentsRuntime = defaultRuntime,
): SelectedFile[] {
  const files: SelectedFile[] = [];

  for (const item of items) {
    if (item.kind === "web-file") {
      if (isRasterImageFile(item.file)) {
        continue;
      }
      files.push(selectedFileFromWebFile(item.file));
      continue;
    }

    if (item.isDirectory || isRasterImagePath(item.path)) {
      continue;
    }
    files.push(selectedFileFromDesktopPath(item.path, runtime.readDesktopFileBytes));
  }

  return files;
}
