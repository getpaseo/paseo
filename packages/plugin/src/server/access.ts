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

/** Stable lifecycle reason reported by `access.session.close.after`. */
export type PluginAccessSessionCloseReason =
  | "disconnect"
  | "evicted"
  | "revoked"
  | "policy_changed";

/** Structured rule that denied a request in `access.denied.after`. */
export type PluginAccessRequirement =
  | { readonly kind: "any_permission"; readonly permissions: readonly DaemonPermission[] }
  | { readonly kind: "all_permissions"; readonly permissions: readonly DaemonPermission[] }
  | { readonly kind: "proven_device" }
  | { readonly kind: "owner_account" }
  | { readonly kind: "authenticated_account" };

/** Where a plugin RPC call, subscription, or hook originated. */
export interface PluginCallOrigin {
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly scheduleId?: string;
  readonly transport?: "local_ipc" | "direct" | "relay" | "hub" | "plugin";
}
