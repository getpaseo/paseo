import { afterEach, expect, test, vi } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { remoteSettledToken } from "../host-operations/index.js";
import { createRemoteHost, type RemoteHost } from "../test-utils/remote-host.js";
import {
  createAgentSubscriptions,
  createMemoryAgentSubscriptionStore,
  type SubscriptionMessages,
} from "./index.js";
import { openSubscriptionObservation } from "./internal/observation-stream.js";

const provider = "codex";
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0)) await close();
});

/** Watches the remote agent, and returns once the watch is open. */
async function watchRemote(
  remote: RemoteHost,
  options: {
    saved?: string;
    initiallyActive?: boolean;
    /** Returns at this point instead, for tests that act while the watch opens. */
    until?: Promise<void>;
  } = {},
) {
  const { agentId, serverId, resolver } = remote;
  const store = createMemoryAgentSubscriptionStore();
  const notices: string[] = [];
  let opened = 0;
  let announce: Parameters<SubscriptionMessages["onEnqueued"]>[0] = () => {};
  const messages: SubscriptionMessages = {
    enqueueManagedCompletion() {
      throw new Error("Remote subscriptions must not publish managed completions");
    },
    async enqueue(message) {
      notices.push(message.text);
      const messageId = message.messageId ?? "notice";
      const dispatched = Promise.resolve("turn_started" as const);
      return { status: "queued", messageId, activeTurnBehavior: "steer", guidance: "", dispatched };
    },
    hasPending: () => false,
    onEnqueued(listener) {
      announce = listener;
      return () => {};
    },
    onChange: () => () => {},
  };
  const startSubscriptions = () => {
    const engine = createAgentSubscriptions({
      store,
      serverId: "origin",
      logger: createTestLogger(),
      retryDelayMs: 1,
      maxRetryDelayMs: 5,
      messages: () => messages,
      callerIsActive: async () => true,
      async open(record, signal, reportTracker) {
        const input = { resolver, record, signal, reportTracker };
        const session = await openSubscriptionObservation(input);
        opened += 1;
        return session;
      },
      hasLocalRootWork: () => false,
      wasTurnTriggeredOnlyByNotificationFrom: () => false,
      getLocalTargetInfo: async () => null,
    });
    cleanup.push(() => engine.close());
    return engine;
  };
  let subscriptions = startSubscriptions();
  const edge = { subscriberAgentId: "parent", targetAgentId: agentId, targetServerId: serverId };
  if (options.saved) {
    await store.upsert({ ...edge, boundToParent: false, lastNotifiedTurnId: options.saved });
  }
  await subscriptions.start();
  if (!options.saved) {
    await subscriptions.subscribe({
      ...edge,
      initialState: options.initiallyActive
        ? { kind: "active" }
        : { kind: "idle", settled: remote.snapshot() },
    });
  }
  const waitForOpen = (times: number) => vi.waitFor(() => expect(opened).toBe(times));
  await (options.until ?? waitForOpen(1));
  return {
    notices,
    waitForOpen,
    /** The child messages its parent directly, over its own connection. */
    report() {
      const source = { kind: "agent-message" as const, agentId, serverId };
      announce({ recipientId: "parent", id: "report", source });
    },
    savedToken: async () => (await store.list())[0]?.lastNotifiedTurnId,
    /** Stops the daemon's subscriptions and starts new ones on the same store, as a restart does. */
    async restart() {
      await subscriptions.close();
      subscriptions = startSubscriptions();
      await subscriptions.start();
    },
  };
}

/** The announced replies, in order. Every notice has to carry the reply of a turn listed here. */
async function expectReplies(watch: { notices: string[] }, turnIds: string[]): Promise<void> {
  const expected = turnIds.map((turnId) => expect.stringContaining(`Reply ${turnId}`));
  await vi.waitFor(() => expect(watch.notices).toEqual(expected));
}

/** Every request that can return a finished turn's reply. */
const replyReads = ["fetch_agent_timeline_request", "wait_for_finish_request"];

test.each([{ legacy: false }, { legacy: true }])(
  "a follow-up that starts right after a reported turn still announces its own finish (legacy: $legacy)",
  async ({ legacy }) => {
    const remote = createRemoteHost({ legacy });
    const watch = await watchRemote(remote);
    remote.start("t1");
    watch.report();
    const reads = remote.hold(replyReads);
    remote.finish("t1");
    remote.start("t2");
    reads.release();
    remote.finish("t2");

    await expectReplies(watch, ["t2"]);
  },
);

test.each([{ legacy: false }, { legacy: true }])(
  "a slow reply read neither loses a later finish nor picks up its reply (legacy: $legacy)",
  async ({ legacy }) => {
    const remote = createRemoteHost({ legacy });
    const watch = await watchRemote(remote);
    const reads = remote.hold(replyReads);
    remote.start("t1");
    remote.finish("t1");
    await reads.requested;
    remote.start("t2");
    remote.finish("t2");
    reads.release();

    await expectReplies(watch, ["t1", "t2"]);
  },
);

