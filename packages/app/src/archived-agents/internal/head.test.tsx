// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { startArchiveDaemon } from "@/test/archive-daemon";
import { connectDaemonClient, settle, syncAnswers } from "@/test/sync-host";
import { type LatestArchivedAgents, useLatestArchivedAgents } from "./head";

// A workspace's latest archived agents as a view reads them, against a daemon serving the head
// through the server's sync code, behind a real client.

// The id the in-memory host announces in its server info.
const SERVER_ID = "sync-test-host";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  cleanup();
  for (const step of cleanups.splice(0).toReversed()) await step();
});

const flush = () => act(settle);

// The app keeps one head per workspace ID for its lifetime, so each test opens a new ID.
let opened = 0;

async function openWorkspace() {
  const daemon = startArchiveDaemon();
  cleanups.push(() => daemon.close());
  await daemon.archived(opened++);
  await daemon.archive("fix-login", { agents: ["Write the test", "Fix the bug"] });
  const client = await connectDaemonClient(daemon.syncHost, undefined);
  cleanups.push(() => client.close());
  const runtime = getHostRuntimeStore();
  await runtime.upsertDirectConnection({
    serverId: SERVER_ID,
    endpoint: "localhost:1",
    existingClient: client,
  });
  cleanups.push(() => runtime.removeHost(SERVER_ID));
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
  const workspace = { serverId: SERVER_ID, workspaceId: daemon.idOf("fix-login") };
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
  const { daemon, render, reconnect } = await openWorkspace();
  const { result } = render();
  await flush();
  expect(titles(result.current.agents)).toEqual(["Write the test", "Fix the bug"]);

  daemon.failAgentHeadReads("SQLITE_BUSY: database is locked");
  await reconnect();

  expect(syncAnswers(daemon.syncHost, "agent.archive")).toContain("error");
  expect(titles(result.current.agents)).toEqual(["Write the test", "Fix the bug"]);
  expect(result.current.error).toBeNull();
});

test("never reads as empty while retrying a host that has answered nothing", async () => {
  const { daemon, render, seen } = await openWorkspace();
  daemon.failAgentHeadReads("SQLITE_BUSY: database is locked");
  const { result } = render();
  await act(() =>
    vi.waitFor(() =>
      expect(syncAnswers(daemon.syncHost, "agent.archive").length).toBeGreaterThan(1),
    ),
  );
  await flush();

  const readsAsEmpty = (list: LatestArchivedAgents) =>
    list.agents.length === 0 && !list.pending && !list.error;
  expect(seen.filter(readsAsEmpty)).toEqual([]);

  daemon.failAgentHeadReads(null);
  await act(() => vi.waitFor(() => expect(result.current.agents).toHaveLength(2)));
});
