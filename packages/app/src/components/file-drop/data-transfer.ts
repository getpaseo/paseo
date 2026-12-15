import type { DroppedFileItem, DroppedFolderItem } from "./types";

/**
 * The files of an HTML drop, with folders told apart. Browsers list a dropped folder
 * among the files, and reading its bytes fails. Call this during the drop event:
 * the browser empties `items` once the handler returns.
 */
export function droppedItemsFromDataTransfer(
  dataTransfer: DataTransfer | null,
): Array<DroppedFileItem | DroppedFolderItem> {
  const items: Array<DroppedFileItem | DroppedFolderItem> = [];
  for (const item of Array.from(dataTransfer?.items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (!file) continue;
    const isFolder = item.webkitGetAsEntry()?.isDirectory === true;
    items.push({ kind: isFolder ? "web-folder" : "web-file", file });
  }
  return items;
}
