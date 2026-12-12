import type { ExplorerDirectory, ExplorerEntry } from "@/stores/session-store";
import type { SortOption } from "@/stores/panel-store/state";
import { DIRECTORY_LISTING_INVALIDATED, type DirectoryListingResult } from "./directory-listings";
import { filterVisibleExplorerEntries, isHiddenExplorerPath } from "./visibility";
import { parentExplorerPath } from "@/utils/explorer-paths";

export const MAX_AUTO_EXPANDED_DIRECTORY_DEPTH = 5;
const MAX_CACHED_DIRECTORY_ROWS = 2048;

export interface ExplorerTreeRow {
  entry: ExplorerEntry;
  depth: number;
}

const directoryRows = new WeakMap<
  ExplorerEntry[],
  { depth: number; sortOption: SortOption; showHiddenFiles: boolean; rows: DirectoryRows }
>();

interface DirectoryRows {
  entries: ExplorerEntry[];
  at(index: number): ExplorerTreeRow;
}

interface IndexExplorerTreeInput {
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

export interface IndexedExplorerRows {
  length: number;
  at(index: number): ExplorerTreeRow;
  indexOfPath(path: string): number;
}

interface RowRange {
  rows: DirectoryRows;
  start: number;
  end: number;
  offset: number;
}

function rowRangeAt(ranges: readonly RowRange[], index: number, key: "start" | "offset"): RowRange {
  let low = 0;
  let high = ranges.length;
  while (low + 1 < high) {
    const middle = (low + high) >>> 1;
    if (ranges[middle]![key] <= index) low = middle;
    else high = middle;
  }
  return ranges[low]!;
}

function findNameOrderedEntry(
  entries: readonly ExplorerEntry[],
  path: string,
  start: number,
  end: number,
  kind?: ExplorerEntry["kind"],
): number {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const kinds = kind ? [kind] : (["directory", "file"] as const);
  for (const expectedKind of kinds) {
    let low = start;
    let high = end;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      const entry = entries[middle]!;
      let order = entry.kind === "directory" ? -1 : 1;
      if (entry.kind === expectedKind) order = entry.name.localeCompare(name);
      if (order < 0) low = middle + 1;
      else high = middle;
    }
    for (let index = low; index < end; index++) {
      const entry = entries[index]!;
      if (entry.kind !== expectedKind || entry.name.localeCompare(name) !== 0) break;
      if (entry.path === path) return index;
    }
  }
  return -1;
}

const folderPositions = new WeakMap<DirectoryRows, ReadonlyMap<string, number>>();

function expandedChildPositions(
  rows: DirectoryRows,
  expandedPaths: ReadonlySet<string>,
  nameOrdered: boolean,
): number[] {
  if (
    rows.entries.length === 0 ||
    expandedPaths.size === 0 ||
    (expandedPaths.size === 1 && expandedPaths.has("."))
  )
    return [];
  let positions = folderPositions.get(rows);
  if (!positions && nameOrdered && expandedPaths.size <= 16) {
    const found: number[] = [];
    let complete = true;
    for (const path of expandedPaths) {
      if (path === ".") continue;
      const index = findNameOrderedEntry(rows.entries, path, 0, rows.entries.length, "directory");
      if (index >= 0) found.push(index);
      else {
        // A legacy listing can give the entry a path whose basename differs from its sort key.
        complete = false;
        break;
      }
    }
    if (complete) return found.sort((left, right) => left - right);
  }
  if (!positions) {
    const folders = new Map<string, number>();
    for (const [index, entry] of rows.entries.entries()) {
      if (entry.kind !== "directory") break;
      folders.set(entry.path, index);
    }
    folderPositions.set(rows, folders);
    positions = folders;
  }
  const expanded: number[] = [];
  if (positions.size <= expandedPaths.size) {
    for (const [path, position] of positions) {
      if (expandedPaths.has(path)) expanded.push(position);
    }
  } else {
    for (const path of expandedPaths) {
      const position = positions.get(path);
      if (position !== undefined) expanded.push(position);
    }
    expanded.sort((left, right) => left - right);
  }
  return expanded;
}

