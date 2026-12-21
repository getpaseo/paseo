import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { afterEach, expect, test, vi } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { projectTestStoredAgent } from "../test-utils/agent-projector.js";
import type { AgentStreamEvent } from "../agent-sdk-types.js";
import { createHostObservationResolver, createToolHosts } from "../host-operations/index.js";
import {
  createAgentSubscriptions,
  createMemoryAgentSubscriptionStore,
  type SubscriptionMessages,
} from "./index.js";
import { openSubscriptionObservation } from "./internal/observation-stream.js";

const CHILD = "child";
const REMOTE = "srv_remote";
const provider = "codex";
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

/** Lets every message already on the wire reach both ends. */
async function flush(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
}

/** A connected host with one agent, speaking the wire protocol in the order a daemon emits it. */
function createRemoteHost(options: { legacy?: boolean } = {}) {
  let clock = Date.parse("2026-12-14T10:00:00.000Z");
  let link: { reply(message: object): void; drop(): void } | null = null;
  let online = true;
  let connections = 0;
  let promptQueued = false;
  let directoryFailures = 0;
  let timelineFailures = 0;
  const held = new Map<string, Array<() => void>>();
  const rows: Array<{ turnId: string; text: string }> = [];
  let agent: AgentSnapshotPayload = {
    ...projectTestStoredAgent({
      id: CHILD,
      cwd: "/tmp",
      provider,
      labels: {},
      lastStatus: "idle",
      createdAt: new Date(clock).toISOString(),
      updatedAt: new Date(clock).toISOString(),
    }),
    lastSettledTurnId: options.legacy ? undefined : null,
  };

  const responses: Record<string, (msg: Record<string, unknown>) => object | null> = {
    "agent.timeline.set_subscription.request": ({ agentIds }) => ({
      type: "agent.timeline.set_subscription.response",
      payload: { subscriptionId: "timeline", agentIds },
    }),
    fetch_agents_request: ({ requestId }) => {
      if (directoryFailures-- > 0) {
        return {
          type: "rpc_error",
          payload: { requestId, requestType: "fetch_agents_request", error: "Directory failed" },
        };
      }
      return {
        type: "fetch_agents_response",
        payload: {
          subscriptionId: "agents",
          entries: [],
          pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
        },
      };
    },
    fetch_agent_request: () => ({
      type: "fetch_agent_response",
      payload: { agent, project: null, error: null },
    }),
    wait_for_finish_request: ({ timeoutMs }) => {
      const busy = promptQueued || agent.status === "running";
      if (busy && !timeoutMs) return null;
      return {
        type: "wait_for_finish_response",
        payload: {
          status: busy ? "timeout" : "idle",
          final: agent,
          error: null,
          lastMessage: busy ? null : (rows.at(-1)?.text ?? null),
        },
      };
    },
    fetch_agent_timeline_request: () => {
      const cursor = { epoch: "epoch", seq: 1 };
      return {
        type: "fetch_agent_timeline_response",
        payload: {
          agentId: CHILD,
          agent,
          direction: "tail",
          projection: "projected",
          epoch: "epoch",
          reset: false,
          staleCursor: false,
          gap: false,
          window: { minSeq: 1, maxSeq: rows.length, nextSeq: rows.length + 1 },
          startCursor: cursor,
          endCursor: cursor,
          hasOlder: false,
          hasNewer: false,
          entries: rows.map(({ turnId, text }, index) => ({
            provider,
            turnId,
            item: { type: "assistant_message", text },
            timestamp: agent.updatedAt,
            seqStart: index + 1,
            seqEnd: index + 1,
            sourceSeqRanges: [],
            collapsed: [],
          })),
          error: timelineFailures-- > 0 ? "Timeline read failed" : null,
        },
      };
    },
    "subscription.release.request": ({ subscriptionId }) => ({
      type: "subscription.release.response",
      payload: { subscriptionId },
    }),
  };

  const hosts = createToolHosts(
    {
      list: async () => ({
        self: { serverId: "origin", label: "Origin" },
        hosts: [
          {
            registrationId: "remote",
            serverId: REMOTE,
            status: online ? "online" : "offline",
            label: null,
            source: { id: "manual", key: "remote" },
            metadata: {},
            enabled: true,
            targetDescription: "Remote",
            lastOnlineAt: null,
            nextRetryAt: null,
            error: null,
          },
        ],
      }),
      openRoute: async ({ frame, ended }) => {
        if (!online) throw new Error("Host is offline");
        let closed = false;
        const reply = (message: object) => {
          if (!closed) void frame(JSON.stringify({ type: "session", message }));
        };
        const current = {
          reply,
          drop() {
            closed = true;
            ended("host_offline", "Host disconnected");
          },
        };
        link = current;
        connections += 1;
        return {
          send(data: string | Uint8Array) {
            const text = typeof data === "string" ? data : new TextDecoder().decode(data);
            const { type, message } = JSON.parse(text);
            if (type === "hello") {
              const features = { ownedSubscriptions: true, backgroundWorkspaces: true };
              const payload = { status: "server_info", serverId: REMOTE, features };
              reply({ type: "status", payload: { ...payload, hostname: null, version: null } });
              return;
            }
            const respond = responses[message?.type];
            if (!respond) return;
            const answer = () => {
              const response = respond(message) as { payload: object } | null;
              if (!response) return;
              reply({
                ...response,
                payload: { requestId: message.requestId, ...response.payload },
              });
            };
            const waiting = held.get(message.type);
            if (waiting) waiting.push(answer);
            else answer();
          },
          close() {
            closed = true;
          },
        };
      },
    },
    [],
  );

  const remote = {
    hosts,
    /** The token a new subscription to this idle host's agent starts from. */
    idleToken: options.legacy ? `remote:${agent.updatedAt}` : "settled:initial",
    get agent() {
      return agent;
    },
    /** Keeps requests of these types unanswered until the returned release is called. */
    hold(...types: string[]) {
      for (const type of types) held.set(type, []);
      return () => {
        for (const type of types) {
          const waiting = held.get(type) ?? [];
          held.delete(type);
          for (const answer of waiting) answer();
        }
      };
    },
    failDirectory: (times: number) => (directoryFailures = times),
    failTimeline: (times: number) => (timelineFailures = times),
    queuePrompt: () => (promptQueued = true),
    /** A state change: the daemon projects it into one `agent_update`. */
    update(patch: Partial<AgentSnapshotPayload>) {
      clock += 1000;
      agent = { ...agent, updatedAt: new Date(clock).toISOString(), ...patch };
      if (options.legacy) agent.lastSettledTurnId = undefined;
      link?.reply({ type: "agent_update", payload: { kind: "upsert", agent, project: null } });
    },
    stream(event: AgentStreamEvent) {
      link?.reply({
        type: "agent_stream",
        payload: {
          subscriptionId: "timeline",
          agentId: CHILD,
          event,
          timestamp: agent.updatedAt,
        },
      });
    },
    start(turnId: string) {
      promptQueued = false;
      remote.stream({ type: "turn_started", provider, turnId });
      remote.update({ status: "running" });
    },
    finish(turnId: string, patch: Partial<AgentSnapshotPayload> = {}) {
      rows.push({ turnId, text: `Reply ${turnId}` });
      remote.update({ status: "idle", lastSettledTurnId: turnId, ...patch });
      remote.stream({ type: "turn_completed", provider, turnId });
    },
    upgrade() {
      options.legacy = false;
      agent = { ...agent, lastSettledTurnId: rows.at(-1)?.turnId ?? null };
    },
    disconnect() {
      online = false;
      link?.drop();
      link = null;
    },
    reconnect: () => (online = true),
    connections: () => connections,
  };
  return remote;
}

