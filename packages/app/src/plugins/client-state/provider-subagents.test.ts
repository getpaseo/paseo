import {
  DaemonConnectionError,
  UnsupportedHostError,
} from "@getpaseo/client/internal/daemon-client";
import type { ProviderSubagentDescriptorPayload } from "@getpaseo/protocol/messages";
import { expect, it, vi } from "vitest";
import { createProviderSubagentFeed } from "@/subagents/provider-feed";
import { createPluginProviderSubagentsSource } from "./provider-subagents";

type Subagent = ProviderSubagentDescriptorPayload;

function subagent(id: string, overrides: Partial<Subagent> = {}): Subagent {
  return {
    id,
    parentAgentId: "agent-1",
    parentSubagentId: null,
    provider: "claude",
    title: id,
    description: null,
    status: "running",
    createdAt: "2026-12-15T10:00:00.000Z",
    updatedAt: "2026-12-15T10:00:00.000Z",
    toolCallId: null,
    subtitle: null,
    ...overrides,
  };
}

/** A host whose list requests settle when the test says so. */
function createHost() {
  const requests: { resolve(items: Subagent[]): void; reject(error: Error): void }[] = [];
  return {
    client: {
      listRunningProviderSubagents: () =>
        new Promise<Subagent[]>((resolve, reject) => requests.push({ resolve, reject })),
    },
    requests: () => requests.length,
    resolve: (items: Subagent[]) => requests.at(-1)!.resolve(items),
    reject: (error: Error) => requests.at(-1)!.reject(error),
    async answer(items: Subagent[]) {
      requests.at(-1)!.resolve(items);
      await settle();
    },
    async fail(error: Error) {
      requests.at(-1)!.reject(error);
      await settle();
    },
  };
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function setup() {
  const feed = createProviderSubagentFeed();
  const source = createPluginProviderSubagentsSource(feed);
  return { feed, source, titles: () => source.getSnapshot().map((item) => item.title) };
}

it("lists only while a reader is subscribed, including hosts that were already live", async () => {
  const { feed, source, titles } = setup();
  const host = createHost();
  feed.open("host-1", host.client);
  expect(host.requests()).toBe(0);

  const release = source.subscribe(() => {});
  expect(host.requests()).toBe(1);
  await host.answer([subagent("a"), subagent("a", { parentAgentId: "agent-2", title: "a2" })]);
  expect(titles()).toEqual(["a", "a2"]);
  expect(source.getSnapshot().map((item) => item.agent.id)).toEqual(["agent-1", "agent-2"]);

  release();
  expect(titles()).toEqual([]);
  feed.update("host-1", { kind: "upsert", subagent: subagent("b") });
  expect(host.requests()).toBe(1);
});

it("adds a subagent only once the daemon confirms that it is running", async () => {
  const { feed, source, titles } = setup();
  const host = createHost();
  source.subscribe(() => {});
  feed.open("host-1", host.client);
  await host.answer([]);

  // A daemon restart leaves a stored child saying "running" with nothing behind it.
  feed.update("host-1", { kind: "upsert", subagent: subagent("stale") });
  expect(host.requests()).toBe(2);
  await host.answer([]);
  expect(titles()).toEqual([]);
  expect(host.requests()).toBe(2);

  feed.update("host-1", { kind: "upsert", subagent: subagent("live") });
  await host.answer([subagent("live")]);
  expect(titles()).toEqual(["live"]);
});

it("changes and ends listed subagents without listing again", async () => {
  const { feed, source, titles } = setup();
  const host = createHost();
  source.subscribe(() => {});
  feed.open("host-1", host.client);
  await host.answer([subagent("a"), subagent("b"), subagent("c")]);
  const [first, second] = source.getSnapshot();

  feed.update("host-1", {
    kind: "upsert",
    subagent: subagent("a", { subtitle: "20k tokens" }),
  });
  expect(source.getSnapshot()[0]).toMatchObject({ ref: first!.ref, subtitle: "20k tokens" });
  expect(source.getSnapshot()[1]).toBe(second);

  feed.update("host-1", { kind: "upsert", subagent: subagent("a", { status: "failed" }) });
  feed.update("host-1", { kind: "remove", parentAgentId: "agent-1", subagentId: "b" });
  expect(titles()).toEqual(["c"]);
  expect(host.requests()).toBe(1);
});

it("keeps what changed while a list was in flight", async () => {
  const { feed, source, titles } = setup();
  const host = createHost();
  source.subscribe(() => {});
  feed.open("host-1", host.client);
  feed.update("host-1", { kind: "upsert", subagent: subagent("a", { status: "completed" }) });
  feed.update("host-1", { kind: "upsert", subagent: subagent("late") });
  await host.answer([subagent("a"), subagent("b")]);
  expect(titles()).toEqual(["b"]);

  expect(host.requests()).toBe(2);
  await host.answer([subagent("b"), subagent("late")]);
  expect(titles()).toEqual(["b", "late"]);
});

it("keeps rows through a lost connection and replaces them after reconnecting", async () => {
  const { feed, source, titles } = setup();
  const host = createHost();
  source.subscribe(() => {});
  feed.open("host-1", host.client);
  await host.answer([subagent("a")]);

  feed.update("host-1", { kind: "upsert", subagent: subagent("b") });
  await host.fail(new DaemonConnectionError("Connection lost"));
  expect(titles()).toEqual(["a"]);
  expect(source.getErrors?.().size).toBe(0);

  feed.open("host-1", host.client);
  expect(titles()).toEqual(["a"]);
  await host.answer([subagent("b")]);
  expect(titles()).toEqual(["b"]);

  feed.close("host-1");
  expect(titles()).toEqual([]);
});

it("keeps rows and tries again when a connected host does not answer", async () => {
  const { feed, source, titles } = setup();
  const host = createHost();
  const release = source.subscribe(() => {});
  feed.open("host-1", host.client);
  await host.answer([subagent("a"), subagent("b")]);

  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    feed.update("host-1", { kind: "upsert", subagent: subagent("c") });
    feed.update("host-1", { kind: "upsert", subagent: subagent("a", { status: "completed" }) });
    host.reject(new DaemonConnectionError("Timed out", "DAEMON_REQUEST_TIMEOUT"));
    await vi.advanceTimersByTimeAsync(0);
    expect(titles()).toEqual(["b"]);
    expect(source.getErrors?.().size).toBe(0);
    expect(host.requests()).toBe(2);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(host.requests()).toBe(3);
    host.resolve([subagent("b"), subagent("c")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(titles()).toEqual(["b", "c"]);

    feed.update("host-1", { kind: "upsert", subagent: subagent("d") });
    host.reject(new Error("Daemon client closed"));
    await vi.advanceTimersByTimeAsync(0);
    release();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(host.requests()).toBe(4);
  } finally {
    warn.mockRestore();
    vi.useRealTimers();
  }
});

it("reports a host that cannot list without hiding the others", async () => {
  const { feed, source, titles } = setup();
  const old = createHost();
  const current = createHost();
  source.subscribe(() => {});
  feed.open("old", old.client);
  feed.open("current", current.client);
  await old.fail(new UnsupportedHostError("Update the host"));
  await current.answer([subagent("a")]);
  expect(titles()).toEqual(["a"]);
  expect([...(source.getErrors?.() ?? [])]).toEqual([
    ["old", new UnsupportedHostError("Update the host")],
  ]);

  // The host was updated and reconnected.
  feed.open("old", old.client);
  await old.answer([]);
  expect(source.getErrors?.().size).toBe(0);
});
