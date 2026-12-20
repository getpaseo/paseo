import type { PluginAccount, PluginCallOrigin } from "@getpaseo/plugin/server";
import type { SessionInboundMessage, SessionOutboundMessage } from "../messages.js";
import { DAEMON_PERMISSIONS, type DaemonPermission } from "@getpaseo/protocol/messages";
import {
  type PermissionRequirement,
  requiredPermissionForInbound,
  requiredPermissionForOutbound,
} from "./operation-permissions.js";
import {
  isPathWithinScopePrefix,
  normalizeScopePath,
  normalizeSessionScope,
  scopeAllowsLocation,
  scopeAllowsPath,
  scopeAllowsProject,
  scopeAllowsWorkspace,
  toWireSessionScope,
  type NormalizedSessionScope,
  type ProjectScopeTarget,
  type ScopedLocationTarget,
  type SessionScope,
  type WireSessionScope,
  type WorkspaceScopeTarget,
} from "./session-scope.js";

export {
  DAEMON_PERMISSIONS,
  isPathWithinScopePrefix,
  normalizeScopePath,
  normalizeSessionScope,
  toWireSessionScope,
  type DaemonPermission,
  type NormalizedSessionScope,
  type ProjectScopeTarget,
  type ScopedLocationTarget,
  type SessionScope,
  type WireSessionScope,
  type WorkspaceScopeTarget,
};
export { intersectSessionScopes } from "./session-scope.js";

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

/** Intersects live permissions with an optional session ceiling. */
export function intersectPermissions(
  permissions: readonly DaemonPermission[],
  ceiling?: readonly DaemonPermission[],
): DaemonPermission[] {
  if (!ceiling) return [...permissions];
  return permissions.filter((permission) => ceiling.includes(permission));
}

/** Fallback account for daemon-initiated operations and plugin hooks without a human/service actor. */
export const SYSTEM_PLUGIN_ACCOUNT: PluginAccount = Object.freeze({
  id: "system",
  service: true,
  label: "System",
  permissions: Object.freeze([] as DaemonPermission[]),
  metadata: Object.freeze({}),
});

/** Synthetic service account for daemon-owned schedule executions (no access-store row). */
export const SCHEDULE_PLUGIN_ACCOUNT: PluginAccount = Object.freeze({
  id: "schedule",
  service: true,
  label: "Schedule",
  permissions: Object.freeze([] as DaemonPermission[]),
  metadata: Object.freeze({}),
});

/** Resolves built-in service accounts that intentionally have no row in the access store. */
export function resolveBuiltinServiceAccount(accountId: string): PluginAccount | null {
  if (accountId === SYSTEM_PLUGIN_ACCOUNT.id) return SYSTEM_PLUGIN_ACCOUNT;
  if (accountId === SCHEDULE_PLUGIN_ACCOUNT.id) return SCHEDULE_PLUGIN_ACCOUNT;
  return null;
}

export const EMPTY_PLUGIN_ORIGIN: PluginCallOrigin = Object.freeze({});

/** Concrete caller identity carried through daemon operations to plugin hooks and managers. */
export interface DaemonCaller {
  readonly account: PluginAccount;
  readonly origin: PluginCallOrigin;
}

export const SYSTEM_PLUGIN_CALLER: DaemonCaller = Object.freeze({
  account: SYSTEM_PLUGIN_ACCOUNT,
  origin: EMPTY_PLUGIN_ORIGIN,
});

/** Normalizes an optional lifecycle emit context into a concrete `DaemonCaller`. */
export function toDaemonCaller(
  context: { account?: PluginAccount; origin?: PluginCallOrigin } | undefined,
): DaemonCaller {
  return {
    account: context?.account ?? SYSTEM_PLUGIN_ACCOUNT,
    origin: context?.origin ?? EMPTY_PLUGIN_ORIGIN,
  };
}

