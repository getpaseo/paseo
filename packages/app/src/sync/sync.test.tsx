// @vitest-environment jsdom
import { AgentQueueCollection } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, test } from "vitest";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { queuedItem, queueOf, startAgentQueueDaemon } from "@/test/agent-queue-daemon";
import {
  connectDaemonClient,
  createDirectoryBackend,
  createDirectorySource,
  createMemoryTimelineStore,
  createSyncTestHost,
  createTimelineBackend,
  settle,
  syncAnswers,
  syncRequests,
  syncRoute,
  type SyncTestHost,
  TestDirectory,
  TestTimeline,
  timelineReducer,
} from "@/test/sync-host";
import { useSync, useSyncCollection } from ".";

// The id the in-memory host announces in its server info.
const SERVER_ID = "sync-test-host";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  cleanup();
  for (const step of cleanups.splice(0).toReversed()) await step();
});

/** Puts `client` behind the app's host runtime, as a paired host would be. */
async function addHost(client: DaemonClient): Promise<void> {
  const runtime = getHostRuntimeStore();
  await runtime.upsertDirectConnection({
    serverId: SERVER_ID,
    endpoint: "localhost:1",
    existingClient: client,
  });
  cleanups.push(() => runtime.removeHost(SERVER_ID));
}

async function startQueueDaemon(options?: Parameters<typeof startAgentQueueDaemon>[0]) {
  const daemon = await startAgentQueueDaemon(options);
  cleanups.push(() => daemon.close());
  await addHost(daemon.client);
  return daemon;
}

/** A host serving resources that exist only in tests. */
async function startTestHost(host: SyncTestHost<undefined>): Promise<DaemonClient> {
  cleanups.push(() => host.close());
  const client = await connectDaemonClient(host, undefined, { validate: false });
  cleanups.push(() => client.close());
  await addHost(client);
  return client;
}

/** A retained panel a test shows and hides. Changes land on the next `rerender`. */
function retainedPanel(initiallyActive = true) {
  const panel = {
    active: initiallyActive,
    wrapper: ({ children }: { children: ReactNode }) => (
      <RetainedPanelActivity active={panel.active}>{children}</RetainedPanelActivity>
    ),
  };
  return panel;
}

const flush = () => act(settle);

/** The payloads of every message of `type` the host sent. */
function sentPayloads<T>(host: SyncTestHost<undefined>, type: string): T[] {
  return host.connections.flatMap((connection) =>
    connection.sent
      .filter((message) => message.type === type)
      .map((message) => (message as unknown as { payload: T }).payload),
  );
}

