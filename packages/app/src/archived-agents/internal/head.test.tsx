// @vitest-environment jsdom
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { queryClient } from "@/data/query-client";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import { useSessionStore } from "@/stores/session-store";
import { startArchiveDaemon } from "@/test/archive-daemon";
import { connectDaemonClient, settle, syncAnswers } from "@/test/sync-host";
import { addSyncHost, SYNC_HOST_ID as SERVER_ID } from "@/test/sync-host-runtime";
import { type LatestArchivedAgents, useLatestArchivedAgents } from "./head";

// A workspace's latest archived agents as a view reads them, against a daemon serving the head
// through the server's sync code, behind a real client.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  cleanup();
  for (const step of cleanups.splice(0).toReversed()) await step();
});

const flush = () => act(settle);

/** The app keeps one head per workspace ID for its lifetime, so each test names its own. */
async function openWorkspace(workspaceId: string) {
  const daemon = startArchiveDaemon();
  cleanups.push(() => daemon.close());
  await daemon.archive("fix-login", { id: workspaceId, agents: ["Write the test", "Fix the bug"] });
  const client = await connectDaemonClient(daemon.syncHost, undefined);
  cleanups.push(() => client.close());
  cleanups.push(await addSyncHost(client));
  useSessionStore.getState().initializeSession(SERVER_ID, client, 0);
  useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
    serverId: SERVER_ID,
    hostname: null,
    version: null,
    features: { archiveHeads: true },
  });
  cleanups.push(() => useSessionStore.getState().clearSession(SERVER_ID));

  const queries = new QueryClient();
  cleanups.push(() => queries.clear());
  const workspace = { serverId: SERVER_ID, workspaceId };
  /** Every answer the view was given, in order. */
  const seen: LatestArchivedAgents[] = [];
  function useRecordedList() {
    const latest = useLatestArchivedAgents(workspace, 5);
    seen.push(latest);
    return latest;
  }
  function render() {
    return renderHook(useRecordedList, {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queries}>{children}</QueryClientProvider>
      ),
    });
  }
  return {
    daemon,
    render,
    seen,
    async reconnect() {
      await act(async () => daemon.syncHost.connections.at(-1)?.drop());
      await act(() => client.connect());
      await flush();
    },
  };
}

const titles = (agents: readonly { title: string | null }[]) => agents.map((agent) => agent.title);

test("keeps listing agents, with no load error, while a failed refresh is retried", async () => {
  const { daemon, render, reconnect } = await openWorkspace("retried-refresh");
  const { result } = render();
  await flush();
  expect(titles(result.current.agents)).toEqual(["Write the test", "Fix the bug"]);

  daemon.failAgentHeadReads("SQLITE_BUSY: database is locked");
  await reconnect();

  expect(syncAnswers(daemon.syncHost, "agent.archive")).toContain("error");
  expect(titles(result.current.agents)).toEqual(["Write the test", "Fix the bug"]);
  expect(result.current.error).toBeNull();
});

test("stays pending, with no load error, while retrying a host that has answered nothing", async () => {
  const { daemon, render, seen } = await openWorkspace("never-answered");
  daemon.failAgentHeadReads("SQLITE_BUSY: database is locked");
  const { result } = render();
  await act(() =>
    vi.waitFor(() =>
      expect(syncAnswers(daemon.syncHost, "agent.archive").length).toBeGreaterThan(1),
    ),
  );
  await flush();

  expect(seen.filter((list) => !list.pending || list.error)).toEqual([]);

  daemon.failAgentHeadReads(null);
  await act(() => vi.waitFor(() => expect(result.current.agents).toHaveLength(2)));
});

test("keeps compat fallback archived agents across disconnect and failed reconnect refresh", async () => {
  type AgentHistoryReply = Awaited<ReturnType<DaemonClient["fetchAgentHistory"]>>;
  let failReads = false;
  const serverId = "archived-agents-compat";
  const queryKey = ["latestArchivedAgents", serverId, "ws-compat", 5] as const;
  queryClient.setQueryDefaults(queryKey, { retry: false });
  cleanups.push(() => queryClient.setQueryDefaults(queryKey, {}));

  const connection = await connectReconnectingHost({
    serverId,
    features: { archivedAgentsFilter: true },
    answers: {
      fetchAgentHistory: async (): Promise<AgentHistoryReply> => {
        if (failReads) throw new Error("SQLITE_BUSY");
        return {
          requestId: "hist-1",
          entries: [
            {
              agent: {
                id: "agent-arch-1",
                provider: "claude",
                status: "closed",
                cwd: "/repo",
                workspaceId: "ws-compat",
                title: "Compat archived agent",
                model: null,
                createdAt: "2026-12-01T00:00:00.000Z",
                updatedAt: "2026-12-01T00:00:00.000Z",
                lastUserMessageAt: null,
                archivedAt: "2026-12-01T00:00:00.000Z",
                capabilities: {
                  supportsStreaming: true,
                  supportsSessionPersistence: true,
                  supportsDynamicModes: true,
                  supportsMcpServers: false,
                  supportsReasoningStream: false,
                  supportsToolInvocations: true,
                },
                currentModeId: null,
                availableModes: [],
                pendingPermissions: [],
                persistence: null,
                labels: {},
              },
              project: {
                projectKey: "/repo",
                projectName: "repo",
                checkout: {
                  cwd: "/repo",
                  isGit: false,
                  currentBranch: null,
                  remoteUrl: null,
                  worktreeRoot: null,
                  isPaseoOwnedWorktree: false,
                  mainRepoRoot: null,
                },
              },
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        };
      },
    },
  });

  const { result } = connection.render(() =>
    useLatestArchivedAgents({ serverId, workspaceId: "ws-compat" }, 5),
  );
  await act(() =>
    vi.waitFor(() => expect(titles(result.current.agents)).toEqual(["Compat archived agent"])),
  );
  expect(result.current.error).toBeNull();

  await connection.disconnect();
  expect(titles(result.current.agents)).toEqual(["Compat archived agent"]);
  expect(result.current.error).toBeNull();

  failReads = true;
  await connection.reconnect();
  await act(() =>
    vi.waitFor(() => {
      const state = queryClient.getQueryState(queryKey);
      expect(state?.status).toBe("error");
      expect(state?.error).toBeInstanceOf(Error);
    }),
  );
  expect(titles(result.current.agents)).toEqual(["Compat archived agent"]);
  expect(result.current.error).toBeNull();
});
