import type { ExplorerDirectory, ExplorerEntry } from "@/stores/session-store";
import type { SortOption } from "@/stores/panel-store/state";
import { DIRECTORY_LISTING_INVALIDATED, type DirectoryListingResult } from "./directory-listings";
import {
  filterVisibleExplorerEntries,
  isHiddenExplorerEntry,
  isHiddenExplorerPath,
} from "./visibility";
import { parentExplorerPath } from "@/utils/explorer-paths";

export const MAX_AUTO_EXPANDED_DIRECTORY_DEPTH = 5;

export interface ExplorerTreeRow {
  readonly entry: ExplorerEntry;
  readonly depth: number;
}

const directoryRows = new WeakMap<
  readonly ExplorerEntry[],
  { depth: number; sortOption: SortOption; showHiddenFiles: boolean; rows: ExplorerTreeRow[] }
>();

interface FlattenExplorerTreeInput {
  directories: ReadonlyMap<string, ExplorerDirectory>;
  expandedPaths: ReadonlySet<string>;
  sortOption: SortOption;
  showHiddenFiles: boolean;
}

type RestoredExpandedPaths = string[] | typeof DIRECTORY_LISTING_INVALIDATED;

interface RestoreExpandedDirectoriesInput {
  rootDirectory: ExplorerDirectory;
  persistedExpandedPaths: ReadonlySet<string>;
  showHiddenFiles: boolean;
  requestDirectoryListing: (path: string) => Promise<DirectoryListingResult>;
}

interface ShowHiddenFilesAndRestoreExpandedDirectoriesInput extends Omit<
  RestoreExpandedDirectoriesInput,
  "showHiddenFiles"
> {
  showHiddenFiles: () => void;
}

interface ReconcileRestoredExpandedPathsInput {
  persistedExpandedPaths: ReadonlySet<string>;
  currentExpandedPaths: ReadonlySet<string>;
  restoredExpandedPaths: RestoredExpandedPaths;
}

interface SetExpandedDirectoryPathInput {
  currentExpandedPaths: readonly string[];
  directoryPath: string;
  expanded: boolean;
}

export function flattenExplorerTree({
  directories,
  expandedPaths,
  sortOption,
  showHiddenFiles,
}: FlattenExplorerTreeInput): ExplorerTreeRow[] {
  const root = directories.get(".");
  if (!root) {
    return [];
  }

  const rows: ExplorerTreeRow[] = [];
  const pending = [{ rows: rowsForDirectory(root, 0, sortOption, showHiddenFiles), index: 0 }];

  while (pending.length > 0) {
    const current = pending[pending.length - 1]!;
    if (current.index === current.rows.length) {
      pending.pop();
      continue;
    }
    const row = current.rows[current.index++]!;
    rows.push(row);

    const entry = row.entry;
    if (entry.kind !== "directory" || !expandedPaths.has(entry.path)) {
      continue;
    }
    const childDirectory = directories.get(entry.path);
    if (!childDirectory) {
      continue;
    }
    pending.push({
      rows: rowsForDirectory(childDirectory, row.depth + 1, sortOption, showHiddenFiles),
      index: 0,
    });
  }

  return rows;
}

export async function restoreExpandedDirectories({
  rootDirectory,
  persistedExpandedPaths,
  showHiddenFiles,
  requestDirectoryListing,
}: RestoreExpandedDirectoriesInput): Promise<RestoredExpandedPaths> {
  const restoredPaths = ["."];
  let remaining = persistedExpandedPaths.size - Number(persistedExpandedPaths.has("."));
  if (remaining === 0) return restoredPaths;
  const restoredPathSet = new Set(restoredPaths);
  let parentDirectories = [rootDirectory];

  for (let depth = 1; remaining > 0 && depth <= MAX_AUTO_EXPANDED_DIRECTORY_DEPTH; depth += 1) {
    const pathsToRequest: string[] = [];
    scanParents: for (const directory of parentDirectories) {
      for (const entry of directory.entries) {
        const isPersistedExpandedDirectory =
          entry.kind === "directory" &&
          persistedExpandedPaths.has(entry.path) &&
          (showHiddenFiles || !isHiddenExplorerEntry(entry));
        if (!isPersistedExpandedDirectory || restoredPathSet.has(entry.path)) continue;
        pathsToRequest.push(entry.path);
        restoredPathSet.add(entry.path);
        remaining -= 1;
        if (remaining === 0) break scanParents;
      }
    }
    if (pathsToRequest.length === 0) {
      break;
    }

    const requestedDirectories = await Promise.all(
      pathsToRequest.map((path) => requestDirectoryListing(path)),
    );
    if (requestedDirectories.includes(DIRECTORY_LISTING_INVALIDATED))
      return DIRECTORY_LISTING_INVALIDATED;
    parentDirectories = [];
    for (const directory of requestedDirectories) {
      if (!directory || directory === DIRECTORY_LISTING_INVALIDATED) {
        continue;
      }
      restoredPaths.push(directory.path);
      parentDirectories.push(directory);
    }
  }

  return restoredPaths;
}

