import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";

/** How a session authenticated or failed to authenticate at the daemon boundary. */
export type PluginAccessAuthMethod =
  | "local_credential"
  | "password"
  | "unprotected"
  | "header_bearer"
  | "hub"
  | "plugin"
  | "device_key"
  | "invite";

/** Daemon account snapshot delivered to plugin handlers and hooks. */
export interface PluginAccount {
  readonly id: string;
  readonly service: boolean;
  readonly label: string;
  readonly permissions: readonly DaemonPermission[];
  readonly metadata: Readonly<Record<string, JsonValue>>;
}

/** Where a plugin RPC call, subscription, or hook originated. */
export interface PluginCallOrigin {
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly scheduleId?: string;
  readonly transport?: "local_ipc" | "direct" | "relay" | "hub" | "plugin";
}
