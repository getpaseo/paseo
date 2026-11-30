import {
  AgentQueueResource,
  type AgentQueueState,
  type QueuedAgentMessagePayload,
  type QueuedMessageSender,
} from "@getpaseo/protocol/messages";
import type { AgentManager } from "../agent/agent-manager.js";
import type {
  AgentMessageDelivery,
  PersistedQueuedMessage,
} from "../agent/agent-messages/index.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import { createSyncedResourceSource, type SyncedResourceSource } from "./synced-resource/index.js";

export type AgentQueueSource = SyncedResourceSource<{ agentId: string }, AgentQueueState>;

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

export function createAgentQueueSource(options: {
  agentMessages: Pick<AgentMessageDelivery, "list" | "onChange">;
  agentManager: Pick<AgentManager, "getAgent">;
  agentStorage: Pick<AgentStorage, "get">;
  onError?: (error: unknown, scope: { agentId: string }) => void;
}): AgentQueueSource {
  const { agentMessages, agentManager, agentStorage, onError } = options;
  return createSyncedResourceSource({
    resource: AgentQueueResource,
    read: async ({ agentId }) => {
      const { held, items } = await agentMessages.list(agentId);
      return {
        held,
        items: items.map(toQueuedAgentMessagePayload),
      };
    },
    shouldNotify: async ({ agentId }) => {
      const [record, agent] = await Promise.all([
        agentStorage.get(agentId),
        Promise.resolve(agentManager.getAgent(agentId)),
      ]);
      return !(agent?.internal || record?.internal);
    },
    onChange: (notify) => agentMessages.onChange((agentId) => notify({ agentId })),
    onError,
  });
}
