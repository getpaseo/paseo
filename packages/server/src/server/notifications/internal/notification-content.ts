import type { NotificationKind } from "@getpaseo/protocol/notification-preferences";
import {
  isPushEligibleAttentionReason,
  type AttentionFocusTarget,
} from "../../agent-attention-policy.js";
import type { SessionOutboundMessage } from "../../messages.js";
import type { PushPayload } from "../../push/index.js";

type Event<Type extends SessionOutboundMessage["type"]> = Extract<
  SessionOutboundMessage,
  { type: Type }
>;
type AgentAttentionEvent = Event<"agent_attention_required">;

/** The daemon events that can notify a person. */
export type NotificationEvent =
  | (AgentAttentionEvent & {
      payload: { notification: NonNullable<AgentAttentionEvent["payload"]["notification"]> };
    })
  | Event<"terminal_attention_required">
  | Event<"plugin.notification">;

interface NotificationContent {
  /** What someone may already be looking at, so that they need no notification. */
  focusTarget: AttentionFocusTarget | null;
  pushEligible: boolean;
  /** Which preference mutes it. */
  kind: NotificationKind;
  push: PushPayload;
}

/** Derives everything about a notification from its event, so what is authorized is what is sent. */
export function notificationContentOf(event: NotificationEvent): NotificationContent {
  switch (event.type) {
    case "agent_attention_required": {
      const { agentId, reason, notification } = event.payload;
      return {
        focusTarget: { kind: "agent", id: agentId },
        pushEligible: isPushEligibleAttentionReason(reason),
        kind: { kind: "agent", reason },
        push: notification,
      };
    }
    case "terminal_attention_required": {
      const { serverId, terminalId, cwd, workspaceId, reason, title, body } = event.payload;
      return {
        focusTarget: { kind: "terminal", id: terminalId },
        pushEligible: true,
        kind: { kind: "terminal", reason },
        push: {
          title,
          body,
          data: { serverId, terminalId, cwd, ...(workspaceId ? { workspaceId } : {}) },
        },
      };
    }
    case "plugin.notification": {
      const { serverId, pluginId, notificationId, title, body, open, data } = event.payload;
      return {
        focusTarget:
          open?.type === "agent" && "agentId" in open ? { kind: "agent", id: open.agentId } : null,
        pushEligible: true,
        kind: { kind: "plugin", pluginId },
        push: {
          title,
          body,
          data: {
            kind: "plugin",
            serverId,
            pluginId,
            notificationId,
            ...(open ? { open } : {}),
            ...(data ? { data } : {}),
          },
        },
      };
    }
  }
}
