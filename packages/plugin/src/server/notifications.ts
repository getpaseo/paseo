import type { JsonValue } from "@getpaseo/protocol/agent-types";

export type PluginNotificationOpenTarget =
  | { type: "agent"; agentId: string }
  | { type: "workspace"; workspaceId: string }
  | { type: "screen"; screenId: string; params?: Record<string, string> };

export interface PluginNotificationSendInput {
  title: string;
  body: string;
  /**
   * A key already `sent` in the last 60 s is dropped as deduplicated. Keys are compared per agent
   * when `open` targets an agent, and across the plugin otherwise.
   */
  key?: string;
  /** Declarative navigation on tap when no client `onNotificationOpen` handler handles it. */
  open?: PluginNotificationOpenTarget;
  /** JSON payload delivered to `client.onNotificationOpen` on tap (<= 1024 UTF-8 bytes). */
  data?: Record<string, JsonValue>;
}

export type PluginNotificationSendResult =
  | { status: "sent"; notificationId: string }
  /** Nothing was raised or pushed, and `key` stays free for a later send. */
  | { status: "suppressed"; reason: "focused" }
  | { status: "deduplicated" }
  | { status: "rate_limited" };

export interface PluginNotifications {
  send(input: PluginNotificationSendInput): Promise<PluginNotificationSendResult>;
}