describe("agent queue through useSyncCollection", () => {
  function renderQueue(panel = retainedPanel()) {
    const rendered = renderHook(
      // A new args object every render, as an inline `{ agentId }` is.
      ({ agentId }: { agentId: string }) =>
        useSyncCollection(
          SERVER_ID,
          AgentQueueCollection,
          { agentId },
          { feature: "agentMessageQueue" },
        ),
      { initialProps: { agentId: "agent" }, wrapper: panel.wrapper },
    );
    const rows = () =>
      rendered.result.current.items.map((item) => `${item.id}:${item.state}`).join(" ");
    return { ...rendered, panel, rows };
  }

  test("loads the queue, then follows its changes in FIFO order", async () => {
    const daemon = await startQueueDaemon();
    await daemon.publish("agent", queueOf("a", "b"));
    const queue = renderQueue();
    await flush();
    expect(queue.result.current).toMatchObject({ status: "ready", meta: { held: false } });
    expect(queue.rows()).toBe("a:queued b:queued");

    await daemon.publish("agent", {
      held: true,
      items: [queuedItem("a", { state: "dispatching" }), queuedItem("b", { seq: 2 })],
    });
    await flush();
    expect(queue.rows()).toBe("a:dispatching b:queued");
    expect(queue.result.current.meta).toEqual({ held: true });
    expect(queue.result.current.byId.get("a")?.state).toBe("dispatching");

    await daemon.publish("agent", { held: true, items: [queuedItem("c", { seq: 3 })] });
    await flush();
    expect(queue.rows()).toBe("c:queued");
    expect(daemon.updates()).toEqual([
      {
        upserts: [{ seq: expect.any(Number), value: queuedItem("a", { state: "dispatching" }) }],
        removals: [],
        meta: { held: true },
      },
      {
        upserts: [{ seq: expect.any(Number), value: queuedItem("c", { seq: 3 }) }],
        removals: [
          { id: "a", seq: expect.any(Number) },
          { id: "b", seq: expect.any(Number) },
        ],
      },
    ]);
    expect(daemon.syncRequests()).toHaveLength(1);
  });

  test("holds nothing while its panel is hidden and catches up with changes when shown", async () => {
    const daemon = await startQueueDaemon();
    await daemon.publish("agent", queueOf("a", "b"));
    const queue = renderQueue(retainedPanel(false));
    await flush();
    expect(daemon.syncRequests()).toEqual([]);
    expect(queue.result.current.status).toBe("loading");

    queue.panel.active = true;
    queue.rerender({ agentId: "agent" });
    await flush();
    expect(queue.rows()).toBe("a:queued b:queued");
    expect(daemon.liveSubscriptions()).toEqual(["agent"]);

    queue.panel.active = false;
    queue.rerender({ agentId: "agent" });
    await flush();
    expect(daemon.liveSubscriptions()).toEqual([]);
    expect(queue.result.current.status).toBe("stale");
    expect(queue.rows()).toBe("a:queued b:queued");

    await daemon.publish("agent", { held: false, items: [queuedItem("b", { seq: 2 })] });
    queue.panel.active = true;
    queue.rerender({ agentId: "agent" });
    expect(queue.result.current.status).toBe("stale");
    await flush();

    expect(queue.result.current.status).toBe("ready");
    expect(queue.rows()).toBe("b:queued");
    expect(daemon.syncAnswers()).toEqual(["snapshot", "changes"]);
    expect(daemon.syncRequests().at(-1)?.sync).toEqual({
      epoch: expect.any(String),
      afterSeq: expect.any(Number),
    });
  });

  test("reads as empty and asks nothing of a host without the feature", async () => {
    const daemon = await startQueueDaemon({ features: {} });
    await daemon.publish("agent", queueOf("a"));
    const queue = renderQueue();
    await flush();
    act(() => queue.result.current.retry());
    await flush();

    expect(queue.result.current).toMatchObject({ status: "ready", items: [], meta: null });
    expect(daemon.syncRequests()).toEqual([]);
  });

  test("retries after an error", async () => {
    const daemon = await startQueueDaemon();
    await daemon.publish("agent", queueOf("a"));
    daemon.failNextSync("queue unavailable");
    const queue = renderQueue();
    await flush();
    expect(queue.result.current.status).toBe("error");
    expect(queue.result.current.error?.message).toBe("queue unavailable");

    act(() => queue.result.current.retry());
    expect(queue.result.current.status).toBe("retrying");
    await flush();

    expect(queue.result.current).toMatchObject({ status: "ready", error: null });
    expect(queue.rows()).toBe("a:queued");
  });

  test("recovers on reconnect, even after an error, without a retry", async () => {
    const daemon = await startQueueDaemon();
    await daemon.publish("agent", queueOf("a"));
    const queue = renderQueue();
    await flush();

    await act(() => daemon.disconnect());
    await flush();
    expect(queue.result.current.status).toBe("stale");
    expect(queue.rows()).toBe("a:queued");
    await daemon.publish("agent", queueOf("a", "b"));
    await act(() => daemon.reconnect());
    await flush();
    expect(queue.result.current.status).toBe("ready");
    expect(queue.rows()).toBe("a:queued b:queued");
    expect(daemon.syncAnswers()).toEqual(["snapshot", "changes"]);

    daemon.failNextSync("queue unavailable");
    await act(() => daemon.disconnect());
    await act(() => daemon.reconnect());
    await flush();
    expect(queue.result.current.status).toBe("retrying");
    expect(queue.rows()).toBe("a:queued b:queued");

    await act(() => daemon.disconnect());
    await act(() => daemon.reconnect());
    await flush();
    expect(queue.result.current.status).toBe("ready");
    expect(queue.rows()).toBe("a:queued b:queued");
  });

  test("exposes optimistic overlays and pending keys immediately through useSyncCollection", async () => {
    const daemon = await startQueueDaemon();
    await daemon.publish("agent", queueOf("a"));
    const queue = renderQueue();
    await flush();

    let handle!: ReturnType<ReturnType<DaemonClient["sync"]>["optimistic"]>;
    act(() => {
      handle = daemon.client.sync(AgentQueueCollection, { agentId: "agent" }).optimistic({
        key: "b",
        apply: (state) => {
          if (state?.byId.has("b")) return state;
          const byId = new Map(state?.byId);
          byId.set("b", queuedItem("b", { seq: 2 }));
          return {
            items: Array.from(byId.values()).sort(AgentQueueCollection.compare),
            byId,
            meta: { held: false },
          };
        },
        settled: (state) => state.byId.has("b"),
      });
    });

    expect(queue.rows()).toBe("a:queued b:queued");
    expect(queue.result.current.pending).toEqual(new Set(["b"]));

    await daemon.publish("agent", queueOf("a", "b"));
    act(() => handle.commit());
    await flush();

    expect(queue.rows()).toBe("a:queued b:queued");
    expect(queue.result.current.pending).toEqual(new Set());
  });
});

