import { shallow } from "zustand/shallow";
import type { AgentFileExplorerState, ExplorerDirectory } from "@/stores/session-store";

export const DIRECTORY_LISTING_INVALIDATED = Symbol("directory-listing-invalidated");
export type DirectoryListingResult =
  | ExplorerDirectory
  | null
  | typeof DIRECTORY_LISTING_INVALIDATED;

const REFRESH_CONCURRENCY = 8;
const REFRESH_PUBLISH_INTERVAL_MS = 16;

type UpdateExplorerState = (
  update: (state: AgentFileExplorerState) => AgentFileExplorerState,
) => AgentFileExplorerState | null;

function reuseUnchangedEntries(
  previous: ExplorerDirectory | undefined,
  listing: ExplorerDirectory,
): ExplorerDirectory {
  if (previous === listing) return listing;
  if (
    !previous ||
    previous.path !== listing.path ||
    previous.entries.length !== listing.entries.length
  )
    return listing;
  const unchanged = listing.entries.every((entry, index) =>
    shallow(entry, previous.entries[index]),
  );
  if (!unchanged) return listing;
  return { ...listing, entries: previous.entries };
}

export async function reloadExplorerDirectoryBatch({
  paths,
  getState,
  updateState,
  listDirectory,
  onMissingDirectories,
  fallbackError,
}: {
  paths: readonly string[];
  getState: () => AgentFileExplorerState | undefined;
  updateState: UpdateExplorerState;
  listDirectory: (path: string) => Promise<ExplorerDirectory>;
  onMissingDirectories: (paths: ReadonlySet<string>) => void;
  fallbackError: string;
}): Promise<void> {
  const initial = getState();
  if (!initial || paths.length === 0) return;
  const generation = initial.listingGeneration;
  const initialDirectories = initial.directories;
  const loaded = new Map<string, ExplorerDirectory | null>();
  let pendingError: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(REFRESH_CONCURRENCY, paths.length) }, load));
  publish();

  function publish() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (loaded.size === 0 && pendingError === null) return;
    if (getState()?.listingGeneration !== generation) return;
    const missing = new Set<string>();
    updateState((state) => {
      if (state.listingGeneration !== generation) return state;
      let directories = state.directories;
      for (const [path, listing] of loaded) {
        const previous = initialDirectories.get(path);
        if (state.directories.get(path) === previous) {
          if (directories === state.directories) directories = new Map(directories);
          if (listing === null) {
            directories.delete(path);
            missing.add(path);
          } else {
            directories.set(path, reuseUnchangedEntries(previous, listing));
          }
        }
      }
      return { ...state, directories, lastError: state.lastError ?? pendingError };
    });
    if (missing.size > 0) onMissingDirectories(missing);
    loaded.clear();
    pendingError = null;
  }

  async function load() {
    while (next < paths.length && getState()?.listingGeneration === generation) {
      const path = paths[next++]!;
      try {
        const listing = await listDirectory(path);
        loaded.set(listing.path, listing);
      } catch (error) {
        // The daemon sends listing errors as text. Expanded folders can disappear between refreshes.
        if (path !== "." && error instanceof Error && error.message.startsWith("ENOENT:")) {
          loaded.set(path, null);
        } else {
          pendingError ??= error instanceof Error ? error.message : fallbackError;
        }
      }
      if (getState()?.listingGeneration !== generation) return;
      timer ??= setTimeout(publish, REFRESH_PUBLISH_INTERVAL_MS);
    }
  }
}

function pushHistory(history: string[], path: string): string[] {
  const normalizedHistory = history.length === 0 ? ["."] : history;
  return normalizedHistory.at(-1) === path ? normalizedHistory : [...normalizedHistory, path];
}

export async function loadExplorerDirectory({
  path,
  options,
  updateState,
  listDirectory,
  fallbackError,
}: {
  path: string;
  options?: { recordHistory?: boolean; setCurrentPath?: boolean };
  updateState: UpdateExplorerState;
  listDirectory: () => Promise<ExplorerDirectory>;
  fallbackError: string;
}): Promise<DirectoryListingResult> {
  const shouldSetCurrentPath = options?.setCurrentPath ?? true;
  const shouldRecordHistory = options?.recordHistory ?? shouldSetCurrentPath;
  const request = { path, mode: "list" } as const;
  const initial = updateState((state) => ({
    ...state,
    isLoading: true,
    lastError: null,
    pendingRequest: request,
    ...(shouldSetCurrentPath
      ? {
          currentPath: path,
          history: shouldRecordHistory ? pushHistory(state.history, path) : state.history,
          lastVisitedPath: path,
        }
      : {}),
  }));
  if (!initial) return null;
  const generation = initial.listingGeneration;
  try {
    let directory = await listDirectory();
    let accepted = false;
    updateState((state) => {
      if (state.listingGeneration !== generation) return state;
      accepted = true;
      directory = reuseUnchangedEntries(state.directories.get(directory.path), directory);
      const directories = new Map(state.directories);
      directories.set(directory.path, directory);
      if (state.pendingRequest !== request) return { ...state, directories };
      return { ...state, directories, isLoading: false, pendingRequest: null };
    });
    return accepted ? directory : DIRECTORY_LISTING_INVALIDATED;
  } catch (error) {
    let invalidated = false;
    updateState((state) => {
      if (state.listingGeneration !== generation) {
        invalidated = true;
        return state;
      }
      const lastError = error instanceof Error ? error.message : fallbackError;
      if (state.pendingRequest !== request) {
        // Another expansion owns the spinner, but an uncached failure would look empty.
        if (
          state.directories.has(path) ||
          state.pendingRequest?.path === path ||
          state.lastError !== null
        )
          return state;
        return { ...state, lastError };
      }
      return {
        ...state,
        isLoading: false,
        lastError,
        pendingRequest: null,
      };
    });
    return invalidated ? DIRECTORY_LISTING_INVALIDATED : null;
  }
}

/** Refresh invalidates earlier replies as well as listings of collapsed folders. */
export function invalidateExplorerDirectoryListings(
  updateState: UpdateExplorerState,
  retainedPaths: readonly string[],
): void {
  updateState((state) => {
    const directories = new Map<string, ExplorerDirectory>();
    for (const path of retainedPaths) {
      const listing = state.directories.get(path);
      if (listing) directories.set(path, listing);
    }
    return {
      ...state,
      listingGeneration: state.listingGeneration + 1,
      directories,
      isLoading: false,
      pendingRequest: null,
      lastError: null,
    };
  });
}
