import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";

/**
 * Principal identity passed to server plugin hooks, RPC handlers, and subscription handlers.
 *
 * Note: `metadata` is writable by any `access.manage` holder, so plugins treating metadata
 * fields as authority trust access managers.
 */
export interface PluginAccount {
  readonly id: string;
  readonly service: boolean;
  readonly label: string;
  readonly permissions: readonly DaemonPermission[];
  readonly metadata: Readonly<Record<string, JsonValue>>;
}

/** Execution provenance for the operation that triggered a hook or plugin RPC call. */
export interface PluginCallOrigin {
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly scheduleId?: string;
  readonly transport?: "local_ipc" | "direct" | "relay" | "hub";
}
