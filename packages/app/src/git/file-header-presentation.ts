const compactFormatter = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});

export const DIFF_FILE_HEADER_HEIGHT = 30;
export const DIFF_FILE_HEADER_CONTENT_HEIGHT = 28;
export const DIFF_FILE_HEADER_LEFT = 12;
export const DIFF_FILE_HEADER_RIGHT = 8;
export const DIFF_FILE_HEADER_ICON_SIZE = 14;
export const DIFF_FILE_HEADER_TEXT_GAP = 4;

export function allocateDiffHeaderTextWidths(input: {
  available: number;
  nameWidth: number;
  directoryWidth: number;
}): { name: number; directory: number } {
  const available = Math.max(0, input.available);
  const nameWidth = Math.max(0, input.nameWidth);
  const directoryWidth = Math.max(0, input.directoryWidth);
  if (nameWidth >= available || directoryWidth === 0) {
    return { name: Math.min(nameWidth, available), directory: 0 };
  }
  const directoryAvailable = Math.max(0, available - nameWidth - DIFF_FILE_HEADER_TEXT_GAP);
  return { name: nameWidth, directory: Math.min(directoryWidth, directoryAvailable) };
}

export function formatDiffCount(value: number): string {
  return compactFormatter.format(value).toLowerCase();
}

export function fileNameForPath(path: string): string {
  return path.split("/").pop() ?? path;
}

export function directorySuffix(path: string): string {
  return path.includes("/") ? ` ${path.slice(0, path.lastIndexOf("/"))}` : "";
}

export function diffFileChangeKind(file: {
  isNew: boolean;
  isDeleted: boolean;
  oldPath?: string;
}): "added" | "deleted" | "renamed" | "modified" {
  if (file.isNew) return "added";
  if (file.isDeleted) return "deleted";
  if (file.oldPath) return "renamed";
  return "modified";
}

function fileDirectory(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

export function diffFileOldPathLabel(file: {
  isNew: boolean;
  isDeleted: boolean;
  oldPath?: string;
  path: string;
}): string | null {
  if (diffFileChangeKind(file) !== "renamed" || !file.oldPath) return null;
  const oldDirectory = fileDirectory(file.oldPath);
  const targetDirectory = fileDirectory(file.path);
  if (!targetDirectory || targetDirectory === oldDirectory) return `← ${file.oldPath}`;
  return `${targetDirectory} ← ${file.oldPath}`;
}