describe("agent directory through useSyncCollection", () => {
  function startDirectory() {
    const source = createDirectorySource([
      { id: "a1", title: "Alpha", provider: "claude" },
      { id: "b1", title: "Beta", provider: "codex" },
      { id: "z1", title: "Zeta", provider: "codex", background: true },
    ]);
    const backend = createDirectoryBackend(source);
    cleanups.push(() => backend.close());
    const host = createSyncTestHost<undefined>({
      routes: [syncRoute({ resource: TestDirectory, backend })],
    });
    return { source, host };
  }

  function renderTwoPanes(panel = retainedPanel()) {
    const rendered = renderHook(
      () => ({
        // Both panes ask for foreground agents; the resource keys them the same.
        sidebar: useSyncCollection(SERVER_ID, TestDirectory, {}),
        switcher: useSyncCollection(SERVER_ID, TestDirectory, { includeBackground: false }),
      }),
      { wrapper: panel.wrapper },
    );
    const titles = () => rendered.result.current.sidebar.items.map((agent) => agent.title);
    return { ...rendered, panel, titles };
  }

  test("two panes with equal keys share one host subscription across re-renders", async () => {
    const { host } = startDirectory();
    await startTestHost(host);
    const panes = renderTwoPanes();
    await flush();

    expect(panes.titles()).toEqual(["Alpha", "Beta"]);
    expect(panes.result.current.switcher.items).toBe(panes.result.current.sidebar.items);
    panes.rerender();
    panes.rerender();
    await flush();
    expect(syncRequests(host, TestDirectory.prefix)).toHaveLength(1);
    expect(host.received("subscription.release.request")).toEqual([]);
  });

  test("catches up with upserts and removals after being hidden or disconnected", async () => {
    const { source, host } = startDirectory();
    const client = await startTestHost(host);
    const panes = renderTwoPanes();
    await flush();

    panes.panel.active = false;
    panes.rerender();
    await flush();
    expect(host.received("subscription.release.request")).toHaveLength(1);
    source.set({ id: "c1", title: "Gamma", provider: "claude" });
    source.delete("a1");
    expect(panes.result.current.sidebar.status).toBe("stale");
    expect(panes.titles()).toEqual(["Alpha", "Beta"]);

    panes.panel.active = true;
    panes.rerender();
    await flush();
    expect(panes.titles()).toEqual(["Beta", "Gamma"]);
    const shown = sentPayloads<{ sync: { mode: string }; delta: unknown }>(
      host,
      "test.directory.sync.response",
    ).at(-1);
    expect(shown?.sync.mode).toBe("changes");
    expect(shown?.delta).toEqual({
      upserts: [
        { seq: expect.any(Number), value: { id: "c1", title: "Gamma", provider: "claude" } },
      ],
      removals: [{ id: "a1", seq: expect.any(Number) }],
    });

    await act(() => host.connections.at(-1)!.drop());
    source.delete("b1");
    await act(() => client.connect());
    await flush();
    expect(panes.titles()).toEqual(["Gamma"]);
    expect(syncAnswers(host, TestDirectory.prefix)).toEqual(["snapshot", "changes", "changes"]);
    expect(panes.result.current.sidebar.status).toBe("ready");
  });
});