export function showHiddenFilesAndRestoreExpandedDirectories({
  rootDirectory,
  persistedExpandedPaths,
  showHiddenFiles,
  requestDirectoryListing,
}: ShowHiddenFilesAndRestoreExpandedDirectoriesInput): Promise<RestoredExpandedPaths> {
  showHiddenFiles();
  return restoreExpandedDirectories({
    rootDirectory,
    persistedExpandedPaths,
    showHiddenFiles: true,
    requestDirectoryListing,
  });
}

export function reconcileRestoredExpandedPaths({
  persistedExpandedPaths,
  currentExpandedPaths,
  restoredExpandedPaths,
}: ReconcileRestoredExpandedPathsInput): string[] {
  if (restoredExpandedPaths === DIRECTORY_LISTING_INVALIDATED)
    return Array.from(currentExpandedPaths);
  const reconciledPaths = new Set(restoredExpandedPaths);

  for (const path of persistedExpandedPaths) {
    if (!currentExpandedPaths.has(path)) {
      reconciledPaths.delete(path);
    }
  }
  for (const path of currentExpandedPaths) {
    if (!persistedExpandedPaths.has(path)) {
      reconciledPaths.add(path);
    }
  }

  return Array.from(reconciledPaths);
}

export function setExpandedDirectoryPath({
  currentExpandedPaths,
  directoryPath,
  expanded,
}: SetExpandedDirectoryPathInput): string[] {
  const nextPaths = new Set(currentExpandedPaths);
  if (expanded) {
    nextPaths.add(directoryPath);
  } else {
    nextPaths.delete(directoryPath);
  }
  return Array.from(nextPaths);
}

function rowsForDirectory(
  directory: ExplorerDirectory,
  depth: number,
  sortOption: SortOption,
  showHiddenFiles: boolean,
): ExplorerTreeRow[] {
  const cached = directoryRows.get(directory.entries);
  if (
    cached?.depth === depth &&
    cached.sortOption === sortOption &&
    cached.showHiddenFiles === showHiddenFiles
  ) {
    return cached.rows;
  }
  const visibleEntries = filterVisibleExplorerEntries(directory.entries, showHiddenFiles);
  const sortedEntries = sortExplorerEntries(visibleEntries, sortOption);
  const rows = sortedEntries.map((entry) => ({ entry, depth }));
  directoryRows.set(directory.entries, { depth, sortOption, showHiddenFiles, rows });
  return rows;
}

function compareEntryKinds(a: ExplorerEntry, b: ExplorerEntry): number {
  if (a.kind === b.kind) return 0;
  return a.kind === "directory" ? -1 : 1;
}

function sortExplorerEntries(
  entries: readonly ExplorerEntry[],
  sortOption: SortOption,
): ExplorerEntry[] {
  if (sortOption === "modified") {
    const dated = entries.map((entry) => ({ entry, modifiedAt: Date.parse(entry.modifiedAt) }));
    dated.sort((left, right) => {
      return compareEntryKinds(left.entry, right.entry) || right.modifiedAt - left.modifiedAt;
    });
    return dated.map(({ entry }) => entry);
  }
  const sorted = [...entries];
  sorted.sort((a, b) => {
    const kindOrder = compareEntryKinds(a, b);
    if (kindOrder) return kindOrder;
    switch (sortOption) {
      case "name":
        return a.name.localeCompare(b.name);
      case "size":
        return b.size - a.size;
    }
  });
  return sorted;
}