type RemoteHost = ReturnType<typeof createRemoteHost>;

async function watchRemote(
  remote: RemoteHost,
  options: { saved?: string; initiallyActive?: boolean } = {},
) {
  const store = createMemoryAgentSubscriptionStore();
  const notices: string[] = [];
  let announce: Parameters<SubscriptionMessages["onEnqueued"]>[0] = () => {};
  const messages: SubscriptionMessages = {
    async enqueue(message) {
      notices.push(message.text);
      return {
        status: "queued",
        messageId: message.messageId ?? "notice",
        activeTurnBehavior: "steer",
        guidance: "",
        dispatched: Promise.resolve("turn_started" as const),
      };
    },
    hasPending: () => false,
    onEnqueued(listener) {
      announce = listener;
      return () => {};
    },
    onChange: () => () => {},
  };
  const resolver = createHostObservationResolver({
    serverId: "origin",
    hosts: () => remote.hosts,
    local: {
      async observe() {
        throw new Error("Unexpected local observation");
      },
    },
  });
  const subscriptions = createAgentSubscriptions({
    store,
    serverId: "origin",
    logger: createTestLogger(),
    retryDelayMs: 1,
    maxRetryDelayMs: 5,
    messages: () => messages,
    callerIsActive: async () => true,
    open: (record, signal, reportTracker) =>
      openSubscriptionObservation({ resolver, record, signal, reportTracker }),
    hasLocalRootWork: () => false,
    wasTurnTriggeredOnlyByNotificationFrom: () => false,
    getLocalTargetInfo: async () => null,
  });
  cleanup.push(() => subscriptions.close());
  const edge = { subscriberAgentId: "parent", targetAgentId: CHILD, targetServerId: REMOTE };
  if (options.saved) {
    await store.upsert({ ...edge, boundToParent: false, lastNotifiedTurnId: options.saved });
    await subscriptions.start();
  } else {
    await subscriptions.start();
    await subscriptions.subscribe({
      ...edge,
      initiallyActive: options.initiallyActive ?? false,
      initialSettledTurnId: remote.idleToken,
    });
  }
  await flush();
  return {
    notices,
    /** The child messages its parent directly, over its own connection. */
    report() {
      const source = { kind: "agent-message" as const, agentId: CHILD, serverId: REMOTE };
      announce({ recipientId: "parent", id: "report", source });
    },
    savedToken: async () => (await store.list())[0]?.lastNotifiedTurnId,
  };
}