describe("chat timeline through useSync", () => {
  function startTimeline() {
    const backend = createTimelineBackend(createMemoryTimelineStore());
    const host = createSyncTestHost<undefined>({
      routes: [syncRoute({ resource: TestTimeline, backend })],
    });
    return { backend, host };
  }

  function renderTimeline() {
    const rendered = renderHook(() =>
      useSync(
        SERVER_ID,
        TestTimeline,
        { agentId: "agent-1" },
        { reducer: timelineReducer, pageSize: 10 },
      ),
    );
    const rows = () => rendered.result.current.data?.rows ?? [];
    const ids = () => rows().map((row) => row.id);
    const text = (id: string) => rows().find((row) => row.id === id)?.text;
    return { ...rendered, rows, ids, text };
  }

  const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, index) => `r${from + index}`);

  test("loads the tail, then pages back to the start", async () => {
    const { backend, host } = startTimeline();
    for (let index = 1; index <= 25; index += 1) backend.append(`r${index}`, `row ${index}`);
    await startTestHost(host);
    const timeline = renderTimeline();
    await flush();
    expect(timeline.result.current).toMatchObject({ status: "ready", hasOlder: true });
    expect(timeline.ids()).toEqual(range(16, 25));

    let loading: Promise<void> = Promise.resolve();
    act(() => {
      loading = timeline.result.current.loadOlder();
    });
    expect(timeline.result.current.loadingOlder).toBe(true);
    await act(() => loading);
    expect(timeline.result.current.loadingOlder).toBe(false);
    expect(timeline.ids()).toEqual(range(6, 25));
    expect(timeline.result.current.hasOlder).toBe(true);

    await act(() => timeline.result.current.loadOlder());
    expect(timeline.ids()).toEqual(range(1, 25));
    expect(timeline.result.current.hasOlder).toBe(false);
  });

  test("follows streamed chunks and rewinds, and closes a gap from a dropped frame", async () => {
    const { backend, host } = startTimeline();
    backend.append("r1", "first");
    await startTestHost(host);
    const timeline = renderTimeline();
    await flush();
    expect(timeline.ids()).toEqual(["r1"]);

    backend.append("r2", "partial");
    backend.update("r2", "partial answer");
    backend.append("r3", "tool call");
    await flush();
    expect(timeline.text("r2")).toBe("partial answer");
    expect(timeline.ids()).toEqual(range(1, 3));

    backend.retire(timeline.rows()[1]!.seq);
    backend.append("r4", "after the rewind");
    await flush();
    expect(timeline.ids()).toEqual(["r1", "r4"]);

    const connection = host.connections.at(-1)!;
    connection.rewriteNext(
      (message: { type: string }) => message.type === TestTimeline.updateType,
      () => null,
    );
    for (let index = 5; index <= 20; index += 1) backend.append(`r${index}`, `row ${index}`);
    await flush();

    expect(timeline.ids()).toEqual(["r1", ...range(4, 20)]);
    expect(timeline.result.current.status).toBe("ready");
    const catchUp = syncRequests(host, TestTimeline.prefix).filter(
      (request) => request.page?.direction === "after",
    );
    expect(catchUp).toHaveLength(2);
  });
});