export function indexExplorerTree({
  directories,
  expandedPaths,
  sortOption,
  showHiddenFiles,
}: IndexExplorerTreeInput): IndexedExplorerRows {
  const ranges: RowRange[] = [];
  const rangesByDirectory = new Map<string, RowRange[]>();
  let length = 0;
  const root = directories.get(".");
  const pending = root ? [frame(root, 0)] : [];
  while (pending.length > 0) {
    const current = pending.at(-1)!;
    const position = current.expanded[current.cursor++];
    const end = position === undefined ? current.rows.entries.length : position + 1;
    if (current.start < end) {
      const range = {
        rows: current.rows,
        start: current.start,
        end,
        offset: length,
      };
      ranges.push(range);
      current.directoryRanges.push(range);
      length += end - current.start;
    }
    current.start = end;
    if (position === undefined) {
      pending.pop();
      continue;
    }
    const child = directories.get(current.rows.entries[position]!.path);
    if (child) pending.push(frame(child, current.depth + 1));
  }

  return {
    length,
    at(index) {
      const range = rowRangeAt(ranges, index, "offset");
      return range.rows.at(range.start + index - range.offset);
    },
    indexOfPath(path) {
      const hits = rangesByDirectory.get(parentExplorerPath(path));
      const entries = hits?.[0]?.rows.entries;
      if (entries && hits) {
        const index =
          sortOption === "name"
            ? findNameOrderedEntry(entries, path, 0, entries.length)
            : entries.findIndex((entry) => entry.path === path);
        if (index >= 0) {
          const range = rowRangeAt(hits, index, "start");
          return range.offset + index - range.start;
        }
      }
      for (const range of ranges) {
        for (let index = range.start; index < range.end; index++) {
          if (range.rows.entries[index]!.path === path) return range.offset + index - range.start;
        }
      }
      return -1;
    },
  };

  function frame(directory: ExplorerDirectory, depth: number) {
    const rows = rowsForDirectory(directory, depth, sortOption, showHiddenFiles);
    const directoryRanges: RowRange[] = [];
    if (!rangesByDirectory.has(directory.path))
      rangesByDirectory.set(directory.path, directoryRanges);
    return {
      rows,
      directoryRanges,
      depth,
      expanded: expandedChildPositions(rows, expandedPaths, sortOption === "name"),
      cursor: 0,
      start: 0,
    };
  }
}

export async function restoreExpandedDirectories({
  rootDirectory,
  persistedExpandedPaths,
  showHiddenFiles,
  requestDirectoryListing,
}: RestoreExpandedDirectoriesInput): Promise<RestoredExpandedPaths> {
  const restoredPaths = ["."];
  const restoredPathSet = new Set(restoredPaths);
  let parentDirectories = [rootDirectory];

  for (let depth = 1; depth <= MAX_AUTO_EXPANDED_DIRECTORY_DEPTH; depth += 1) {
    const pathsToRequest: string[] = [];
    for (const directory of parentDirectories) {
      const entries = filterVisibleExplorerEntries(directory.entries, showHiddenFiles);
      for (const entry of entries) {
        const isPersistedExpandedDirectory =
          entry.kind === "directory" && persistedExpandedPaths.has(entry.path);
        if (isPersistedExpandedDirectory && !restoredPathSet.has(entry.path)) {
          pathsToRequest.push(entry.path);
          restoredPathSet.add(entry.path);
        }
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
): DirectoryRows {
  const cached = directoryRows.get(directory.entries);
  if (
    cached?.depth === depth &&
    cached.sortOption === sortOption &&
    cached.showHiddenFiles === showHiddenFiles
  ) {
    return cached.rows;
  }
  const visibleEntries = filterVisibleExplorerEntries(directory.entries, showHiddenFiles);
  const entries = sortExplorerEntries(visibleEntries, sortOption);
  const visibleRows = new Map<number, ExplorerTreeRow>();
  const rows: DirectoryRows = {
    entries,
    at(index) {
      let row = visibleRows.get(index);
      if (!row) {
        row = { entry: entries[index]!, depth };
        if (visibleRows.size === MAX_CACHED_DIRECTORY_ROWS) {
          visibleRows.delete(visibleRows.keys().next().value!);
        }
        visibleRows.set(index, row);
      }
      return row;
    },
  };
  directoryRows.set(directory.entries, { depth, sortOption, showHiddenFiles, rows });
  return rows;
}

function sortExplorerEntries(entries: ExplorerEntry[], sortOption: SortOption): ExplorerEntry[] {
  if (sortOption === "modified") {
    const dated = entries.map((entry) => ({ entry, modifiedAt: Date.parse(entry.modifiedAt) }));
    dated.sort((left, right) => {
      if (left.entry.kind !== right.entry.kind) {
        return left.entry.kind === "directory" ? -1 : 1;
      }
      return right.modifiedAt - left.modifiedAt;
    });
    return dated.map(({ entry }) => entry);
  }
  const sorted = [...entries];
  sorted.sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === "directory" ? -1 : 1;
    }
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
  for (const path of paths) {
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
  expandPaths,
  showHiddenFiles,
}: {
  entryPath: string;
  requestDirectoryListing: (path: string) => Promise<DirectoryListingResult>;
  expandPaths: (paths: string[]) => void;
  showHiddenFiles: () => void;
}): Promise<boolean> {
  if (isHiddenExplorerPath(entryPath)) showHiddenFiles();
  const parentPath = parentExplorerPath(entryPath);
  let found = false;
  await revealExplorerDirectory({
    directoryPath: parentPath,
    expandPaths,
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
  invalidateDirectoryListings,
}: {
  hasWorkspaceScope: boolean;
  expandedPaths: Set<string>;
  showHiddenFiles: boolean;
  requestDirectoryListing: (
    path: string,
    opts?: { recordHistory?: boolean; setCurrentPath?: boolean },
  ) => Promise<DirectoryListingResult>;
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
  await Promise.all(
    directoryPaths.map((path) =>
      requestDirectoryListing(path, {
        recordHistory: false,
        setCurrentPath: false,
      }),
    ),
  );
  return null;
}
