import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useFileFilterStore } from "@/file-explorer/filter/internal/store";
import { selectRevealedExplorerPath, useExplorerRevealStore } from "@/file-explorer/reveal-request";
import {
  expandWorkspaceExplorerPaths,
  openWorkspaceExplorerDirectory,
  revealWorkspaceExplorerDirectory,
  revealWorkspaceExplorerEntry,
} from "@/file-explorer/workspace-tree";
import { selectExpandedPathsForWorkspace, usePanelStore } from "@/stores/panel-store";
import { useSessionStore } from "@/stores/session-store";
import { collectAllTabs, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { workspaceRef } from "@/workspace/ref";

type DirectoryEntries = Record<
  string,
  Array<{ name: string; path: string; kind: "file" | "directory" }>
>;

function createFakeClient(directories: DirectoryEntries): DaemonClient {
  return {
    listDirectory: async (_cwd: string, path: string) => ({
      path,
      entries: (directories[path] ?? []).map((entry) => ({
        name: entry.name,
        path: entry.path,
        kind: entry.kind,
        size: 0,
        modifiedAt: "2026-12-15T00:00:00.000Z",
      })),
    }),
  } as unknown as DaemonClient;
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
});
