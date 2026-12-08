import type { AgentFileExplorerState, ExplorerDirectory } from "@/stores/session-store";

export const DIRECTORY_LISTING_INVALIDATED = Symbol("directory-listing-invalidated");
export type DirectoryListingResult =
  | ExplorerDirectory
  | null
  | typeof DIRECTORY_LISTING_INVALIDATED;

const REFRESH_CONCURRENCY = 8;

type UpdateExplorerState = (
  update: (state: AgentFileExplorerState) => AgentFileExplorerState,
) => AgentFileExplorerState | null;

export async function reloadExplorerDirectoryBatch({
  paths,
  getState,
  updateState,
  listDirectory,
  fallbackError,
}: {
  paths: readonly string[];
  getState: () => AgentFileExplorerState | undefined;
  updateState: UpdateExplorerState;
  listDirectory: (path: string) => Promise<ExplorerDirectory>;
  fallbackError: string;
}): Promise<void> {
  const initial = getState();
  if (!initial || paths.length === 0) return;
  const generation = initial.listingGeneration;
  const loaded = new Map<string, ExplorerDirectory>();
  let lastError: string | null = null;
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(REFRESH_CONCURRENCY, paths.length) }, load));
  if (getState()?.listingGeneration !== generation) return;
  updateState((state) => {
    if (state.listingGeneration !== generation) return state;
    let directories = state.directories;
    for (const [path, listing] of loaded) {
      if (state.directories.get(path) === initial.directories.get(path)) {
        if (directories === state.directories) directories = new Map(directories);
        directories.set(path, listing);
      }
    }
    return { ...state, directories, lastError };
  });

  async function load() {
    while (next < paths.length && getState()?.listingGeneration === generation) {
      const path = paths[next++]!;
      try {
        const listing = await listDirectory(path);
        loaded.set(listing.path, listing);
        lastError = null;
      } catch (error) {
        lastError = error instanceof Error ? error.message : fallbackError;
      }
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
  const initial = updateState((state) => ({
    ...state,
    isLoading: true,
    lastError: null,
    pendingRequest: { path, mode: "list" },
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
    const directory = await listDirectory();
    let accepted = false;
    updateState((state) => {
      if (state.listingGeneration !== generation) return state;
      accepted = true;
      const directories = new Map(state.directories);
      directories.set(directory.path, directory);
      return { ...state, directories, isLoading: false, lastError: null, pendingRequest: null };
    });
    return accepted ? directory : DIRECTORY_LISTING_INVALIDATED;
  } catch (error) {
    let invalidated = false;
    updateState((state) => {
      if (state.listingGeneration !== generation) {
        invalidated = true;
        return state;
      }
      return {
        ...state,
        isLoading: false,
        lastError: error instanceof Error ? error.message : fallbackError,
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
  const retained = new Set(retainedPaths);
  updateState((state) => ({
    ...state,
    listingGeneration: state.listingGeneration + 1,
    directories: new Map([...state.directories].filter(([path]) => retained.has(path))),
    isLoading: false,
    pendingRequest: null,
    lastError: null,
  }));
}
