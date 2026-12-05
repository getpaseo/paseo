import { queuedMessageFirstLine, summarizeAgentQueue } from "@getpaseo/protocol/agent-queue";
import type { QueuedAgentMessagePayload, QueuedMessageSender } from "@getpaseo/protocol/messages";
import type { AgentMessageDelivery } from "./delivery.js";
import type { PersistedQueuedMessage } from "./store.js";

function toQueuedMessageSender(source: PersistedQueuedMessage["source"]): QueuedMessageSender {
  if (!source) return { kind: "user" };
  switch (source.kind) {
    case "agent-message":
      return {
        kind: "agent_message",
        agentId: source.agentId,
        ...(source.serverId ? { serverId: source.serverId } : {}),
        ...(source.title ? { title: source.title } : {}),
      };
    case "agent-notification":
      return {
        kind: "agent_notification",
        agentId: source.agentId,
        ...(source.serverId ? { serverId: source.serverId } : {}),
        ...(source.title ? { title: source.title } : {}),
        event: source.event,
      };
    case "change-request-update":
      return {
        kind: "change_request_update",
        url: source.url,
      };
  }
}

export function toQueuedAgentMessagePayload(
  record: PersistedQueuedMessage,
): QueuedAgentMessagePayload {
  return {
    id: record.id,
    seq: record.seq,
    enqueuedAt: record.enqueuedAt,
    text: record.text,
    ...(record.attachments.length > 0 ? { attachments: record.attachments } : {}),
    ...(record.providerSwitch ? { providerSwitch: record.providerSwitch } : {}),
    sender: toQueuedMessageSender(record.source),
    held: record.held,
    state: record.state,
  };
}

export async function readAgentQueueSummary(delivery: AgentMessageDelivery, agentId: string) {
  const { held, items } = await delivery.list(agentId);
  return summarizeAgentQueue({ held, items: items.map(toQueuedAgentMessagePayload) });
}

export async function readHeldQueueFirstLines(delivery: AgentMessageDelivery, agentId: string) {
  // The Stop listener sets the phase synchronously and schedules the store write before
  // interruption. The store read waits behind that write for the same recipient.
  const { held, items } = await delivery.list(agentId);
  return held
    ? items.filter((item) => item.held).map((item) => queuedMessageFirstLine(item.text))
    : [];
}
