import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useFileFilterStore } from "@/file-explorer/filter/internal/store";
import { selectRevealedExplorerPath, useExplorerRevealStore } from "@/file-explorer/reveal-request";
import {
  expandWorkspaceExplorerPaths,
  listWorkspaceExplorerDirectory,
  openWorkspaceExplorerDirectory,
  reloadWorkspaceExplorerDirectoryBatch,
  revealWorkspaceExplorerDirectory,
  revealWorkspaceExplorerEntry,
} from "@/file-explorer/workspace-tree";
import { selectExpandedPathsForWorkspace, usePanelStore } from "@/stores/panel-store";
import { useSessionStore } from "@/stores/session-store";
import { collectAllTabs, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { workspaceRef, type WorkspaceRef } from "@/workspace/ref";

type DirectoryEntries = Record<
  string,
  Array<{ name: string; path: string; kind: "file" | "directory" }>
>;

function createFakeClient(
  directories: DirectoryEntries,
  listedCalls?: Array<{ cwd: string; path: string }>,
): DaemonClient {
  return {
    listDirectory: async (cwd: string, path: string) => {
      listedCalls?.push({ cwd, path });
      return {
        path,
        entries: (directories[path] ?? []).map((entry) => ({
          name: entry.name,
          path: entry.path,
          kind: entry.kind,
          size: 0,
          modifiedAt: "2026-12-15T00:00:00.000Z",
        })),
      };
    },
  } as unknown as DaemonClient;
}

function seedWorkspace(serverId: string, workspaceId: string, workspaceDirectory: string) {
  useSessionStore.getState().setWorkspaces(
    serverId,
    new Map([
      [
        workspaceId,
        {
          id: workspaceId,
          projectId: "project",
          projectDisplayName: "Project",
          projectCustomName: null,
          projectRootPath: workspaceDirectory,
          workspaceDirectory,
          projectKind: "git",
          workspaceKind: "local_checkout",
          name: "main",
          status: "done",
          createdAt: null,
          lastUserMessageAt: null,
          statusEnteredAt: null,
          archivingAt: null,
          diffStat: null,
          scripts: [],
        },
      ],
    ]),
  );
}

function storedListingPaths(workspace: WorkspaceRef) {
  const explorer = useSessionStore
    .getState()
    .sessions[workspace.serverId]?.fileExplorer.get(workspace.key);
  return Array.from(explorer?.directories.values() ?? [], ({ path, entries }) => [
    path,
    entries.map((entry) => entry.path),
  ]);
}

describe("workspace file explorer cross-host isolation", () => {
  const hostA = workspaceRef("host-a", "ws-shared");
  const hostB = workspaceRef("host-b", "ws-shared");

  beforeEach(() => {
    usePanelStore.setState({ expandedPathsByWorkspace: {} });
    useExplorerRevealStore.setState({ pathByWorkspaceKey: {} });
    useFileFilterStore.setState({ queryByWorkspaceKey: {} });
    useWorkspaceLayoutStore.setState({
      layoutByWorkspace: {},
      explorerSidebarPaneIdByWorkspace: {},
      sidePaneIdByWorkspace: {},
      splitSizesByWorkspace: {},
    });

    const sessions = useSessionStore.getState();
    sessions.clearSession(hostA.serverId);
    sessions.clearSession(hostB.serverId);
    sessions.initializeSession(
      hostA.serverId,
      createFakeClient({
        ".": [{ name: "src", path: "src", kind: "directory" }],
        src: [{ name: "a.ts", path: "src/a.ts", kind: "file" }],
      }),
    );
    sessions.initializeSession(
      hostB.serverId,
      createFakeClient({
        ".": [{ name: "packages", path: "packages", kind: "directory" }],
        packages: [{ name: "b.ts", path: "packages/b.ts", kind: "file" }],
      }),
    );
  });

  it("keeps reveal, expanded paths, filter, and session explorer state isolated between hosts with equal workspaceId", async () => {
    useFileFilterStore.getState().setQuery(hostA, "filter-a");
    useFileFilterStore.getState().setQuery(hostB, "filter-b");
    usePanelStore.getState().setExpandedPathsForWorkspace(hostB, [".", "packages"]);
    useExplorerRevealStore.getState().request(hostB, "packages/b.ts");

    const found = await revealWorkspaceExplorerEntry(
      { workspace: hostA, workspaceRoot: "/repo-a" },
      "src/a.ts",
    );

    expect(found).toBe(true);
    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostA)).toEqual([".", "src"]);
    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostB)).toEqual([
      ".",
      "packages",
    ]);
    expect(selectRevealedExplorerPath(useExplorerRevealStore.getState(), hostA)).toBe("src/a.ts");
    expect(selectRevealedExplorerPath(useExplorerRevealStore.getState(), hostB)).toBe(
      "packages/b.ts",
    );
    expect(useFileFilterStore.getState().queryByWorkspaceKey[hostA.key]).toBe("");
    expect(useFileFilterStore.getState().queryByWorkspaceKey[hostB.key]).toBe("filter-b");
    expect(
      useSessionStore.getState().sessions[hostA.serverId]?.fileExplorer.get(hostA.key)
        ?.selectedEntryPath,
    ).toBe("src/a.ts");
    expect(
      useSessionStore.getState().sessions[hostB.serverId]?.fileExplorer.get(hostB.key),
    ).toBeUndefined();
  });

  it("isolates revealWorkspaceExplorerDirectory across hosts with equal workspaceId", async () => {
    useFileFilterStore.getState().setQuery(hostA, "query-a");
    useFileFilterStore.getState().setQuery(hostB, "query-b");

    const listed = await revealWorkspaceExplorerDirectory(
      { workspace: hostA, workspaceRoot: "/repo-a" },
      "src",
      { select: true },
    );

    expect(listed).toBe(true);
    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostA)).toEqual([".", "src"]);
    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostB)).toBeUndefined();
    expect(selectRevealedExplorerPath(useExplorerRevealStore.getState(), hostA)).toBe("src");
    expect(selectRevealedExplorerPath(useExplorerRevealStore.getState(), hostB)).toBeNull();
    expect(useFileFilterStore.getState().queryByWorkspaceKey[hostA.key]).toBe("");
    expect(useFileFilterStore.getState().queryByWorkspaceKey[hostB.key]).toBe("query-b");
  });

  it("drops entries an older daemon lists as a folder above them", async () => {
    const sessions = useSessionStore.getState();
    sessions.clearSession(hostA.serverId);
    sessions.initializeSession(
      hostA.serverId,
      createFakeClient({
        ".": [
          { name: "\r", path: ".", kind: "directory" },
          { name: "src", path: "src", kind: "directory" },
        ],
        src: [
          { name: "\r", path: "src", kind: "directory" },
          { name: "lib", path: "src/lib", kind: "directory" },
        ],
        "src/lib": [
          { name: "..\r", path: "src", kind: "directory" },
          { name: "a.ts", path: "src/lib/a.ts", kind: "file" },
        ],
      }),
    );
    const tree = { workspace: hostA, workspaceRoot: "/repo-a" };

    await listWorkspaceExplorerDirectory(tree, ".");
    await listWorkspaceExplorerDirectory(tree, "src");
    await listWorkspaceExplorerDirectory(tree, "src/lib");
    expect(storedListingPaths(hostA)).toEqual([
      [".", ["src"]],
      ["src", ["src/lib"]],
      ["src/lib", ["src/lib/a.ts"]],
    ]);

    await reloadWorkspaceExplorerDirectoryBatch(tree, [".", "src", "src/lib"]);
    expect(storedListingPaths(hostA)).toEqual([
      [".", ["src"]],
      ["src", ["src/lib"]],
      ["src/lib", ["src/lib/a.ts"]],
    ]);
  });

  it("migrates legacy workspace:${workspaceId} expanded paths when expanding via workspace-tree", () => {
    usePanelStore.setState({
      expandedPathsByWorkspace: {
        "workspace:ws-shared": [".", "legacy"],
      },
    });

    expandWorkspaceExplorerPaths(hostA, ["src"]);

    expect(usePanelStore.getState().expandedPathsByWorkspace).toEqual({
      "host-a:ws-shared": [".", "legacy", "src"],
    });
  });

  it("opens the Files view and reveals a directory only for the target host workspace", async () => {
    useFileFilterStore.getState().setQuery(hostA, "query-a");
    useFileFilterStore.getState().setQuery(hostB, "query-b");

    openWorkspaceExplorerDirectory({
      workspace: hostA,
      workspaceRoot: "/repo-a",
      directoryPath: "src",
      isCompact: false,
    });

    await vi.waitFor(() =>
      expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostA)).toEqual([
        ".",
        "src",
      ]),
    );
    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostB)).toBeUndefined();
    expect(useFileFilterStore.getState().queryByWorkspaceKey[hostA.key]).toBe("");
    expect(useFileFilterStore.getState().queryByWorkspaceKey[hostB.key]).toBe("query-b");
    const layoutA = useWorkspaceLayoutStore.getState().layoutByWorkspace[hostA.key];
    expect(layoutA && collectAllTabs(layoutA.root).map((tab) => tab.target.kind)).toContain(
      "files",
    );
    expect(useWorkspaceLayoutStore.getState().layoutByWorkspace[hostB.key]).toBeUndefined();
  });

  it("relativizes an absolute subdirectory path onto workspaceDirectory when revealing a directory", async () => {
    const listedCalls: Array<{ cwd: string; path: string }> = [];
    const sessions = useSessionStore.getState();
    sessions.clearSession(hostA.serverId);
    sessions.initializeSession(
      hostA.serverId,
      createFakeClient(
        {
          ".": [{ name: "app", path: "app", kind: "directory" }],
          app: [{ name: "src", path: "app/src", kind: "directory" }],
          "app/src": [{ name: "index.ts", path: "app/src/index.ts", kind: "file" }],
        },
        listedCalls,
      ),
    );
    seedWorkspace(hostA.serverId, hostA.workspaceId, "/repo");

    openWorkspaceExplorerDirectory({
      workspace: hostA,
      directoryPath: "/repo/app/src/",
      isCompact: false,
    });

    await vi.waitFor(() =>
      expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostA)).toEqual([
        ".",
        "app",
        "app/src",
      ]),
    );
    expect(listedCalls).toEqual([
      { cwd: "/repo", path: "." },
      { cwd: "/repo", path: "app" },
      { cwd: "/repo", path: "app/src" },
    ]);
  });

  it("reveals the workspace root when directoryPath resolves to workspaceDirectory via dot or parent segments", async () => {
    const listedCalls: Array<{ cwd: string; path: string }> = [];
    const sessions = useSessionStore.getState();
    sessions.clearSession(hostA.serverId);
    sessions.initializeSession(
      hostA.serverId,
      createFakeClient(
        {
          ".": [{ name: "app", path: "app", kind: "directory" }],
          app: [{ name: "src", path: "app/src", kind: "directory" }],
        },
        listedCalls,
      ),
    );
    seedWorkspace(hostA.serverId, hostA.workspaceId, "/repo");

    openWorkspaceExplorerDirectory({
      workspace: hostA,
      directoryPath: "/repo/app/..",
      isCompact: false,
    });

    await vi.waitFor(() =>
      expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostA)).toEqual(["."]),
    );
    expect(listedCalls).toEqual([{ cwd: "/repo", path: "." }]);
  });

  it("normalizes parent segments that stay inside workspaceDirectory", async () => {
    const listedCalls: Array<{ cwd: string; path: string }> = [];
    const sessions = useSessionStore.getState();
    sessions.clearSession(hostA.serverId);
    sessions.initializeSession(
      hostA.serverId,
      createFakeClient(
        {
          ".": [{ name: "other", path: "other", kind: "directory" }],
          other: [],
        },
        listedCalls,
      ),
    );
    seedWorkspace(hostA.serverId, hostA.workspaceId, "/repo");

    openWorkspaceExplorerDirectory({
      workspace: hostA,
      directoryPath: "/repo/app/../other/",
      isCompact: false,
    });

    await vi.waitFor(() =>
      expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostA)).toEqual([
        ".",
        "other",
      ]),
    );
    expect(listedCalls).toEqual([
      { cwd: "/repo", path: "." },
      { cwd: "/repo", path: "other" },
    ]);
  });

  it("relativizes Windows subdirectory paths with mixed drive casing and backslashes", async () => {
    const listedCalls: Array<{ cwd: string; path: string }> = [];
    const sessions = useSessionStore.getState();
    sessions.clearSession(hostA.serverId);
    sessions.initializeSession(
      hostA.serverId,
      createFakeClient(
        {
          ".": [{ name: "packages", path: "packages", kind: "directory" }],
          packages: [{ name: "app", path: "packages/app", kind: "directory" }],
          "packages/app": [{ name: "src", path: "packages/app/src", kind: "directory" }],
          "packages/app/src": [
            { name: "nested", path: "packages/app/src/nested", kind: "directory" },
          ],
          "packages/app/src/nested": [],
        },
        listedCalls,
      ),
    );
    seedWorkspace(hostA.serverId, hostA.workspaceId, "C:\\Repo");

    openWorkspaceExplorerDirectory({
      workspace: hostA,
      directoryPath: "c:\\repo\\packages\\app\\src\\nested\\",
      isCompact: false,
    });

    await vi.waitFor(() =>
      expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostA)).toEqual([
        ".",
        "packages",
        "packages/app",
        "packages/app/src",
        "packages/app/src/nested",
      ]),
    );
    expect(listedCalls).toEqual([
      { cwd: "C:\\Repo", path: "." },
      { cwd: "C:\\Repo", path: "packages" },
      { cwd: "C:\\Repo", path: "packages/app" },
      { cwd: "C:\\Repo", path: "packages/app/src" },
      { cwd: "C:\\Repo", path: "packages/app/src/nested" },
    ]);
  });

  it("routes outside-workspace directories (including prefix traps and .. escapes) to onOutsideDirectory", async () => {
    const listedCalls: Array<{ cwd: string; path: string }> = [];
    const onOutsideDirectory = vi.fn();
    const sessions = useSessionStore.getState();
    sessions.clearSession(hostA.serverId);
    sessions.initializeSession(
      hostA.serverId,
      createFakeClient(
        {
          ".": [{ name: "src", path: "src", kind: "directory" }],
          src: [],
        },
        listedCalls,
      ),
    );
    seedWorkspace(hostA.serverId, hostA.workspaceId, "/repo");

    openWorkspaceExplorerDirectory({
      workspace: hostA,
      directoryPath: "/outside/cwd/src",
      isCompact: false,
      onOutsideDirectory,
    });
    openWorkspaceExplorerDirectory({
      workspace: hostA,
      directoryPath: "/repo-other/src",
      isCompact: false,
      onOutsideDirectory,
    });
    openWorkspaceExplorerDirectory({
      workspace: hostA,
      directoryPath: "/repo/app/../../outside",
      isCompact: false,
      onOutsideDirectory,
    });

    await Promise.resolve();
    expect(onOutsideDirectory).toHaveBeenNthCalledWith(1, "/outside/cwd/src");
    expect(onOutsideDirectory).toHaveBeenNthCalledWith(2, "/repo-other/src");
    expect(onOutsideDirectory).toHaveBeenNthCalledWith(3, "/outside");
    expect(listedCalls).toEqual([]);
    expect(selectExpandedPathsForWorkspace(usePanelStore.getState(), hostA)).toBeUndefined();
    expect(
      useSessionStore.getState().sessions[hostA.serverId]?.fileExplorer.get(hostA.key),
    ).toBeUndefined();
    expect(useWorkspaceLayoutStore.getState().layoutByWorkspace[hostA.key]).toBeUndefined();
  });
});
