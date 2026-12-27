/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { act, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { describe, expect, it } from "vitest";
import { createMemoryRouteLocationStore, RouteLocationProvider } from "@/navigation/route-location";
import { normalizeWorkspaceDescriptor, useSessionStore } from "@/stores/session-store";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { useWorkspaceFileSearch } from "./workspace-file-search";

type DirectorySuggestions = Awaited<ReturnType<DaemonClient["getDirectorySuggestions"]>>;

function setSessionClient(serverId: string, client: DaemonClient | null) {
  useSessionStore.setState((state) => ({
    sessions: {
      ...state.sessions,
      [serverId]: state.sessions[serverId] ? { ...state.sessions[serverId], client } : undefined,
    },
  }));
}

function seedWorkspaces(serverId: string, entries: Array<{ id: string; cwd: string }>) {
  useSessionStore.setState((state) => {
    const session = state.sessions[serverId];
    if (!session) return state;
    const workspaces = new Map(session.workspaces);
    for (const entry of entries) {
      workspaces.set(
        entry.id,
        normalizeWorkspaceDescriptor({
          id: entry.id,
          projectId: "proj-1",
          projectDisplayName: "Project",
          projectRootPath: entry.cwd,
          workspaceDirectory: entry.cwd,
          projectKind: "git",
          workspaceKind: "worktree",
          name: entry.id,
          status: "done",
          statusEnteredAt: null,
          activityAt: "2026-12-01T00:00:00.000Z",
          archivingAt: null,
          scripts: [],
        }),
      );
    }
    return {
      sessions: {
        ...state.sessions,
        [serverId]: { ...session, workspaces, hasHydratedWorkspaces: true },
      },
    };
  });
}

describe("useWorkspaceFileSearch", () => {
  it("keeps cached entries across transient null client and disconnect for the same sourceKey, and clears when sourceKey changes", async () => {
    const serverId = "file-search-host";
    const connection = await connectReconnectingHost({
      serverId,
      answers: {
        getDirectorySuggestions: async ({ cwd }) =>
          ({
            requestId: "files-1",
            entries:
              cwd === "/repo-a"
                ? [{ path: "src/app.ts", kind: "file" }]
                : [{ path: "src/other.ts", kind: "file" }],
          }) as DirectorySuggestions,
      },
    });
    seedWorkspaces(serverId, [
      { id: "ws-a", cwd: "/repo-a" },
      { id: "ws-b", cwd: "/repo-b" },
    ]);
    const routeStore = createMemoryRouteLocationStore(buildHostWorkspaceRoute(serverId, "ws-a"));

    function RouteWrapper({ children }: PropsWithChildren) {
      return <RouteLocationProvider store={routeStore}>{children}</RouteLocationProvider>;
    }

    const { result } = connection.render(
      () => useWorkspaceFileSearch({ enabled: true, query: "" }),
      { wrapper: RouteWrapper },
    );

    await waitFor(() =>
      expect(result.current.entries).toEqual([
        { path: "src/app.ts", name: "app.ts", directory: "src" },
      ]),
    );
    expect(result.current.loading).toBe(false);

    // Transiently lose client (as during failover) and disconnect while staying on ws-a.
    act(() => {
      setSessionClient(serverId, null);
    });
    await connection.disconnect();

    expect(result.current.entries).toEqual([
      { path: "src/app.ts", name: "app.ts", directory: "src" },
    ]);
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();

    // Switching to another workspace clears the previous workspace's entries even while offline.
    act(() => {
      routeStore.setPathname(buildHostWorkspaceRoute(serverId, "ws-b"));
    });
    await waitFor(() => expect(result.current.entries).toEqual([]));

    // Restoring client + reconnecting loads the new workspace's entries cleanly.
    act(() => {
      setSessionClient(serverId, connection.client);
    });
    await connection.reconnect();
    await waitFor(() =>
      expect(result.current.entries).toEqual([
        { path: "src/other.ts", name: "other.ts", directory: "src" },
      ]),
    );
  });
});
