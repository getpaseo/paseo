import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { DaemonClient } from "../daemon-client.js";
import type { Own } from "../connection/index.js";
import { followSubscription, type FollowedSubscription } from "../followed-subscription/index.js";
import { requireHostFeature } from "../host-features/index.js";

export type PaseoAgentAttentionSubscription = FollowedSubscription;

export type PaseoAgentAttentionEvent =
  | {
      readonly type: "attention";
      readonly agentId: string;
      readonly reason: "finished" | "error" | "permission";
      readonly timestamp: string;
    }
  /** The subscription failed and was released. */
  | { readonly type: "error"; readonly error: string };

/** @package */
export function subscribeAgentAttention(input: {
  client: DaemonClient;
  own: Own;
  listener: (event: PaseoAgentAttentionEvent) => void;
}): PaseoAgentAttentionSubscription {
  const { client, own, listener } = input;
  // An older host accepts the listener and then sends it nothing.
  // COMPAT(explicitEventSubscriptions): added in v0.8.0, remove gate after 2027-03-09.
  requireHostFeature(
    client,
    "explicitEventSubscriptions",
    "Update the host to subscribe to agent attention.",
  );
  return own(() =>
    followSubscription<unknown, PaseoAgentAttentionEvent>({
      // Without `notifications`, the host keeps choosing an app to show the in-app notification.
      observation: client.observeEvents(["agent_attention_required"]),
      events: {
        // What happened while disconnected is not replayed.
        restored: () => null,
        update: toAttentionEvent,
        failed: (error) => ({ type: "error", error }),
      },
      handler: listener,
      reportError: (error) => console.error("Agent attention subscription failed", error),
    }),
  );
}

/** Rebuilds the event so no wire or notification field reaches the listener. */
function toAttentionEvent(message: SessionOutboundMessage): PaseoAgentAttentionEvent | null {
  if (message.type !== "agent_attention_required") return null;
  const { agentId, reason, timestamp } = message.payload;
  return { type: "attention", agentId, reason, timestamp };
}
