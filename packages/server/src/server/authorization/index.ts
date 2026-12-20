import type { SessionInboundMessage, SessionOutboundMessage } from "../messages.js";
import { DAEMON_PERMISSIONS, type DaemonPermission } from "@getpaseo/protocol/messages";
import {
  type PermissionRequirement,
  requiredPermissionForInbound,
  requiredPermissionForOutbound,
} from "./operation-permissions.js";

export { DAEMON_PERMISSIONS, type DaemonPermission };

const daemonPermissionSet: ReadonlySet<string> = new Set(DAEMON_PERMISSIONS);

export function isDaemonPermission(value: string): value is DaemonPermission {
  return daemonPermissionSet.has(value);
}

export function parseDaemonPermissions(values: readonly string[]): DaemonPermission[] {
  const permissions = [...new Set(values)];
  if (!permissions.every(isDaemonPermission)) throw new Error("Invalid daemon permission");
  return permissions;
}

export const OWNER_PERMISSIONS: readonly DaemonPermission[] = DAEMON_PERMISSIONS;

export const PRESET_SERVICE_ACCOUNTS = Object.freeze({
  system: Object.freeze({
    label: "System",
    permissions: Object.freeze([...OWNER_PERMISSIONS]),
  }),
  schedule: Object.freeze({
    label: "Schedule",
    permissions: Object.freeze([...OWNER_PERMISSIONS]),
  }),
  hub: Object.freeze({
    label: "Paseo Hub",
    permissions: Object.freeze(["hub.execute"] as const),
  }),
});

export type DaemonCallerTransport = "local_ipc" | "direct" | "relay" | "hub";

export interface DaemonCallOrigin {
  sessionId?: string;
  agentId?: string;
  scheduleId?: string;
  transport?: DaemonCallerTransport;
}

export interface DaemonCaller {
  accountId: string;
  permissions?: readonly DaemonPermission[];
  origin?: DaemonCallOrigin;
}

export class PermissionCeilingError extends Error {
  readonly missingPermissions: readonly DaemonPermission[];

  constructor(missingPermissions: readonly DaemonPermission[], message?: string) {
    super(message ?? `Caller lacks permission to grant: ${missingPermissions.join(", ")}`);
    this.name = "PermissionCeilingError";
    this.missingPermissions = missingPermissions;
  }
}

/** Reject any requested permission that falls outside the caller's effective permission ceiling. */
export function assertPermissionsWithinCeiling(
  requested: readonly DaemonPermission[],
  ceiling: readonly DaemonPermission[],
): void {
  const held = new Set(ceiling);
  const missing = [...new Set(requested.filter((permission) => !held.has(permission)))];
  if (missing.length > 0) {
    throw new PermissionCeilingError(missing);
  }
}

export class SessionAuthorization {
  private permissions: ReadonlySet<DaemonPermission>;

  constructor(permissions: readonly DaemonPermission[]) {
    this.permissions = new Set(permissions);
  }

  allowsInbound(message: Pick<SessionInboundMessage, "type">): boolean {
    return this.allows(requiredPermissionForInbound(message.type));
  }

  allowsOutbound(message: SessionOutboundMessage): boolean {
    return this.allows(requiredPermissionForOutbound(message));
  }

  replacePermissions(permissions: readonly DaemonPermission[]): void {
    this.permissions = new Set(permissions);
  }

  listPermissions(): DaemonPermission[] {
    return [...this.permissions];
  }

  allowsPermission(permission: DaemonPermission): boolean {
    return this.permissions.has(permission);
  }

  allowsRequirement(requirement: PermissionRequirement): boolean {
    return this.allows(requirement);
  }

  private allows(requirement: PermissionRequirement): boolean {
    if (requirement === null) return true;
    if (typeof requirement === "string") return this.permissions.has(requirement);
    if (Array.isArray(requirement)) {
      return requirement.some((permission) => this.permissions.has(permission));
    }
    return (requirement as { readonly all: readonly DaemonPermission[] }).all.every((permission) =>
      this.permissions.has(permission),
    );
  }
}

const LEGACY_HUB_EXECUTION_SCOPE = "hub.execution.*";

export function permissionsForLegacyHubScopes(
  scopes: readonly string[],
): readonly DaemonPermission[] {
  // COMPAT(semanticHubPermissions): added in v0.7, remove after Hub enrollment uses permissions.
  return scopes.includes(LEGACY_HUB_EXECUTION_SCOPE) ? ["hub.execute"] : [];
}
