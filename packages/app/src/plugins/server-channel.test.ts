import type {
  PaseoAgentAttentionEvent,
  PaseoProviderSubagentEvent,
  PaseoTerminalStreamEvent,
  PaseoWorkspaceLabelUpdate,
} from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  encodeTerminalStreamFrame,
  TerminalStreamOpcode,
} from "@getpaseo/protocol/binary-frames/terminal";
import { afterEach, expect, it, vi } from "vitest";
import { createMutableServerChannel, createServerPaseoApi } from "./server-channel";

const SUBAGENT = {
  id: "child-1",
  parentAgentId: "agent-a",
  provider: "claude",
  title: "Researcher",
  description: null,
  status: "running" as const,
  createdAt: "2026-05-16T00:00:00.000Z",
  updatedAt: "2026-05-16T00:00:00.000Z",
  toolCallId: null,
};

interface SentMessage {
  type: string;
  requestId: string;
  subscriptionId?: string;
}

const clients: DaemonClient[] = [];
const lifetimes: AbortController[] = [];
afterEach(async () => {
  for (const lifetime of lifetimes.splice(0)) lifetime.abort();
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

/** A connected client whose host accepts subscriptions and pushes what the test says. */
async function connectHost(subscriptionId: string, labels: object[] = []) {
  let open: () => void = () => {};
  let receive: (data: unknown, isBinary: boolean) => void | Promise<void> = () => {};
  const sent: SentMessage[] = [];
  const emit = (message: object) => receive(JSON.stringify({ type: "session", message }), false);
  const reply = (type: string, requestId: string) =>
    emit({ type, payload: { requestId, subscriptionId } });
  const client = new DaemonClient({
    url: "ws://subagent-host",
    clientId: `server-channel-${subscriptionId}`,
    reconnect: { enabled: false },
    transportFactory: () => ({
      send(data) {
        const frame = JSON.parse(String(data));
        if (frame.type !== "session") return;
        const message = frame.message as SentMessage;
        sent.push(message);
        if (message.type === "session.events.set_subscription.request") {
          reply("session.events.set_subscription.response", message.requestId);
        }
        if (message.type === "workspace.label.list.request") {
          emit({
            type: "workspace.label.list.response",
            payload: {
              requestId: message.requestId,
              subscriptionId,
              labels,
              sync: { mode: "snapshot", generation: "g", headSeq: 0, removals: [] },
            },
          });
        }
        if (message.type === "agent.timeline.set_subscription.request") {
          emit({
            type: "agent.timeline.set_subscription.response",
            payload: { requestId: message.requestId, subscriptionId, agentIds: ["agent-a"] },
          });
        }
        if (message.type === "subscribe_terminal_request") {
          emit({
            type: "subscribe_terminal_response",
            payload: {
              requestId: message.requestId,
              terminalId: "terminal-a",
              slot: 1,
              subscriptionId,
              error: null,
            },
          });
        }
        if (message.type === "subscription.release.request") {
          reply("subscription.release.response", message.requestId);
        }
      },
      close: () => {},
      onOpen(handler) {
        open = handler;
        return () => {};
      },
      onMessage(handler) {
        receive = handler;
        return () => {};
      },
      onClose: () => () => {},
      onError: () => () => {},
    }),
  });
  clients.push(client);
  const connecting = client.connect();
  open();
  emit({
    type: "status",
    payload: {
      status: "server_info",
      serverId: "host-a",
      features: {
        ownedSubscriptions: true,
        providerSubagents: true,
        explicitEventSubscriptions: true,
        workspaceLabels: true,
        workspaceTerminals: true,
      },
    },
  });
  await connecting;
  return {
    client,
    sent,
    upsert(title: string) {
      emit({
        type: "agent.provider_subagents.update",
        payload: { subscriptionId, kind: "upsert", subagent: { ...SUBAGENT, title } },
      });
    },
    replaceTimeline(epoch: string) {
      emit({
        type: "agent.timeline.replacement",
        payload: { subscriptionId, agentId: "agent-a", epoch },
      });
    },
    print(text: string) {
      const frame = { opcode: TerminalStreamOpcode.Output, slot: 1, payload: text };
      receive(encodeTerminalStreamFrame(frame), true);
    },
    finishAgent(agentId: string) {
      emit({
        type: "agent_attention_required",
        payload: {
          subscriptionId,
          agentId,
          reason: "finished",
          timestamp: "2026-05-16T00:00:00.000Z",
          shouldNotify: false,
        },
      });
    },
    exitTerminal() {
      emit({
        type: "terminal_stream_exit",
        payload: { terminalId: "terminal-a", subscriptionId },
      });
    },
    removeLabel(name: string) {
      emit({
        type: "workspace.label.update",
        payload: { subscriptionId, generation: "g", kind: "remove", name, seq: 1 },
      });
    },
  };
}

function follow(client: DaemonClient | null) {
  const channel = createMutableServerChannel("host-a", client);
  const lifetime = new AbortController();
  lifetimes.push(lifetime);
  const paseo = createServerPaseoApi({ channel, signal: lifetime.signal });
  const events: string[] = [];
  const record = (event: PaseoProviderSubagentEvent) =>
    events.push(event.type === "upsert" ? `upsert:${event.subagent.title}` : event.type);
  const subscription = paseo.agents.ref("agent-a").providerSubagents.subscribe(record);
  return { channel, events, subscription };
}

it("keeps a provider subagent subscription across C1 -> null -> C2", async () => {
  const c1 = await connectHost("c1");
  const c2 = await connectHost("c2");
  const { channel, events, subscription } = follow(c1.client);
  await subscription.ready;
  c1.upsert("from c1");

  channel.setClient(null);
  await vi.waitFor(() =>
    expect(c1.sent.map((message) => message.type)).toContain("subscription.release.request"),
  );
  c1.upsert("stale c1");

  channel.setClient(c2.client);
  await vi.waitFor(() => expect(events).toContain("subscription_restored"));
  c2.upsert("from c2");

  expect(events).toEqual(["upsert:from c1", "subscription_restored", "upsert:from c2"]);
});

it("subscribes to provider subagents once an offline host returns", async () => {
  const host = await connectHost("later");
  const { channel, events, subscription } = follow(null);

  channel.setClient(host.client);
  await subscription.ready;
  host.upsert("after reconnect");

  expect(events).toEqual(["upsert:after reconnect"]);
});

it("moves a workspace label subscription to the replacement client", async () => {
  const c1 = await connectHost("c1");
  const c2 = await connectHost("c2", [{ name: "Missed", color: "teal" }]);
  const channel = createMutableServerChannel("host-a", c1.client);
  const lifetime = new AbortController();
  lifetimes.push(lifetime);
  const paseo = createServerPaseoApi({ channel, signal: lifetime.signal });
  const updates: PaseoWorkspaceLabelUpdate[] = [];
  const subscription = paseo.workspaces.labels.subscribe((update) => updates.push(update));
  await subscription.ready;

  channel.setClient(c2.client);
  await vi.waitFor(() => expect(updates.map((u) => u.type)).toEqual(["subscription_restored"]));
  await vi.waitFor(() =>
    expect(c1.sent.map((message) => message.type)).toContain("subscription.release.request"),
  );
  c1.removeLabel("stale c1");
  c2.removeLabel("Missed");

  expect(updates).toEqual([
    { type: "subscription_restored", labels: [{ name: "Missed", color: "teal" }] },
    { type: "remove", name: "Missed" },
  ]);
});

it("moves an agent attention subscription to the replacement client", async () => {
  const c1 = await connectHost("c1");
  const c2 = await connectHost("c2");
  const channel = createMutableServerChannel("host-a", c1.client);
  const lifetime = new AbortController();
  lifetimes.push(lifetime);
  const paseo = createServerPaseoApi({ channel, signal: lifetime.signal });
  const events: string[] = [];
  const record = (event: PaseoAgentAttentionEvent) =>
    events.push(event.type === "attention" ? event.agentId : event.error);
  const subscription = paseo.agents.subscribeAttention(record);
  await subscription.ready;
  c1.finishAgent("from-c1");

  channel.setClient(c2.client);
  await vi.waitFor(() => expect(sentTypes(c1)).toContain("subscription.release.request"));
  await vi.waitFor(() =>
    expect(sentTypes(c2)).toContain("session.events.set_subscription.request"),
  );
  c1.finishAgent("stale-c1");
  c2.finishAgent("from-c2");

  expect(events).toEqual(["from-c1", "from-c2"]);
});

it("moves a timeline subscription to the replacement client", async () => {
  const c1 = await connectHost("c1");
  const c2 = await connectHost("c2");
  const channel = createMutableServerChannel("host-a", c1.client);
  const lifetime = new AbortController();
  lifetimes.push(lifetime);
  const paseo = createServerPaseoApi({ channel, signal: lifetime.signal });
  const events: string[] = [];
  const subscription = paseo.agents.ref("agent-a").timeline.subscribe(({ event }) => {
    events.push(event.type === "replacement" ? event.epoch : event.type);
  });
  await subscription.ready;
  c1.replaceTimeline("from c1");

  channel.setClient(c2.client);
  await vi.waitFor(() => expect(events).toContain("subscription_restored"));
  c1.replaceTimeline("stale c1");
  c2.replaceTimeline("from c2");
  await subscription.release();

  expect(events).toEqual(["from c1", "subscription_restored", "from c2"]);
  expect(c2.sent.map((message) => message.type)).toContain("subscription.release.request");
});

function followTerminal(client: DaemonClient) {
  const channel = createMutableServerChannel("host-a", client);
  const lifetime = new AbortController();
  lifetimes.push(lifetime);
  const paseo = createServerPaseoApi({ channel, signal: lifetime.signal });
  const events: string[] = [];
  const record = (event: PaseoTerminalStreamEvent) =>
    events.push(event.type === "output" ? new TextDecoder().decode(event.data) : event.type);
  const subscription = paseo.terminals.ref("terminal-a").subscribe(record);
  return { channel, events, subscription };
}

const sentTypes = (host: { sent: SentMessage[] }) => host.sent.map((message) => message.type);

it("moves a terminal stream to the replacement client", async () => {
  const c1 = await connectHost("c1");
  const c2 = await connectHost("c2");
  const { channel, events, subscription } = followTerminal(c1.client);
  await subscription.ready;
  c1.print("from c1");

  channel.setClient(c2.client);
  await vi.waitFor(() => expect(sentTypes(c1)).toContain("subscription.release.request"));
  await vi.waitFor(() => expect(sentTypes(c2)).toContain("subscribe_terminal_request"));
  c1.print("stale c1");
  c2.print("from c2");

  expect(events).toEqual(["from c1", "from c2"]);
});

it("does not follow an exited terminal to the replacement client", async () => {
  const c1 = await connectHost("c1");
  const c2 = await connectHost("c2");
  const { channel, events, subscription } = followTerminal(c1.client);
  await subscription.ready;

  c1.exitTerminal();
  await vi.waitFor(() => expect(sentTypes(c1)).toContain("subscription.release.request"));
  channel.setClient(c2.client);

  expect(events).toEqual(["exit"]);
  expect(sentTypes(c2)).not.toContain("subscribe_terminal_request");
});
