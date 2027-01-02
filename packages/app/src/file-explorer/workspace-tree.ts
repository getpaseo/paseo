/** One workspace's file tree state, driven from inside and outside React. */
import {
  loadExplorerDirectory,
  reloadExplorerDirectoryBatch,
  type DirectoryListingResult,
} from "@/file-explorer/directory-listings";
import { clearFileFilter } from "@/file-explorer/filter";
import { useExplorerRevealStore } from "@/file-explorer/reveal-request";
import { revealExplorerDirectory, revealExplorerEntry } from "@/file-explorer/tree";
import { i18n } from "@/i18n/i18next";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore, type AgentFileExplorerState } from "@/stores/session-store";
import { selectWorkspace } from "@/stores/session-store-hooks/selectors";
import { openExplorerSidebarView } from "@/workspace-tabs/explorer-sidebar";
import { parentExplorerPath } from "@/utils/explorer-paths";
import { isAbsolutePath } from "@/utils/path";
import { isWorkspaceRootPath, resolveWorkspaceFilePaths } from "@/workspace/file-open";
import type { WorkspaceRef } from "@/workspace/ref";

/** The tree being driven: its workspace identity and the directory it lists. */
export interface WorkspaceFileTree {
  workspace: WorkspaceRef;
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

export function updateWorkspaceExplorerState(
  workspace: WorkspaceRef,
  updater: (prev: AgentFileExplorerState) => AgentFileExplorerState,
): AgentFileExplorerState | null {
  let updated: AgentFileExplorerState | null = null;
  useSessionStore.getState().setFileExplorer(workspace.serverId, (prev) => {
    const next = new Map(prev);
    const current = next.get(workspace.key) ?? createExplorerState();
    updated = updater(current);
    next.set(workspace.key, updated);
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
    updateState: (updater) => updateWorkspaceExplorerState(tree.workspace, updater),
    fallbackError: i18n.t("workspace.fileExplorer.errors.failedToListDirectory"),
    listDirectory: () => fetchWorkspaceDirectory(tree, normalizedPath),
  });
}

async function fetchWorkspaceDirectory(tree: WorkspaceFileTree, path: string) {
  const workspaceRoot = tree.workspaceRoot?.trim();
  if (!workspaceRoot) {
    throw new Error(i18n.t("workspace.fileExplorer.states.unavailable"));
  }
  const client = useSessionStore.getState().sessions[tree.workspace.serverId]?.client;
  if (!client) throw new Error(i18n.t("workspace.terminal.hostDisconnected"));
  const directory = await client.listDirectory(workspaceRoot, path);
  // COMPAT(explorerTrimmedNames): added in v0.22.5, remove after 2027-06-25 once daemon floor >= v0.22.2.
  // Older daemons trim names, so "\r" is listed as its parent and "..\r" as its grandparent. Such an
  // entry loops the tree, and deleting it deletes that folder.
  const childPrefix = directory.path === "." ? "" : `${directory.path}/`;
  return {
    ...directory,
    entries: directory.entries.filter(
      (entry) => entry.path !== "." && entry.path.startsWith(childPrefix),
    ),
  };
}

export function reloadWorkspaceExplorerDirectoryBatch(
  tree: WorkspaceFileTree,
  paths: readonly string[],
): Promise<void> {
  return reloadExplorerDirectoryBatch({
    paths,
    getState: () =>
      useSessionStore
        .getState()
        .sessions[tree.workspace.serverId]?.fileExplorer.get(tree.workspace.key),
    updateState: (updater) => updateWorkspaceExplorerState(tree.workspace, updater),
    listDirectory: (path) => fetchWorkspaceDirectory(tree, path),
    onMissingDirectories: (missing) => {
      usePanelStore.getState().setExpandedPathsForWorkspace(tree.workspace, (current) =>
        current.filter((path) => {
          for (let dir = path; dir !== "."; dir = parentExplorerPath(dir)) {
            if (missing.has(dir)) return false;
          }
          return true;
        }),
      );
    },
    fallbackError: i18n.t("workspace.fileExplorer.errors.failedToListDirectory"),
  });
}

export function showWorkspaceExplorerHiddenFiles(): void {
  const panel = usePanelStore.getState();
  if (!panel.explorerShowHiddenFiles) panel.toggleExplorerShowHiddenFiles();
}

function getCachedWorkspaceExplorerDirectory(tree: WorkspaceFileTree, path: string) {
  return useSessionStore
    .getState()
    .sessions[tree.workspace.serverId]?.fileExplorer.get(tree.workspace.key)
    ?.directories.get(path);
}

export function expandWorkspaceExplorerPaths(workspace: WorkspaceRef, paths: string[]): void {
  usePanelStore
    .getState()
    .setExpandedPathsForWorkspace(workspace, (current) =>
      Array.from(new Set([...current, ...paths])),
    );
}

/** Selects an entry the tree has expanded to, and asks the tree to scroll to it. */
export function showWorkspaceExplorerEntry(workspace: WorkspaceRef, entryPath: string): void {
  updateWorkspaceExplorerState(workspace, (state) => ({ ...state, selectedEntryPath: entryPath }));
  useExplorerRevealStore.getState().request(workspace, entryPath);
}

/** Expands to a directory and into it. `select` also selects it and scrolls the tree to it. */
export async function revealWorkspaceExplorerDirectory(
  tree: WorkspaceFileTree,
  directoryPath: string,
  { select = false }: { select?: boolean } = {},
): Promise<boolean> {
  const listed = await revealExplorerDirectory({
    directoryPath,
    requestDirectoryListing: (path) => listWorkspaceExplorerDirectory(tree, path),
    showHiddenFiles: showWorkspaceExplorerHiddenFiles,
    expandPaths: (paths) => expandWorkspaceExplorerPaths(tree.workspace, paths),
  });
  clearFileFilter(tree.workspace);
  if (listed && select) {
    showWorkspaceExplorerEntry(tree.workspace, directoryPath);
  }
  return listed;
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
    getCachedDirectory: (path) => getCachedWorkspaceExplorerDirectory(tree, path),
    showHiddenFiles: showWorkspaceExplorerHiddenFiles,
    expandPaths: (paths) => expandWorkspaceExplorerPaths(tree.workspace, paths),
  });
  if (found) {
    clearFileFilter(tree.workspace);
    showWorkspaceExplorerEntry(tree.workspace, entryPath);
  }
  return found;
}

