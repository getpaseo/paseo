import { useCallback, useMemo } from "react";
import { useSessionStore, type AgentFileExplorerState } from "@/stores/session-store";
import {
  type DirectoryListingResult,
  invalidateExplorerDirectoryListings,
} from "@/file-explorer/directory-listings";
import {
  listWorkspaceExplorerDirectory,
  reloadWorkspaceExplorerDirectoryBatch,
  revealWorkspaceExplorerDirectory,
  revealWorkspaceExplorerEntry,
  updateWorkspaceExplorerState,
  type WorkspaceFileTree,
} from "@/file-explorer/workspace-tree";
import { parentExplorerPath } from "@/utils/explorer-paths";
import type { WorkspaceRef } from "@/workspace/ref";

function normalizeWorkspaceRoot(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function useFileExplorerActions({
  workspace,
  workspaceRoot,
}: {
  workspace: WorkspaceRef;
  workspaceRoot?: string | null;
}) {
  const client = useSessionStore((state) => state.sessions[workspace.serverId]?.client ?? null);
  const normalizedWorkspaceRoot = useMemo(
    () => normalizeWorkspaceRoot(workspaceRoot),
    [workspaceRoot],
  );

  const tree = useMemo<WorkspaceFileTree>(
    () => ({ workspace, workspaceRoot: normalizedWorkspaceRoot }),
    [normalizedWorkspaceRoot, workspace],
  );

  const updateExplorerState = useCallback(
    (
      updater: (prev: AgentFileExplorerState) => AgentFileExplorerState,
    ): AgentFileExplorerState | null => updateWorkspaceExplorerState(workspace, updater),
    [workspace],
  );

  const requestDirectoryListing = useCallback(
    async (
      path: string,
      options?: { recordHistory?: boolean; setCurrentPath?: boolean },
    ): Promise<DirectoryListingResult> => listWorkspaceExplorerDirectory(tree, path, options),
    [tree],
  );

  const selectExplorerEntry = useCallback(
    (path: string | null) => {
      updateExplorerState((state) => ({
        ...state,
        selectedEntryPath: path,
      }));
    },
    [updateExplorerState],
  );

  /** Expands to a directory and into it. `select` also selects it and scrolls the tree to it. */
  const revealDirectory = useCallback(
    async (directoryPath: string, options?: { select?: boolean }) => {
      await revealWorkspaceExplorerDirectory(tree, directoryPath, options);
    },
    [tree],
  );

  /** Expands to an entry, selects it, and asks the tree to scroll to it. */
  const revealEntry = useCallback(
    async (entryPath: string): Promise<boolean> => revealWorkspaceExplorerEntry(tree, entryPath),
    [tree],
  );

  const createEntry = useCallback(
    async (input: { parentPath: string; name: string; kind: "file" | "directory" }) => {
      if (!client || !normalizedWorkspaceRoot) {
        return null;
      }
      const payload = await client.createFileEntry({
        cwd: normalizedWorkspaceRoot,
        ...input,
      });
      if (payload.success) {
        await requestDirectoryListing(input.parentPath, {
          recordHistory: false,
          setCurrentPath: false,
        });
      }
      return payload;
    },
    [client, normalizedWorkspaceRoot, requestDirectoryListing],
  );

  const renameEntry = useCallback(
    async (input: { path: string; name: string }) => {
      if (!client || !normalizedWorkspaceRoot) {
        return null;
      }
      const payload = await client.renameFileEntry({
        cwd: normalizedWorkspaceRoot,
        ...input,
      });
      if (payload.success) {
        await requestDirectoryListing(parentExplorerPath(input.path), {
          recordHistory: false,
          setCurrentPath: false,
        });
      }
      return payload;
    },
    [client, normalizedWorkspaceRoot, requestDirectoryListing],
  );

  const duplicateEntry = useCallback(
    async (path: string) => {
      if (!client || !normalizedWorkspaceRoot) {
        return null;
      }
      const payload = await client.duplicateFileEntry({ cwd: normalizedWorkspaceRoot, path });
      if (payload.success) {
        await requestDirectoryListing(parentExplorerPath(path), {
          recordHistory: false,
          setCurrentPath: false,
        });
      }
      return payload;
    },
    [client, normalizedWorkspaceRoot, requestDirectoryListing],
  );

  const deleteEntry = useCallback(
    async (path: string) => {
      if (!client || !normalizedWorkspaceRoot) {
        return null;
      }
      const payload = await client.deleteFileEntry({ cwd: normalizedWorkspaceRoot, path });
      if (payload.success) {
        await requestDirectoryListing(parentExplorerPath(path), {
          recordHistory: false,
          setCurrentPath: false,
        });
      }
      return payload;
    },
    [client, normalizedWorkspaceRoot, requestDirectoryListing],
  );

  const invalidateDirectoryListings = useCallback(
    (retainedPaths: readonly string[]) =>
      invalidateExplorerDirectoryListings(updateExplorerState, retainedPaths),
    [updateExplorerState],
  );
  const reloadDirectoryBatch = useCallback(
    async (paths: readonly string[]) => {
      await reloadWorkspaceExplorerDirectoryBatch(tree, paths);
    },
    [tree],
  );

  return {
    revealDirectory,
    revealEntry,
    requestDirectoryListing,
    invalidateDirectoryListings,
    reloadDirectoryBatch,
    createEntry,
    renameEntry,
    duplicateEntry,
    deleteEntry,
    selectExplorerEntry,
  };
}