test("reply reads that never answer hold back a notice for seconds, not minutes", async () => {
  const remote = createRemoteHost();
  const watch = await watchRemote(remote);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const reads = remote.hold(replyReads);
  remote.start("t1");
  remote.finish("t1");
  remote.start("t2");
  remote.finish("t2");
  for (const attempt of [1, 2, 3]) {
    await vi.waitFor(() => expect(reads.count()).toBe(attempt));
    await vi.advanceTimersByTimeAsync(5_000);
  }
  expect(watch.notices).toEqual([expect.stringContaining("finished")]);
  expect(watch.notices[0]).not.toContain("Reply");

  reads.release();
  await vi.waitFor(() => expect(watch.notices).toHaveLength(2));
  expect(watch.notices[1]).toContain("Reply t2");
});

test.each([
  { legacy: false, offline: false, reason: "was canceled" },
  { legacy: false, offline: true, reason: "finished" },
  { legacy: true, offline: true, reason: "finished" },
])(
  "a turn stopped before it replied does not quote the turn before it (legacy: $legacy, offline: $offline)",
  async ({ legacy, offline, reason }) => {
    const remote = createRemoteHost({ legacy });
    const watch = await watchRemote(remote);
    remote.start("t1");
    remote.finish("t1");
    await expectReplies(watch, ["t1"]);
    if (offline) remote.disconnect();
    remote.start("t2");
    remote.cancel("t2");
    remote.reconnect();

    await vi.waitFor(() => expect(watch.notices).toHaveLength(2));
    expect(watch.notices[1]).toContain(reason);
    expect(watch.notices[1]).not.toContain("Reply");
  },
);

test("a catch-up notice from an older host does not quote a turn that finished after it", async () => {
  const remote = createRemoteHost({ legacy: true });
  const watch = await watchRemote(remote);
  remote.disconnect();
  remote.start("t1");
  remote.finish("t1");
  const reads = remote.hold(replyReads.slice(0, 1));
  remote.reconnect();
  await reads.requested;
  remote.start("t2");
  remote.finish("t2");
  reads.release();

  await vi.waitFor(() => expect(watch.notices).toHaveLength(2));
  expect(watch.notices[0]).not.toContain("Reply");
  expect(watch.notices[1]).toContain("Reply t2");
});

test.each([{ legacy: false }, { legacy: true }])(
  "a restarted daemon announces each finish once (legacy: $legacy)",
  async ({ legacy }) => {
    const remote = createRemoteHost({ legacy });
    const watch = await watchRemote(remote);
    const initial = await watch.savedToken();
    remote.start("t1");
    remote.finish("t1");
    await expectReplies(watch, ["t1"]);
    await vi.waitFor(async () => expect(await watch.savedToken()).not.toBe(initial));

    await watch.restart();
    await watch.waitForOpen(2);
    remote.start("t2");
    remote.finish("t2");
    await expectReplies(watch, ["t1", "t2"]);
  },
);

test.each([{ legacy: false }, { legacy: true }])(
  "a dropped link announces the turn that finished offline, then live turns again (legacy: $legacy)",
  async ({ legacy }) => {
    const remote = createRemoteHost({ legacy });
    const watch = await watchRemote(remote);
    remote.start("t1");
    remote.finish("t1");
    await expectReplies(watch, ["t1"]);

    remote.disconnect();
    remote.start("t2");
    remote.finish("t2");
    remote.reconnect();
    await expectReplies(watch, ["t1", "t2"]);

    // Reopening with nothing new repeats nothing.
    const settled = remoteSettledToken(remote.snapshot());
    await vi.waitFor(async () => expect(await watch.savedToken()).toBe(settled));
    remote.disconnect();
    remote.reconnect();
    await watch.waitForOpen(3);

    remote.start("t3");
    remote.finish("t3");
    await expectReplies(watch, ["t1", "t2", "t3"]);
  },
);

test("two turns that share updatedAt are both announced", async () => {
  const remote = createRemoteHost();
  const watch = await watchRemote(remote);
  const updatedAt = "2026-12-14T12:00:00.000Z";
  remote.start("t1");
  remote.finish("t1", { updatedAt });
  await expectReplies(watch, ["t1"]);
  remote.start("t2");
  remote.finish("t2", { updatedAt });
  await expectReplies(watch, ["t1", "t2"]);
});

