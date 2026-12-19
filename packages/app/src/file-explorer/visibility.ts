import type { ExplorerEntry } from "@/stores/session-store";

// A hidden component starts with a dot, except for "." and "..".
const HIDDEN_EXPLORER_COMPONENT = /(?:^|\/)\.(?:[^./]|\.[^/])/;

export function isHiddenExplorerPath(path: string): boolean {
  return HIDDEN_EXPLORER_COMPONENT.test(path);
}

export function filterVisibleExplorerEntries(
  entries: ExplorerEntry[],
  showHiddenFiles: boolean,
): ExplorerEntry[] {
  if (showHiddenFiles) {
    return entries;
  }
  return entries.filter((entry) => !entry.name.startsWith("."));
}
