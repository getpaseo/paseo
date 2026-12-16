/** One workspace's file tree state, driven from inside and outside React. */
import {
  loadExplorerDirectory,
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
    listDirectory: async () => {
      const workspaceRoot = tree.workspaceRoot?.trim();
      if (!workspaceRoot) {
        throw new Error(i18n.t("workspace.fileExplorer.states.unavailable"));
      }
      const client = useSessionStore.getState().sessions[tree.workspace.serverId]?.client;
      if (!client) throw new Error(i18n.t("workspace.terminal.hostDisconnected"));
      return client.listDirectory(workspaceRoot, normalizedPath);
    },
  });
}

export function showWorkspaceExplorerHiddenFiles(): void {
  const panel = usePanelStore.getState();
  if (!panel.explorerShowHiddenFiles) panel.toggleExplorerShowHiddenFiles();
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
    showHiddenFiles: showWorkspaceExplorerHiddenFiles,
    expandPaths: (paths) => expandWorkspaceExplorerPaths(tree.workspace, paths),
  });
  if (found) {
    clearFileFilter(tree.workspace);
    showWorkspaceExplorerEntry(tree.workspace, entryPath);
  }
  return found;
}

function isDotDirectoryPath(value: string): boolean {
  const trimmed = value.trim().replace(/\\/g, "/");
  if (isAbsolutePath(trimmed)) {
    return false;
  }
  return trimmed.split("/").every((segment) => segment.length === 0 || segment === ".");
}

function resolveDirectoryAgainstRoot(root: string | null, directoryPath: string): string {
  const trimmed = directoryPath.trim();
  if (!trimmed || isDotDirectoryPath(trimmed)) {
    return ".";
  }
  const normalizedSlashes = trimmed.replace(/\\/g, "/");
  if (!root) {
    return normalizedSlashes;
  }
  if (
    isAbsolutePath(normalizedSlashes) &&
    isWorkspaceRootPath({ path: trimmed, workspaceRoot: root })
  ) {
    return ".";
  }
  return (
    resolveWorkspaceFilePaths({ path: trimmed, workspaceRoot: root })?.relativePath ??
    normalizedSlashes
  );
}

type ResolvedExplorerDirectoryTarget =
  | { kind: "inside"; workspaceRoot: string | null; directoryPath: string }
  | { kind: "outside"; absolutePath: string };

function resolveAbsoluteDirectoryPath(root: string, directoryPath: string): string {
  const trimmed = directoryPath.trim();
  if (!trimmed || isDotDirectoryPath(trimmed)) {
    return root;
  }
  const normalizedSlashes = trimmed.replace(/\\/g, "/");
  if (isAbsolutePath(normalizedSlashes)) {
    return (
      resolveWorkspaceFilePaths({ path: normalizedSlashes, workspaceRoot: root })?.absolutePath ??
      normalizedSlashes
    );
  }
  return (
    resolveWorkspaceFilePaths({ path: trimmed, workspaceRoot: root })?.absolutePath ??
    (root.endsWith("/") || root.endsWith("\\")
      ? `${root}${normalizedSlashes}`
      : `${root}/${normalizedSlashes}`)
  );
}

function resolveTargetInsideWorkspaceRoot(
  workspaceRoot: string | null,
  directoryPath: string,
): ResolvedExplorerDirectoryTarget {
  const resolved = resolveDirectoryAgainstRoot(workspaceRoot, directoryPath);
  if (workspaceRoot && isAbsolutePath(resolved)) {
    return { kind: "outside", absolutePath: resolved };
  }
  return { kind: "inside", workspaceRoot, directoryPath: resolved };
}

/**
 * Maps a directory path from `sourceRoot` (such as an agent `cwd`) onto `workspaceRoot` so the
 * Files tree stays rooted at `workspaceRoot`, returning `{ kind: "outside", absolutePath }` when
 * the directory cannot be relativized inside `workspaceRoot`.
 */
function resolveWorkspaceExplorerDirectoryTarget({
  workspaceRoot,
  sourceRoot,
  directoryPath,
}: {
  workspaceRoot: string | null;
  sourceRoot?: string | null;
  directoryPath: string;
}): ResolvedExplorerDirectoryTarget {
  const normalizedWorkspaceRoot = workspaceRoot?.trim() || null;
  const normalizedSourceRoot = sourceRoot?.trim() || null;

  if (
    !normalizedSourceRoot ||
    (normalizedWorkspaceRoot &&
      isWorkspaceRootPath({ path: normalizedSourceRoot, workspaceRoot: normalizedWorkspaceRoot }))
  ) {
    return resolveTargetInsideWorkspaceRoot(normalizedWorkspaceRoot, directoryPath);
  }

  if (!normalizedWorkspaceRoot) {
    return {
      kind: "outside",
      absolutePath: resolveAbsoluteDirectoryPath(normalizedSourceRoot, directoryPath),
    };
  }

  const sourceRelative = resolveDirectoryAgainstRoot(normalizedSourceRoot, directoryPath);
  if (isAbsolutePath(sourceRelative)) {
    return resolveTargetInsideWorkspaceRoot(normalizedWorkspaceRoot, sourceRelative);
  }

  const sourceInWorkspace = resolveWorkspaceFilePaths({
    path: normalizedSourceRoot,
    workspaceRoot: normalizedWorkspaceRoot,
  })?.relativePath;
  if (!sourceInWorkspace) {
    return {
      kind: "outside",
      absolutePath: resolveAbsoluteDirectoryPath(normalizedSourceRoot, directoryPath),
    };
  }

  const combined =
    sourceRelative === "." ? sourceInWorkspace : `${sourceInWorkspace}/${sourceRelative}`;
  const workspaceRelative = resolveWorkspaceFilePaths({
    path: combined,
    workspaceRoot: normalizedWorkspaceRoot,
  })?.relativePath;
  if (!workspaceRelative) {
    return {
      kind: "outside",
      absolutePath: resolveAbsoluteDirectoryPath(normalizedSourceRoot, directoryPath),
    };
  }
  return {
    kind: "inside",
    workspaceRoot: normalizedWorkspaceRoot,
    directoryPath: workspaceRelative,
  };
}

/** Reveals a directory in the workspace Files tree and opens the Files explorer view. */
export function openWorkspaceExplorerDirectory({
  workspace,
  workspaceRoot,
  sourceRoot,
  directoryPath,
  isCompact,
  onOutsideDirectory,
}: {
  workspace: WorkspaceRef;
  workspaceRoot?: string | null;
  sourceRoot?: string | null;
  directoryPath: string;
  isCompact: boolean;
  onOutsideDirectory?: (absolutePath: string) => void;
}): void {
  const resolvedWorkspaceRoot =
    workspaceRoot?.trim() ||
    selectWorkspace(useSessionStore.getState(), workspace.serverId, workspace.workspaceId)
      ?.workspaceDirectory ||
    null;
  const target = resolveWorkspaceExplorerDirectoryTarget({
    workspaceRoot: resolvedWorkspaceRoot,
    sourceRoot,
    directoryPath,
  });
  if (target.kind === "outside") {
    onOutsideDirectory?.(target.absolutePath);
    return;
  }
  void revealWorkspaceExplorerDirectory(
    { workspace, workspaceRoot: target.workspaceRoot },
    target.directoryPath,
  );
  openExplorerSidebarView({
    isCompact,
    workspaceKey: workspace.key,
    view: "files",
  });
}
