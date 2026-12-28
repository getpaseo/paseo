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
> & {
  /** Keeps a row from clients that already show the message as sending. Returns the undo. */
  hide(args: { agentId: string; messageId: string }): () => void;
  /** True while `messageId` is hidden from clients during its initial send wait. */
  isHidden(messageId: string): boolean;
};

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

/**
 * The agent queue as a synced collection. Queue changes re-read only partitions someone
 * subscribes to; the rest are marked stale and re-read when a client returns.
 */
export function createAgentQueueBackend(options: {
  agentMessages: Pick<AgentMessageDelivery, "list" | "onChange">;
  onError?: (error: unknown, args: { agentId: string }) => void;
}): AgentQueueBackend {
  const { agentMessages } = options;
  const hidden = new Set<string>();
  const revealed = new Set<(args: { agentId: string }) => void>();
  const backend = createMemoryCollectionBackend({
    resource: AgentQueueCollection,
    read: async ({ agentId }) => {
      const { held, items } = await agentMessages.list(agentId);
      const visible = items.filter((item) => !hidden.has(item.id));
      return { items: visible.map(toQueuedAgentMessagePayload), meta: { held } };
    },
    onChange: (notify) => {
      revealed.add(notify);
      const unsubscribe = agentMessages.onChange((agentId) => notify({ agentId }));
      return () => {
        revealed.delete(notify);
        unsubscribe();
      };
    },
    onError: options.onError,
  });
  return {
    ...backend,
    hide({ agentId, messageId }) {
      hidden.add(messageId);
      return () => {
        hidden.delete(messageId);
        for (const notify of revealed) notify({ agentId });
      };
    },
    isHidden(messageId) {
      return hidden.has(messageId);
    },
  };
}
