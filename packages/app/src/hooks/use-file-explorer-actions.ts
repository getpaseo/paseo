import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useSessionStore, type AgentFileExplorerState } from "@/stores/session-store";
import { revealExplorerDirectory } from "@/file-explorer/tree";
import { clearFileFilter } from "@/file-explorer/filter";
import {
  type DirectoryListingResult,
  invalidateExplorerDirectoryListings,
} from "@/file-explorer/directory-listings";
import {
  buildWorkspaceExplorerStateKey,
  expandWorkspaceExplorerPaths,
  listWorkspaceExplorerDirectory,
  normalizeWorkspaceValue,
  reloadWorkspaceExplorerDirectoryBatch,
  revealWorkspaceExplorerEntry,
  showWorkspaceExplorerEntry,
  showWorkspaceExplorerHiddenFiles,
  updateWorkspaceExplorerState,
  type FileExplorerWorkspaceScope,
  type WorkspaceFileTree,
} from "@/file-explorer/workspace-tree";
import { parentExplorerPath } from "@/utils/explorer-paths";

export { buildWorkspaceExplorerStateKey, type FileExplorerWorkspaceScope };

export function useFileExplorerActions(params: { serverId: string } & FileExplorerWorkspaceScope) {
  const { t } = useTranslation();
  const { serverId, workspaceId, workspaceRoot } = params;
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const normalizedWorkspaceRoot = useMemo(
    () => normalizeWorkspaceValue(workspaceRoot),
    [workspaceRoot],
  );
  const workspaceStateKey = useMemo(
    () =>
      buildWorkspaceExplorerStateKey({
        workspaceId,
        workspaceRoot: normalizedWorkspaceRoot,
      }),
    [workspaceId, normalizedWorkspaceRoot],
  );

  const tree = useMemo<WorkspaceFileTree | null>(
    () =>
      workspaceStateKey
        ? { serverId, stateKey: workspaceStateKey, workspaceRoot: normalizedWorkspaceRoot }
        : null,
    [normalizedWorkspaceRoot, serverId, workspaceStateKey],
  );

  const updateExplorerState = useCallback(
    (
      updater: (prev: AgentFileExplorerState) => AgentFileExplorerState,
    ): AgentFileExplorerState | null => (tree ? updateWorkspaceExplorerState(tree, updater) : null),
    [tree],
  );

  const requestDirectoryListing = useCallback(
    async (
      path: string,
      options?: { recordHistory?: boolean; setCurrentPath?: boolean },
    ): Promise<DirectoryListingResult> =>
      tree ? listWorkspaceExplorerDirectory(tree, path, options) : null,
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
    async (directoryPath: string, { select = false }: { select?: boolean } = {}) => {
      if (!tree) return;
      const listed = await revealExplorerDirectory({
        directoryPath,
        requestDirectoryListing,
        showHiddenFiles: showWorkspaceExplorerHiddenFiles,
        expandPaths: (paths) => expandWorkspaceExplorerPaths(tree.stateKey, paths),
      });
      clearFileFilter(tree.stateKey);
      if (listed && select) showWorkspaceExplorerEntry(tree, directoryPath);
    },
    [requestDirectoryListing, tree],
  );

  /** Expands to an entry, selects it, and asks the tree to scroll to it. */
  const revealEntry = useCallback(
    async (entryPath: string): Promise<boolean> =>
      tree ? revealWorkspaceExplorerEntry(tree, entryPath) : false,
    [tree],
  );

  const requestFileDownloadToken = useCallback(
    async (path: string, root: string | null = normalizedWorkspaceRoot) => {
      if (!root) {
        throw new Error(t("workspace.fileExplorer.states.unavailable"));
      }
      if (!client) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      const payload = await client.requestDownloadToken(root, path);
      if (payload.error) {
        throw new Error(payload.error);
      }
      return payload;
    },
    [client, normalizedWorkspaceRoot, t],
  );

  const requestFileBytes = useCallback(
    async (path: string, maxBytes: number, root: string | null = normalizedWorkspaceRoot) => {
      if (!root) {
        throw new Error(t("workspace.fileExplorer.states.unavailable"));
      }
      if (!client) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      // No request timeout: a large file over a slow relay legitimately takes longer than the
      // 60 s default, and a dead connection still rejects on disconnect.
      return client.readFile(root, path, undefined, maxBytes, 0);
    },
    [client, normalizedWorkspaceRoot, t],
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
      if (tree) await reloadWorkspaceExplorerDirectoryBatch(tree, paths);
    },
    [tree],
  );

  return {
    workspaceStateKey,
    revealDirectory,
    revealEntry,
    requestDirectoryListing,
    invalidateDirectoryListings,
    reloadDirectoryBatch,
    requestFileDownloadToken,
    requestFileBytes,
    createEntry,
    renameEntry,
    duplicateEntry,
    deleteEntry,
    selectExplorerEntry,
  };
}
