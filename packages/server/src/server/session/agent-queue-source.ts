import type {
  AgentQueueMeta,
  AgentQueueReadiness,
  QueuedAgentMessagePayload,
  QueuedMessageSender,
} from "@getpaseo/protocol/messages";
import { AgentQueueCollection } from "@getpaseo/protocol/sync/resources";
import {
  computeSteerEligibleAt,
  type AgentMessageDelivery,
  type PersistedQueuedMessage,
} from "../agent/agent-messages/index.js";
import { createMemoryCollectionBackend, type MemoryCollectionBackend } from "../sync/index.js";

export type AgentQueueBackend = MemoryCollectionBackend<
  { agentId: string },
  QueuedAgentMessagePayload,
  AgentQueueMeta
>;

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
    case "system":
      return {
        kind: "system",
        label: source.label,
      };
  }
}

export function toQueuedAgentMessagePayload(
  record: PersistedQueuedMessage,
): QueuedAgentMessagePayload {
  const computedSteerEligibleAt =
    record.urgency !== null
      ? null
      : computeSteerEligibleAt({
          enqueuedAt: record.enqueuedAt,
          deliveryClass: record.deliveryClass,
          maxQueueWaitMs: record.maxQueueWaitMs,
          originTransport: record.originTransport,
          hasSource: record.source !== null,
          hasRemoteServerId: Boolean(
            record.source && "serverId" in record.source && record.source.serverId,
          ),
          isChangeRequestUpdate: record.source?.kind === "change-request-update",
          isHeld: record.held,
          hasProviderSwitch: Boolean(record.providerSwitch),
          hasSessionMode: record.sessionMode !== undefined,
        });
  const hasExplicitPolicy =
    record.deliveryClass !== undefined ||
    record.maxQueueWaitMs !== undefined ||
    record.originTransport !== undefined;
  const steerEligibleAt =
    hasExplicitPolicy || computedSteerEligibleAt !== null ? computedSteerEligibleAt : undefined;
  return {
    id: record.id,
    seq: record.seq,
    enqueuedAt: record.enqueuedAt,
    text: record.text,
    ...(record.attachments.length > 0 ? { attachments: record.attachments } : {}),
    ...(record.providerSwitch ? { providerSwitch: record.providerSwitch } : {}),
    ...(record.deliveryClass !== undefined ? { deliveryClass: record.deliveryClass } : {}),
    ...(record.maxQueueWaitMs !== undefined ? { maxQueueWaitMs: record.maxQueueWaitMs } : {}),
    ...(steerEligibleAt !== undefined ? { steerEligibleAt } : {}),
    ...(record.originTransport !== undefined ? { originTransport: record.originTransport } : {}),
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
  getReadiness?: (
    agentId: string,
  ) => AgentQueueReadiness | undefined | Promise<AgentQueueReadiness | undefined>;
  onReadinessChange?: (notify: (agentId: string) => void) => () => void;
  onError?: (error: unknown, args: { agentId: string }) => void;
}): AgentQueueBackend {
  const { agentMessages, getReadiness, onReadinessChange } = options;
  return createMemoryCollectionBackend({
    resource: AgentQueueCollection,
    read: async ({ agentId }) => {
      const { held, items } = await agentMessages.list(agentId);
      const readiness = await getReadiness?.(agentId);
      return {
        items: items.map(toQueuedAgentMessagePayload),
        meta: readiness ? { held, readiness } : { held },
      };
    },
    onChange: (notify) => {
      const unsubscribeQueue = agentMessages.onChange((agentId) => notify({ agentId }));
      const unsubscribeReadiness = onReadinessChange?.((agentId) => notify({ agentId }));
      return () => {
        unsubscribeQueue();
        unsubscribeReadiness?.();
      };
    },
    onError: options.onError,
  });
}