function intersectOrigins(left: PluginCallOrigin, right: PluginCallOrigin): PluginCallOrigin {
  const shared: {
    sessionId?: string;
    agentId?: string;
    scheduleId?: string;
    transport?: PluginCallOrigin["transport"];
  } = {};
  if (left.sessionId !== undefined && left.sessionId === right.sessionId) {
    shared.sessionId = left.sessionId;
  }
  if (left.agentId !== undefined && left.agentId === right.agentId) {
    shared.agentId = left.agentId;
  }
  if (left.scheduleId !== undefined && left.scheduleId === right.scheduleId) {
    shared.scheduleId = left.scheduleId;
  }
  if (left.transport !== undefined && left.transport === right.transport) {
    shared.transport = left.transport;
  }
  return shared;
}

/**
 * Combines two callers monotonically. Matching accounts retain the account with intersected
 * permissions and only shared origin fields; distinct accounts downgrade to `"system"` with the
 * intersection of permissions.
 */
export function intersectDaemonCallers(left: DaemonCaller, right: DaemonCaller): DaemonCaller {
  const permissions = intersectPermissions(left.account.permissions, right.account.permissions);
  if (left.account.id === right.account.id) {
    return {
      account: { ...left.account, permissions },
      origin: intersectOrigins(left.origin, right.origin),
    };
  }
  return {
    account: { ...SYSTEM_PLUGIN_ACCOUNT, permissions },
    origin: EMPTY_PLUGIN_ORIGIN,
  };
}

export class SessionAuthorization {
  private permissions: ReadonlySet<DaemonPermission>;
  private scope: SessionScope | undefined;
  private normalizedScope: NormalizedSessionScope | undefined;

  constructor(permissions: readonly DaemonPermission[], scope?: SessionScope) {
    this.permissions = new Set(permissions);
    this.replaceScope(scope);
  }

  allowsInbound(message: Pick<SessionInboundMessage, "type">): boolean {
    return this.checkInbound(message).allowed;
  }

  checkInbound(
    message: Pick<SessionInboundMessage, "type">,
  ): { allowed: true } | { allowed: false; requirement: PermissionRequirement } {
    const requirement = requiredPermissionForInbound(message.type);
    return this.allows(requirement) ? { allowed: true } : { allowed: false, requirement };
  }

  allowsOutbound(message: SessionOutboundMessage): boolean {
    return this.allows(requiredPermissionForOutbound(message));
  }

  replacePermissions(permissions: readonly DaemonPermission[]): void {
    this.permissions = new Set(permissions);
  }

  replaceScope(scope: SessionScope | null | undefined): void {
    this.scope = toWireSessionScope(scope ?? undefined) ?? undefined;
    this.normalizedScope = normalizeSessionScope(this.scope);
  }

  getScope(): SessionScope | undefined {
    return this.scope ? (toWireSessionScope(this.scope) ?? undefined) : undefined;
  }

  hasScope(): boolean {
    return this.normalizedScope !== undefined;
  }

  hasProjectOrWorkspaceConstraint(): boolean {
    return (
      this.normalizedScope !== undefined &&
      (this.normalizedScope.projectIds !== undefined ||
        this.normalizedScope.workspaceIds !== undefined)
    );
  }

  allowsPath(candidatePath: string): boolean {
    return scopeAllowsPath(this.normalizedScope, candidatePath);
  }

  allowsProject(project: ProjectScopeTarget): boolean {
    return scopeAllowsProject(this.normalizedScope, project);
  }

  allowsWorkspace(workspace: WorkspaceScopeTarget): boolean {
    return scopeAllowsWorkspace(this.normalizedScope, workspace);
  }

  allowsAgent(agent: ScopedLocationTarget): boolean {
    return scopeAllowsLocation(this.normalizedScope, agent);
  }

  allowsTerminal(terminal: ScopedLocationTarget): boolean {
    return scopeAllowsLocation(this.normalizedScope, terminal);
  }

  listPermissions(): DaemonPermission[] {
    return [...this.permissions];
  }

  allowsPermission(permission: DaemonPermission): boolean {
    return this.permissions.has(permission);
  }

  allows(requirement: PermissionRequirement): boolean {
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
