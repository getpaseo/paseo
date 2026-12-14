import { afterEach, expect, test, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createSearchSession, type SearchSession } from "@/search";
import { connectDaemonClient, settle, syncAnswers } from "@/test/sync-host";
import { startArchiveDaemon, type ArchiveDaemon } from "@/test/archive-daemon";
import { createWorkspaceHead, type WorkspaceHeadStore } from "./head";
import type { ArchiveListingHost } from "./host-search";
import {
  createArchivedWorkspaceSource,
  type ArchiveScope,
  type ArchivedWorkspaceHit,
} from "./source";

// The source against a daemon serving both heads through the server's sync code, behind a real
// client.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function startHost(
  options?: Parameters<typeof startArchiveDaemon>[0],
): Promise<ArchiveDaemon> {
  const host = startArchiveDaemon(options);
  cleanups.push(() => host.close());
  return host;
}

interface Phone extends ArchiveListingHost {
  client: DaemonClient;
  head: WorkspaceHeadStore;
  /** Requests of `type` the host received from this phone. */
  sent(type: string): unknown[];
  reconnect(): Promise<void>;
}

async function connectPhone(host: ArchiveDaemon): Promise<Phone> {
  const client = await connectDaemonClient(host.syncHost, undefined);
  cleanups.push(() => client.close());
  return {
    serverId: "laptop",
    client,
    head: createWorkspaceHead({ getClient: () => client, subscribe: () => () => {} }),
    sent: (type) => host.syncHost.received(type),
    async reconnect() {
      await client.connect();
      await settle();
    },
  };
}

function openSearch(phone: Phone) {
  const session: SearchSession<ArchiveScope, ArchivedWorkspaceHit> = createSearchSession({
    sources: [createArchivedWorkspaceSource({ hosts: [phone] })],
    debounceMs: 0,
  });
  cleanups.push(() => session.close());
  const names = () => session.getSnapshot().rows.map((row) => row.value.workspace.name);
  return {
    type(query: string, scope: ArchiveScope = { includeBackground: true }) {
      session.ask(query, scope);
    },
    /** Clears the query. With nothing typed the heads land with the other lists, a tick later. */
    async clear(scope: ArchiveScope = { includeBackground: true }) {
      session.ask("", scope);
      await vi.waitFor(() => expect(session.getSnapshot().landed).toBe(true));
    },
    /** What is on screen, top to bottom. */
    shows: names,
    isSearching: () => session.getSnapshot().pending,
    async settles() {
      await vi.waitFor(() => expect(session.getSnapshot().pending).toBe(false));
      await settle();
    },
    async loadsMore() {
      session.loadMore();
      await vi.waitFor(() => expect(session.getSnapshot().loadingMore).toBe(false));
      await settle();
    },
    hasMore: () => session.getSnapshot().hasMore,
    async headLoads() {
      await vi.waitFor(() => expect(phone.head.getSnapshot().status).toBe("ready"));
    },
  };
}

test("a host without archive heads is searched through its list request", async () => {
  const host = await startHost({ features: { workspaceArchiveList: true } });
  await host.archive("billing-retry");
  const phone = await connectPhone(host);
  const search = openSearch(phone);

  search.type("bil");
  expect(search.shows()).toEqual([]);
  await search.settles();

  expect(search.shows()).toEqual(["billing-retry"]);
  expect(phone.sent("workspace.archive.sync.request")).toHaveLength(0);
  expect(phone.sent("workspace.archive.list.request")).toHaveLength(1);
});

test("a host with a complete head is never asked to search", async () => {
  const host = await startHost();
  await host.archived(12);
  await host.archive("billing-retry", { agents: ["Fix backoff"] });
  const phone = await connectPhone(host);
  const search = openSearch(phone);
  await search.headLoads();

  search.type("backoff");

  expect(search.shows()).toEqual(["billing-retry"]);
  expect(search.isSearching()).toBe(false);
  await search.clear();
  expect(search.shows()).toHaveLength(13);
  expect(search.isSearching()).toBe(false);
  expect(phone.sent("workspace.archive.list.request")).toHaveLength(0);
});

test("a cut head answers at once, and the host finds what is older", async () => {
  const host = await startHost();
  await host.archive("billing-retry");
  await host.archived(100);
  const phone = await connectPhone(host);
  const search = openSearch(phone);
  await search.headLoads();

  search.type("workspace-100");
  expect(search.shows()[0]).toBe("workspace-100");
  search.type("billing");
  expect(search.shows()).toEqual([]);
  await search.settles();

  expect(search.shows()).toEqual(["billing-retry"]);
}, 60_000);

test("with nothing typed, the end of a cut head pages on from where the head stops", async () => {
  const host = await startHost();
  await host.archive("billing-retry");
  await host.archived(100);
  const phone = await connectPhone(host);
  const search = openSearch(phone);
  await search.headLoads();

  await search.clear({ includeBackground: false });
  expect(search.shows()).toHaveLength(100);
  expect(search.isSearching()).toBe(false);
  expect(search.hasMore()).toBe(true);
  await search.loadsMore();

  expect(search.shows()).toHaveLength(101);
  expect(search.shows().at(-1)).toBe("billing-retry");
  expect(phone.sent("workspace.archive.list.request")).toMatchObject([
    { before: { workspaceId: host.idOf("workspace-001") } },
  ]);
}, 60_000);

test("with nothing typed, paging starts at the earlier cut when both kinds are cut in the same second", async () => {
  const host = await startHost();
  // The oldest of each kind, archived in the same second. The host orders them by ID, so the
  // second background workspace sits between where each kind's head stops.
  await host.archivedTogether([
    { name: "tied-background-1", background: true },
    { name: "tied-background-2", background: true },
    { name: "tied-user" },
  ]);
  await host.archived(99);
  await host.archived(99, "background");
  const phone = await connectPhone(host);
  const search = openSearch(phone);
  await search.headLoads();

  await search.clear();
  expect(search.shows()).toHaveLength(200);
  expect(search.shows()).not.toContain("tied-background-2");
  await search.loadsMore();

  expect(search.shows()).toContain("tied-background-2");
  expect(phone.sent("workspace.archive.list.request")).toMatchObject([
    { before: { workspaceId: host.idOf("tied-background-1") } },
  ]);
}, 60_000);

test("a reconnect keeps the head on screen and catches up from its cursor", async () => {
  const host = await startHost();
  await host.archived(3);
  const phone = await connectPhone(host);
  const search = openSearch(phone);
  await search.headLoads();

  await host.syncHost.connections.at(-1)!.drop();
  await settle();
  await search.clear();
  expect(phone.head.getSnapshot().status).toBe("stale");
  expect(search.shows()).toEqual(["workspace-003", "workspace-002", "workspace-001"]);
  expect(search.isSearching()).toBe(false);

  await host.archive("while-away");
  await phone.reconnect();
  await search.headLoads();

  expect(syncAnswers(host.syncHost, "workspace.archive")).toEqual(["snapshot", "changes"]);
  search.type("while");
  expect(search.shows()).toEqual(["while-away"]);
  expect(phone.sent("workspace.archive.list.request")).toHaveLength(0);
});
