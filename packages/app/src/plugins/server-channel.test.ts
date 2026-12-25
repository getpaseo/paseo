import type { PaseoProviderSubagentEvent } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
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

/** A connected client whose host accepts event subscriptions and pushes what the test says. */
async function connectHost(subscriptionId: string) {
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
      features: { ownedSubscriptions: true, providerSubagents: true },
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