/**
 * Load and expand the path to a directory selected outside the tree, the directory included.
 * Resolves false when one of those listings cannot be loaded.
 */
export async function revealExplorerDirectory(input: {
  directoryPath: string;
  requestDirectoryListing: (path: string) => Promise<DirectoryListingResult>;
  getCachedDirectory?: (path: string) => ExplorerDirectory | undefined;
  expandPaths: (paths: string[]) => void;
  showHiddenFiles: () => void;
}): Promise<boolean> {
  if (isHiddenExplorerPath(input.directoryPath)) input.showHiddenFiles();
  const paths = ["."];
  if (input.directoryPath !== ".") {
    const segments = input.directoryPath.split("/").filter(Boolean);
    for (let length = 1; length <= segments.length; length += 1) {
      paths.push(segments.slice(0, length).join("/"));
    }
  }
  for (const [index, path] of paths.entries()) {
    const childPath = paths[index + 1];
    if (
      childPath &&
      input
        .getCachedDirectory?.(path)
        ?.entries.some((entry) => entry.kind === "directory" && entry.path === childPath)
    ) {
      continue;
    }
    const directory = await input.requestDirectoryListing(path);
    if (!directory || directory === DIRECTORY_LISTING_INVALIDATED) return false;
  }
  input.expandPaths(paths);
  return true;
}

/**
 * Load and expand the ancestors of an entry selected outside the tree. Resolves false when the
 * entry is not in its parent's listing.
 */
export async function revealExplorerEntry({
  entryPath,
  requestDirectoryListing,
  getCachedDirectory,
  expandPaths,
  showHiddenFiles,
}: {
  entryPath: string;
  requestDirectoryListing: (path: string) => Promise<DirectoryListingResult>;
  getCachedDirectory?: (path: string) => ExplorerDirectory | undefined;
  expandPaths: (paths: string[]) => void;
  showHiddenFiles: () => void;
}): Promise<boolean> {
  if (isHiddenExplorerPath(entryPath)) showHiddenFiles();
  const parentPath = parentExplorerPath(entryPath);
  let found = false;
  await revealExplorerDirectory({
    directoryPath: parentPath,
    expandPaths,
    getCachedDirectory,
    showHiddenFiles,
    requestDirectoryListing: async (path) => {
      const directory = await requestDirectoryListing(path);
      if (path === parentPath && directory && directory !== DIRECTORY_LISTING_INVALIDATED) {
        found = directory.entries.some((entry) => entry.path === entryPath);
      }
      return directory;
    },
  });
  return found;
}

/**
 * Files Refresh: re-lists the expanded directories (and the root), and drops the cached
 * listing of every other directory. Expanding a directory only fetches when it has no
 * cached listing, so keeping a collapsed directory's old listing would show it as it was
 * before the refresh.
 */
export async function refreshExplorerDirectories({
  hasWorkspaceScope,
  expandedPaths,
  showHiddenFiles,
  requestDirectoryListing,
  reloadDirectoryBatch,
  invalidateDirectoryListings,
}: {
  hasWorkspaceScope: boolean;
  expandedPaths: Set<string>;
  showHiddenFiles: boolean;
  requestDirectoryListing: (
    path: string,
    opts?: { recordHistory?: boolean; setCurrentPath?: boolean },
  ) => Promise<DirectoryListingResult>;
  reloadDirectoryBatch: (paths: readonly string[]) => Promise<void>;
  invalidateDirectoryListings: (retainedPaths: readonly string[]) => void;
}): Promise<null> {
  if (!hasWorkspaceScope) {
    return null;
  }
  const directoryPaths = Array.from(expandedPaths).filter(
    (path) => showHiddenFiles || !isHiddenExplorerPath(path),
  );
  if (!directoryPaths.includes(".")) {
    directoryPaths.unshift(".");
  }
  invalidateDirectoryListings(directoryPaths);
  await Promise.all([
    requestDirectoryListing(".", { recordHistory: false, setCurrentPath: false }),
    reloadDirectoryBatch(directoryPaths.filter((path) => path !== ".")),
  ]);
  return null;
}
