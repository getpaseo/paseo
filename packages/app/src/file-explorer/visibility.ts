import type { ExplorerEntry } from "@/stores/session-store";

export function isHiddenExplorerPath(path: string): boolean {
  return path
    .split("/")
    .some((segment) => segment !== "." && segment !== ".." && segment.startsWith("."));
}

export function isHiddenExplorerEntry(entry: ExplorerEntry): boolean {
  return entry.name.startsWith(".");
}

export function filterVisibleExplorerEntries(
  entries: readonly ExplorerEntry[],
  showHiddenFiles: boolean,
): readonly ExplorerEntry[] {
  if (showHiddenFiles) {
    return entries;
  }
  return entries.filter((entry) => !isHiddenExplorerEntry(entry));
}