type ExplorerDirectoryTarget =
  | { kind: "inside"; directoryPath: string }
  | { kind: "outside"; absolutePath: string };

function isDotOnlyRelativePath(normalizedSlashes: string): boolean {
  return (
    !isAbsolutePath(normalizedSlashes) &&
    normalizedSlashes.split("/").every((segment) => segment.length === 0 || segment === ".")
  );
}

/**
 * Classifies a directory path against `workspaceRoot`, returning `{ kind: "inside" }` with a
 * workspace-relative path for the Files tree or `{ kind: "outside" }` when it lies outside
 * `workspaceRoot`.
 */
function resolveExplorerDirectoryTarget(
  workspaceRoot: string | null,
  directoryPath: string,
): ExplorerDirectoryTarget {
  const trimmed = directoryPath.trim();
  const normalizedSlashes = trimmed.replace(/\\/g, "/");
  if (!workspaceRoot) {
    return isAbsolutePath(normalizedSlashes)
      ? { kind: "outside", absolutePath: normalizedSlashes }
      : { kind: "inside", directoryPath: normalizedSlashes || "." };
  }
  if (
    !trimmed ||
    isDotOnlyRelativePath(normalizedSlashes) ||
    isWorkspaceRootPath({ path: trimmed, workspaceRoot })
  ) {
    return { kind: "inside", directoryPath: "." };
  }
  const resolved = resolveWorkspaceFilePaths({ path: trimmed, workspaceRoot });
  if (resolved?.relativePath) {
    return { kind: "inside", directoryPath: resolved.relativePath };
  }
  if (resolved) {
    return { kind: "outside", absolutePath: resolved.absolutePath };
  }
  return { kind: "outside", absolutePath: trimmed };
}

/** Reveals a directory in the workspace Files tree and opens the Files explorer view. */
export function openWorkspaceExplorerDirectory({
  workspace,
  workspaceRoot,
  directoryPath,
  isCompact,
  onOutsideDirectory,
}: {
  workspace: WorkspaceRef;
  workspaceRoot?: string | null;
  directoryPath: string;
  isCompact: boolean;
  onOutsideDirectory?: (absolutePath: string) => void;
}): void {
  const resolvedWorkspaceRoot =
    workspaceRoot?.trim() ||
    selectWorkspace(useSessionStore.getState(), workspace.serverId, workspace.workspaceId)
      ?.workspaceDirectory ||
    null;
  const target = resolveExplorerDirectoryTarget(resolvedWorkspaceRoot, directoryPath);
  if (target.kind === "outside") {
    onOutsideDirectory?.(target.absolutePath);
    return;
  }
  void revealWorkspaceExplorerDirectory(
    { workspace, workspaceRoot: resolvedWorkspaceRoot },
    target.directoryPath,
  );
  openExplorerSidebarView({
    isCompact,
    workspaceKey: workspace.key,
    view: "files",
  });
}
