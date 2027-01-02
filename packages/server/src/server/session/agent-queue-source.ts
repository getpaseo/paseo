import type { QueuedAgentMessagePayload, QueuedMessageSender } from "@getpaseo/protocol/messages";
import { AgentQueueCollection } from "@getpaseo/protocol/sync/resources";
import type {
  AgentMessageDelivery,
  PersistedQueuedMessage,
} from "../agent/agent-messages/index.js";
import { createMemoryCollectionBackend, type MemoryCollectionBackend } from "../sync/index.js";

export type AgentQueueBackend = MemoryCollectionBackend<
  { agentId: string },
  QueuedAgentMessagePayload,
  { held: boolean }
>;

function toQueuedMessageSender(source: PersistedQueuedMessage["source"]): QueuedMessageSender {
  if (!source) return { kind: "user" };
  switch (source.kind) {
    case "host-instruction":
      return { kind: "host_instruction", serverId: source.serverId };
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

// COMPAT(hostInstructionQueueSender): older clients reject an entire queue
// entry for an unknown sender. Keep the host label without claiming a user
// wrote the message or inventing a conversation ID.
export function projectQueueSender(
  item: QueuedAgentMessagePayload,
  supportsHost: boolean,
): QueuedAgentMessagePayload {
  if (supportsHost || item.sender.kind !== "host_instruction") return item;
  const { serverId } = item.sender;
  return { ...item, sender: { kind: "agent_message", agentId: "", serverId, title: serverId } };
}

export function projectLegacyQueueEntries<
  T extends { seq: number; value: QueuedAgentMessagePayload },
>(items: T[]): T[] {
  return items.map((item) => ({ ...item, value: projectQueueSender(item.value, false) }));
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

/**
 * The agent queue as a synced collection. Queue changes re-read only partitions someone
 * subscribes to; the rest are marked stale and re-read when a client returns.
 */
export function createAgentQueueBackend(options: {
  agentMessages: Pick<AgentMessageDelivery, "list" | "onChange">;
  onError?: (error: unknown, args: { agentId: string }) => void;
}): AgentQueueBackend {
  const { agentMessages } = options;
  return createMemoryCollectionBackend({
    resource: AgentQueueCollection,
    read: async ({ agentId }) => {
      const { held, items } = await agentMessages.list(agentId, {
        visibleOnly: true,
      });
      return { items: items.map(toQueuedAgentMessagePayload), meta: { held } };
    },
    onChange: (notify) => agentMessages.onChange((agentId) => notify({ agentId })),
    onError: options.onError,
  });
}
