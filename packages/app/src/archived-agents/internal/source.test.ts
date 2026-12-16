import { afterEach, expect, test, vi } from "vitest";
import { createSearchSession } from "@/search";
import { connectDaemonClient, settle } from "@/test/sync-host";
import { startArchiveDaemon, type ArchiveDaemon } from "@/test/archive-daemon";
import type { ArchivedAgent } from "./fetch";
import { createAgentHead, type AgentHeadStore } from "./head";
import { createArchivedAgentSource, type ArchivedAgentScope } from "./source";

// The source against a daemon serving both heads through the server's sync code, behind a real
// client.

const SERVER_ID = "laptop";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function openArchivedAgents(host: ArchiveDaemon, workspace: string) {
  const openId = host.idOf(workspace);
  const client = await connectDaemonClient(host.syncHost, undefined);
  cleanups.push(() => client.close());
  const heads = new Map<string, AgentHeadStore>();
  const connection = { getClient: () => client, subscribe: () => () => {} };
  function headOf(workspaceId: string): AgentHeadStore {
    let head = heads.get(workspaceId);
    if (!head) {
      head = createAgentHead(connection, workspaceId);
      heads.set(workspaceId, head);
    }
    return head;
  }
  const session = createSearchSession<ArchivedAgentScope, ArchivedAgent>({
    sources: [
      createArchivedAgentSource({
        hosts: [
          {
            serverId: SERVER_ID,
            client,
            canList: true,
            headOf,
            isBackgroundWorkspace: (id) => id === openId && host.isBackground(workspace),
          },
        ],
      }),
    ],
    debounceMs: 0,
  });
  cleanups.push(() => session.close());
  const scope = { agentsOf: { serverId: SERVER_ID, workspaceId: openId } };
  // Held as the app holds the open workspace's head, before anything is typed.
  const head = headOf(scope.agentsOf.workspaceId);
  cleanups.push(head.subscribe(() => {}));
  await vi.waitFor(() => expect(head.getSnapshot().status).toBe("ready"));
  return {
    type(query: string) {
      session.ask(query, scope);
    },
    /** Clears the query. With nothing typed the head lands with the other lists, a tick later. */
    async clear() {
      session.ask("", scope);
      await vi.waitFor(() => expect(session.getSnapshot().landed).toBe(true));
    },
    shows: () => session.getSnapshot().rows.map((row) => row.value.title),
    isSearching: () => session.getSnapshot().pending,
    hasMore: () => session.getSnapshot().hasMore,
    async loadsMore() {
      session.loadMore();
      await vi.waitFor(() => expect(session.getSnapshot().loadingMore).toBe(false));
      await settle();
    },
    historyRequests: () => host.syncHost.received("fetch_agent_history_request"),
  };
}

async function startHost(): Promise<ArchiveDaemon> {
  const host = startArchiveDaemon();
  cleanups.push(() => host.close());
  return host;
}

test("a complete head lists and searches a workspace's archived agents without asking", async () => {
  const host = await startHost();
  await host.archive("billing-retry", { agents: ["Fix backoff", "Review"] });
  await host.unarchive("billing-retry");
  await host.archiveAgent("billing-retry", "Fix backoff");
  await host.archiveAgent("billing-retry", "Review");
  const agents = await openArchivedAgents(host, "billing-retry");

  agents.type("rev");
  expect(agents.shows()).toEqual(["Review"]);
  await agents.clear();
  expect(agents.shows()).toEqual(["Review", "Fix backoff"]);

  expect(agents.isSearching()).toBe(false);
  expect(agents.hasMore()).toBe(false);
  expect(agents.historyRequests()).toHaveLength(0);
});

test("a cut head answers at once and asks the host only for what it cannot hold", async () => {
  const host = await startHost();
  const titles = Array.from({ length: 101 }, (_, index) => `Chat ${index + 1}`);
  await host.archive("busy", { agents: titles });
  const agents = await openArchivedAgents(host, "busy");

  await agents.clear();
  expect(agents.shows()).toHaveLength(100);
  expect(agents.isSearching()).toBe(false);
  expect(agents.hasMore()).toBe(true);
  expect(agents.historyRequests()).toHaveLength(0);

  agents.type("Chat 7");
  expect(agents.shows()).toContain("Chat 7");
  await settle();
  expect(agents.historyRequests()).toMatchObject([{ search: "Chat 7" }]);
}, 60_000);

test("a background workspace pages past its cut head to its older archived agents", async () => {
  const host = await startHost();
  const titles = Array.from({ length: 101 }, (_, index) => `Night run ${index + 1}`);
  await host.archive("nightly", { background: true, agents: titles });
  const agents = await openArchivedAgents(host, "nightly");

  await agents.clear();
  expect(agents.shows()).toHaveLength(100);
  await agents.loadsMore();

  expect(agents.shows()).toHaveLength(101);
  expect(agents.historyRequests()).toMatchObject([{ filter: { includeBackground: true } }]);
}, 60_000);