/** Every request that can return a finished turn's reply. */
const replyReads = ["fetch_agent_timeline_request", "wait_for_finish_request"];

test.each([{ legacy: false }, { legacy: true }])(
  "a follow-up that starts right after a reported turn still announces its own finish (legacy: $legacy)",
  async ({ legacy }) => {
    const remote = createRemoteHost({ legacy });
    const watch = await watchRemote(remote);
    remote.start("t1");
    await flush();
    watch.report();

    const answer = remote.hold(...replyReads);
    remote.finish("t1");
    await flush();
    remote.start("t2");
    answer();
    await flush();
    remote.finish("t2");

    await vi.waitFor(() => expect(watch.notices).toHaveLength(1));
    expect(watch.notices[0]).toContain("Reply t2");
  },
);

test.each([{ legacy: false }, { legacy: true }])(
  "a slow reply read neither delays later frames nor picks up a later turn's reply (legacy: $legacy)",
  async ({ legacy }) => {
    const remote = createRemoteHost({ legacy });
    const watch = await watchRemote(remote);
    const answer = remote.hold(...replyReads);
    remote.start("t1");
    remote.finish("t1");
    await flush();
    remote.start("t2");
    remote.finish("t2");
    await flush();
    answer();

    await vi.waitFor(() => expect(watch.notices).toHaveLength(2));
    expect(watch.notices[0]).toContain("Reply t1");
    expect(watch.notices[1]).toContain("Reply t2");
  },
);

test("a finish is announced without its reply when the timeline keeps failing", async () => {
  const remote = createRemoteHost();
  const watch = await watchRemote(remote);
  remote.failTimeline(Number.POSITIVE_INFINITY);
  remote.start("t1");
  remote.finish("t1");

  await vi.waitFor(() => expect(watch.notices).toHaveLength(1));
  expect(watch.notices[0]).toContain("finished");
  expect(watch.notices[0]).not.toContain("Reply t1");
});

test("work after a direct report is announced", async () => {
  const remote = createRemoteHost();
  const watch = await watchRemote(remote);
  remote.start("t1");
  await flush();
  watch.report();
  const send = { type: "tool_call" as const, callId: "send", name: "paseo_send_agent_prompt" };
  const bash = { type: "tool_call" as const, callId: "bash", name: "Bash" };
  for (const call of [send, bash]) {
    const detail = { type: "unknown" as const, input: null, output: null };
    const item = { ...call, status: "completed" as const, error: null, detail };
    remote.stream({ type: "timeline", provider, turnId: "t1", item });
  }
  remote.finish("t1");
  await vi.waitFor(() => expect(watch.notices).toEqual([expect.stringContaining("Reply t1")]));
});

test.each([{ legacy: false }, { legacy: true }])(
  "a dropped link announces the turn that finished offline, then live turns again (legacy: $legacy)",
  async ({ legacy }) => {
    const remote = createRemoteHost({ legacy });
    const watch = await watchRemote(remote);
    remote.start("t1");
    remote.finish("t1");
    await vi.waitFor(() => expect(watch.notices).toHaveLength(1));

    remote.disconnect();
    remote.start("t2");
    remote.finish("t2");
    remote.reconnect();
    await vi.waitFor(() => expect(watch.notices).toHaveLength(2));
    expect(watch.notices[1]).toContain("Reply t2");

    // Reopening with nothing new repeats nothing.
    remote.disconnect();
    remote.reconnect();
    await vi.waitFor(() => expect(remote.connections()).toBe(3));
    await flush();
    expect(watch.notices).toHaveLength(2);

    remote.start("t3");
    remote.finish("t3");
    await vi.waitFor(() => expect(watch.notices).toHaveLength(3));
    expect(watch.notices[2]).toContain("Reply t3");
  },
);

