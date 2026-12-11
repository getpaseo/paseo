/** One workspace's file tree state, driven from inside and outside React. */
import {
  loadExplorerDirectory,
  reloadExplorerDirectoryBatch,
  type DirectoryListingResult,
} from "@/file-explorer/directory-listings";
import { clearFileFilter } from "@/file-explorer/filter";
import { useExplorerRevealStore } from "@/file-explorer/reveal-request";
import { revealExplorerEntry } from "@/file-explorer/tree";
import { i18n } from "@/i18n/i18next";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore, type AgentFileExplorerState } from "@/stores/session-store";

export interface FileExplorerWorkspaceScope {
  workspaceId?: string | null;
  workspaceRoot?: string | null;
}

/** The tree being driven: its host, its state key, and the directory it lists. */
export interface WorkspaceFileTree {
  serverId: string;
  stateKey: string;
  workspaceRoot: string | null;
}

function createExplorerState(): AgentFileExplorerState {
  return {
    listingGeneration: 0,
    directories: new Map(),
    isLoading: false,
    lastError: null,
    pendingRequest: null,
    currentPath: ".",
    history: ["."],
    lastVisitedPath: ".",
    selectedEntryPath: null,
  };
}

export function normalizeWorkspaceValue(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function buildWorkspaceExplorerStateKey(scope: FileExplorerWorkspaceScope): string | null {
  const normalizedWorkspaceId = normalizeWorkspaceValue(scope.workspaceId);
  if (normalizedWorkspaceId) {
    return `workspace:${normalizedWorkspaceId}`;
  }
  const normalizedWorkspaceRoot = normalizeWorkspaceValue(scope.workspaceRoot);
  if (!normalizedWorkspaceRoot) {
    return null;
  }
  return `root:${normalizedWorkspaceRoot}`;
}

export function updateWorkspaceExplorerState(
  tree: Pick<WorkspaceFileTree, "serverId" | "stateKey">,
  updater: (prev: AgentFileExplorerState) => AgentFileExplorerState,
): AgentFileExplorerState | null {
  let updated: AgentFileExplorerState | null = null;
  useSessionStore.getState().setFileExplorer(tree.serverId, (prev) => {
    const next = new Map(prev);
    const current = next.get(tree.stateKey) ?? createExplorerState();
    updated = updater(current);
    next.set(tree.stateKey, updated);
    return next;
  });
  return updated;
}

export function listWorkspaceExplorerDirectory(
  tree: WorkspaceFileTree,
  path: string,
  options?: { recordHistory?: boolean; setCurrentPath?: boolean },
): Promise<DirectoryListingResult> {
  const normalizedPath = path && path.length > 0 ? path : ".";
  return loadExplorerDirectory({
    path: normalizedPath,
    options,
    updateState: (updater) => updateWorkspaceExplorerState(tree, updater),
    fallbackError: i18n.t("workspace.fileExplorer.errors.failedToListDirectory"),
    listDirectory: () => fetchWorkspaceDirectory(tree, normalizedPath),
  });
}

async function fetchWorkspaceDirectory(tree: WorkspaceFileTree, path: string) {
  if (!tree.workspaceRoot) {
    throw new Error(i18n.t("workspace.fileExplorer.states.unavailable"));
  }
  const client = useSessionStore.getState().sessions[tree.serverId]?.client;
  if (!client) throw new Error(i18n.t("workspace.terminal.hostDisconnected"));
  return client.listDirectory(tree.workspaceRoot, path);
}

export function reloadWorkspaceExplorerDirectoryBatch(
  tree: WorkspaceFileTree,
  paths: readonly string[],
): Promise<void> {
  return reloadExplorerDirectoryBatch({
    paths,
    getState: () =>
      useSessionStore.getState().sessions[tree.serverId]?.fileExplorer.get(tree.stateKey),
    updateState: (updater) => updateWorkspaceExplorerState(tree, updater),
    listDirectory: (path) => fetchWorkspaceDirectory(tree, path),
    fallbackError: i18n.t("workspace.fileExplorer.errors.failedToListDirectory"),
  });
}

export function showWorkspaceExplorerHiddenFiles(): void {
  const panel = usePanelStore.getState();
  if (!panel.explorerShowHiddenFiles) panel.toggleExplorerShowHiddenFiles();
}

export function expandWorkspaceExplorerPaths(stateKey: string, paths: string[]): void {
  usePanelStore
    .getState()
    .setExpandedPathsForWorkspace(stateKey, (current) =>
      Array.from(new Set([...current, ...paths])),
    );
}

/** Selects an entry the tree has expanded to, and asks the tree to scroll to it. */
export function showWorkspaceExplorerEntry(
  tree: Pick<WorkspaceFileTree, "serverId" | "stateKey">,
  entryPath: string,
): void {
  updateWorkspaceExplorerState(tree, (state) => ({ ...state, selectedEntryPath: entryPath }));
  useExplorerRevealStore.getState().request(tree.stateKey, entryPath);
}

/** Expands to an entry, selects it, and asks the tree to scroll to it. */
export async function revealWorkspaceExplorerEntry(
  tree: WorkspaceFileTree,
  entryPath: string,
): Promise<boolean> {
  const found = await revealExplorerEntry({
    entryPath,
    requestDirectoryListing: (path) =>
      listWorkspaceExplorerDirectory(tree, path, { recordHistory: false, setCurrentPath: false }),
    showHiddenFiles: showWorkspaceExplorerHiddenFiles,
    expandPaths: (paths) => expandWorkspaceExplorerPaths(tree.stateKey, paths),
  });
  if (found) {
    clearFileFilter(tree.stateKey);
    showWorkspaceExplorerEntry(tree, entryPath);
  }
  return found;
}
