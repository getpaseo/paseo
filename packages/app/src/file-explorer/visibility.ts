import type { ExplorerEntry } from "@/stores/session-store";

// A hidden component starts with a dot, except for "." and "..".
const HIDDEN_EXPLORER_COMPONENT = /(?:^|\/)\.(?:[^./]|\.[^/])/;

export function isHiddenExplorerPath(path: string): boolean {
  return HIDDEN_EXPLORER_COMPONENT.test(path);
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
