/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { describe, expect, it, onTestFinished } from "vitest";
import { queryClient } from "@/data/query-client";
import { createMemoryRouteLocationStore, RouteLocationProvider } from "@/navigation/route-location";
import { HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import {
  connectHostRuntime,
  createConnectedHostClient,
  createHostConnection,
} from "@/test/connected-host";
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
      workspaces.set(entry.id, {
        id: entry.id,
        name: entry.id,
        projectId: "proj-1",
        workspaceDirectory: entry.cwd,
      } as never);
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
    const connection = createHostConnection();
    const client = createConnectedHostClient({
      serverId,
      connection,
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
    const store = await connectHostRuntime({ serverId, client });
    onTestFinished(() => {
      store.dispose();
      queryClient.clear();
    });
    seedWorkspaces(serverId, [
      { id: "ws-a", cwd: "/repo-a" },
      { id: "ws-b", cwd: "/repo-b" },
    ]);
    const routeStore = createMemoryRouteLocationStore(buildHostWorkspaceRoute(serverId, "ws-a"));

    function Wrapper({ children }: PropsWithChildren) {
      return (
        <QueryClientProvider client={queryClient}>
          <HostRuntimeStoreProvider store={store}>
            <RouteLocationProvider store={routeStore}>{children}</RouteLocationProvider>
          </HostRuntimeStoreProvider>
        </QueryClientProvider>
      );
    }

    const { result, unmount } = renderHook(
      () => useWorkspaceFileSearch({ enabled: true, query: "" }),
      { wrapper: Wrapper },
    );
    onTestFinished(unmount);

    await waitFor(() =>
      expect(result.current.entries).toEqual([
        { path: "src/app.ts", name: "app.ts", directory: "src" },
      ]),
    );
    expect(result.current.loading).toBe(false);

    // Transiently lose client (as during failover) and disconnect while staying on ws-a.
    act(() => {
      setSessionClient(serverId, null);
      connection.disconnect();
    });
    await waitFor(() => expect(store.getSnapshot(serverId)?.connectionStatus).not.toBe("online"));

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
      setSessionClient(serverId, client);
      connection.reconnect();
    });
    await waitFor(() => expect(store.getSnapshot(serverId)?.connectionStatus).toBe("online"));
    await waitFor(() =>
      expect(result.current.entries).toEqual([
        { path: "src/other.ts", name: "other.ts", directory: "src" },
      ]),
    );
  });
});