test.each([{ stale: false }, { stale: true }])(
  "a turn that settles while the watch opens is announced once (stale fetch: $stale)",
  async ({ stale }) => {
    const remote = createRemoteHost();
    remote.finish("a");
    const fetch = remote.hold(["fetch_agent_request"], { stale });
    const watch = await watchRemote(remote, { saved: "a", until: fetch.requested });
    remote.stream({ type: "turn_completed", provider, turnId: "a" });
    remote.start("b");
    remote.finish("b");
    fetch.release();
    await vi.waitFor(async () => expect(await watch.savedToken()).toBe("b"));

    remote.start("c");
    remote.finish("c");
    await expectReplies(watch, ["b", "c"]);
  },
);

test.each([{ legacy: false }, { legacy: true }])(
  "a report made while the watch opens counts for the turn that is newer than the fetch (legacy: $legacy)",
  async ({ legacy }) => {
    const remote = createRemoteHost({ legacy });
    remote.finish("a");
    const saved = remoteSettledToken(remote.snapshot())!;
    const lastRequest = legacy ? "wait_for_finish_request" : "fetch_agent_request";
    const opening = remote.hold([lastRequest], { stale: true });
    const watch = await watchRemote(remote, { saved, until: opening.requested });
    remote.start("b");
    watch.report();
    remote.finish("b");
    opening.release();
    const settled = remoteSettledToken(remote.snapshot());
    await vi.waitFor(async () => expect(await watch.savedToken()).toBe(settled));

    remote.start("c");
    remote.finish("c");
    await expectReplies(watch, ["c"]);
  },
);

test("a permission resolved while the watch opens is not announced", async () => {
  const remote = createRemoteHost();
  const request = { id: "write", provider, name: "Write", kind: "tool" as const };
  remote.update({ status: "running", pendingPermissions: [request] });
  const fetch = remote.hold(["fetch_agent_request"]);
  const watch = await watchRemote(remote, { initiallyActive: true, until: fetch.requested });
  const resolution = { behavior: "allow" as const };
  remote.stream({ type: "permission_resolved", provider, requestId: "write", resolution });
  fetch.release();

  remote.update({ pendingPermissions: [] });
  remote.finish("t1");
  await expectReplies(watch, ["t1"]);
});

test("a turn that hands off to a queued prompt waits for that prompt to finish", async () => {
  const remote = createRemoteHost();
  const watch = await watchRemote(remote);
  remote.start("t1");
  remote.stream({ type: "turn_completed", provider, turnId: "t1", nextTurnPending: true });
  remote.start("t2");
  remote.finish("t2");
  await expectReplies(watch, ["t2"]);
});

test("a failed directory subscription reopens the watch", async () => {
  const remote = createRemoteHost();
  remote.failDirectoryOnce();
  const watch = await watchRemote(remote);
  // Only a working directory subscription carries the error state of an agent with no turn.
  remote.update({ status: "error", lastError: "Disk full", lastSettledTurnId: "failure" });
  await vi.waitFor(() => expect(watch.notices).toEqual([expect.stringContaining("Disk full")]));
});

test("an older host with a queued prompt is not mistaken for a finished one", async () => {
  const remote = createRemoteHost({ legacy: true });
  remote.queuePrompt();
  const watch = await watchRemote(remote, { saved: "remote:2026-12-13T00:00:00.000Z" });
  remote.start("t1");
  remote.finish("t1");
  await expectReplies(watch, ["t1"]);
});

test("renaming an idle agent on an older host announces nothing", async () => {
  const remote = createRemoteHost({ legacy: true });
  const watch = await watchRemote(remote);
  remote.start("t1");
  remote.finish("t1");
  await expectReplies(watch, ["t1"]);

  remote.update({ title: "Renamed" });
  // The host repeats a terminal frame; it still belongs to the turn that was already announced.
  remote.stream({ type: "turn_completed", provider, turnId: "t1" });
  remote.start("t2");
  remote.finish("t2");
  await expectReplies(watch, ["t1", "t2"]);
});

test("a saved token from an older host moves to the turn id once, without a notice", async () => {
  const remote = createRemoteHost({ legacy: true });
  remote.finish("t1");
  remote.upgrade();
  const watch = await watchRemote(remote, { saved: "remote:2026-12-14T10:00:00.000Z" });
  await vi.waitFor(async () => expect(await watch.savedToken()).toBe("t1"));

  remote.start("t2");
  remote.finish("t2");
  await expectReplies(watch, ["t2"]);
});

test("resuming an older host's child does not announce the same finish twice", async () => {
  const remote = createRemoteHost({ legacy: true });
  const watch = await watchRemote(remote);
  remote.start("t1");
  remote.finish("t1");
  await expectReplies(watch, ["t1"]);
  remote.update({ status: "initializing" });
  remote.update({ status: "idle" });
  remote.start("t2");
  remote.finish("t2");
  await expectReplies(watch, ["t1", "t2"]);
});