test("two turns that share updatedAt are both announced", async () => {
  const remote = createRemoteHost();
  const watch = await watchRemote(remote);
  const updatedAt = "2026-12-14T12:00:00.000Z";
  remote.start("t1");
  remote.finish("t1", { updatedAt });
  await vi.waitFor(() => expect(watch.notices).toHaveLength(1));
  remote.start("t2");
  remote.finish("t2", { updatedAt });

  await vi.waitFor(() => expect(watch.notices).toHaveLength(2));
  expect(watch.notices[1]).toContain("Reply t2");
});

test("a turn that settles while the watch opens is announced once", async () => {
  const remote = createRemoteHost();
  remote.finish("a");
  const answer = remote.hold("fetch_agent_request");
  const watch = await watchRemote(remote, { saved: "a" });
  remote.stream({ type: "turn_completed", provider, turnId: "a" });
  remote.start("b");
  remote.finish("b");
  answer();

  await vi.waitFor(() => expect(watch.notices).toHaveLength(1));
  await flush();
  expect(watch.notices).toEqual([expect.stringContaining("Reply b")]);
  expect(await watch.savedToken()).toBe("b");
});

test("a permission resolved while the watch opens is not announced", async () => {
  const remote = createRemoteHost();
  const request = { id: "write", provider, name: "Write", kind: "tool" as const };
  remote.update({ status: "running", pendingPermissions: [request] });
  const answer = remote.hold("fetch_agent_request");
  const watch = await watchRemote(remote, { initiallyActive: true });
  const resolution = { behavior: "allow" as const };
  remote.stream({ type: "permission_resolved", provider, requestId: "write", resolution });
  answer();
  await flush();
  expect(watch.notices).toEqual([]);

  remote.update({ pendingPermissions: [] });
  remote.finish("t1");
  await vi.waitFor(() => expect(watch.notices).toEqual([expect.stringContaining("Reply t1")]));
});

test("a turn that hands off to a queued prompt waits for that prompt to finish", async () => {
  const remote = createRemoteHost();
  const watch = await watchRemote(remote);
  remote.start("t1");
  remote.stream({ type: "turn_completed", provider, turnId: "t1", nextTurnPending: true });
  await flush();
  expect(watch.notices).toEqual([]);

  remote.start("t2");
  remote.finish("t2");
  await vi.waitFor(() => expect(watch.notices).toEqual([expect.stringContaining("Reply t2")]));
});

test("a failed directory subscription reopens the watch", async () => {
  const remote = createRemoteHost();
  remote.failDirectory(1);
  const watch = await watchRemote(remote);
  // Only a working directory subscription carries the error state of an agent with no turn.
  await vi.waitFor(() => {
    remote.update({ status: "error", lastError: "Disk full", lastSettledTurnId: "failure" });
    expect(watch.notices).toHaveLength(1);
  });
  expect(watch.notices[0]).toContain("Disk full");
});

test("an older host with a queued prompt is not mistaken for a finished one", async () => {
  const remote = createRemoteHost({ legacy: true });
  remote.queuePrompt();
  const watch = await watchRemote(remote, { saved: "remote:2026-12-13T00:00:00.000Z" });
  expect(watch.notices).toEqual([]);

  remote.start("t1");
  remote.finish("t1");
  await vi.waitFor(() => expect(watch.notices).toEqual([expect.stringContaining("Reply t1")]));
});

test("renaming an idle agent on an older host announces nothing", async () => {
  const remote = createRemoteHost({ legacy: true });
  const watch = await watchRemote(remote);
  remote.start("t1");
  remote.finish("t1");
  await vi.waitFor(() => expect(watch.notices).toHaveLength(1));
  const token = await watch.savedToken();

  remote.update({ title: "Renamed" });
  // The host repeats a terminal frame; it still belongs to the turn that was already announced.
  remote.stream({ type: "turn_completed", provider, turnId: "t1" });
  await flush();
  expect(watch.notices).toHaveLength(1);
  expect(await watch.savedToken()).toBe(token);
});

test("a saved token from an older host moves to the turn id once, without a notice", async () => {
  const remote = createRemoteHost({ legacy: true });
  remote.finish("t1");
  remote.upgrade();
  const watch = await watchRemote(remote, { saved: "remote:2026-12-14T10:00:00.000Z" });
  await vi.waitFor(async () => expect(await watch.savedToken()).toBe("t1"));
  expect(watch.notices).toEqual([]);

  remote.start("t2");
  remote.finish("t2");
  await vi.waitFor(() => expect(watch.notices).toEqual([expect.stringContaining("Reply t2")]));
});
