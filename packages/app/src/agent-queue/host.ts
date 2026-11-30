import type {
  PaseoAgentQueuePromoteResult,
  PaseoAgentQueueState,
  PaseoAgentQueueWithdrawResult,
} from "@getpaseo/client";
import type { ActiveTurnBehavior, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { createAgentQueueModel, type AgentQueueModel } from "./model";

interface AgentQueueClient {
  getLastServerInfoMessage(): { features?: { agentMessageQueue?: boolean } | null } | null;
  listAgentQueue(agentId: string): Promise<PaseoAgentQueueState>;
  withdrawAgentQueueItem(
    agentId: string,
    messageId: string,
  ): Promise<PaseoAgentQueueWithdrawResult>;
  promoteAgentQueueItem(
    agentId: string,
    messageId: string,
    activeTurnBehavior: ActiveTurnBehavior,
  ): Promise<PaseoAgentQueuePromoteResult>;
  observeAgentQueue(): {
    subscribe(observer: {
      snapshot(): void;
      update(message: SessionOutboundMessage): void;
      error(error: unknown): void;
    }): unknown;
    release(): Promise<void>;
  };
}

interface AgentQueueHost {
  getClient(): AgentQueueClient | null;
  subscribe(listener: () => void): () => void;
}

function hostFor(serverId: string): AgentQueueHost {
  const host = getHostRuntimeStore();
  return {
    getClient: () => host.getSnapshot(serverId)?.client ?? null,
    subscribe: (listener) => host.subscribe(serverId, listener),
  };
}

export function createHostAgentQueueModel(
  serverId: string,
  agentId: string,
  host: AgentQueueHost = hostFor(serverId),
): AgentQueueModel {
  let client: AgentQueueClient | null = null;
  const connected = () => {
    if (!client) throw new Error("Host disconnected");
    return client;
  };
  return createAgentQueueModel({
    list: async () => connected().listAgentQueue(agentId),
    withdraw: async (messageId) => connected().withdrawAgentQueueItem(agentId, messageId),
    promote: async (messageId, activeTurnBehavior) =>
      connected().promoteAgentQueueItem(agentId, messageId, activeTurnBehavior),
    observe: ({ snapshot, update, disconnected, failed }) => {
      let release: (() => void) | undefined;
      let currentObservation: ReturnType<AgentQueueClient["observeAgentQueue"]> | undefined;
      const sync = () => {
        const candidate = host.getClient();
        // The runtime keeps the client across reconnects, but clears server info until handshake.
        const next = candidate?.getLastServerInfoMessage() ? candidate : null;
        if (next === client) return;
        const previousRelease = release;
        client = next;
        release = undefined;
        disconnected();
        previousRelease?.();
        if (!client) return;
        // COMPAT(agentMessageQueue): added in v0.18.2, remove gate after 2027-06-01.
        if (client.getLastServerInfoMessage()?.features?.agentMessageQueue !== true) {
          update({ held: false, items: [] });
          return;
        }
        const observedClient = client;
        const observation = client.observeAgentQueue();
        currentObservation = observation;
        const isCurrent = () => client === observedClient && currentObservation === observation;
        observation.subscribe({
          snapshot: () => {
            if (isCurrent()) snapshot();
          },
          update: (message) => {
            if (
              isCurrent() &&
              message.type === "agent.queue.update" &&
              message.payload.agentId === agentId
            ) {
              update({ held: message.payload.held, items: message.payload.items });
            }
          },
          error: () => {
            if (isCurrent()) failed();
          },
        });
        release = () => {
          if (currentObservation === observation) currentObservation = undefined;
          void observation
            .release()
            .catch((error: unknown) =>
              console.error("Agent queue subscription cleanup failed", error),
            );
        };
      };
      const unsubscribe = host.subscribe(sync);
      sync();
      return () => {
        unsubscribe();
        client = null;
        release?.();
      };
    },
  });
}
