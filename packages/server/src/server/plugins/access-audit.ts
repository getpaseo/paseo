import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import type { JsonValue, UserMessageAuthor } from "@getpaseo/protocol/agent-types";
import type { PluginAccount, PluginCallOrigin, PluginHookEvents } from "@getpaseo/plugin/server";
import type { AccessChangeEvent, AccessService } from "../access/index.js";
import type { QueuedMessageSender } from "../agent/agent-messages/store.js";

/** Derived directly from `@getpaseo/plugin/server` so daemon audit payloads never drift. */
export type AccessAuditHookName =
  | "access.admit.after"
  | "access.session.close.after"
  | "access.account.change.after"
  | "access.invitation.change.after"
  | "access.policy.change.after"
  | "access.denied.after";

export type AccessAuditEvents = Pick<PluginHookEvents, AccessAuditHookName>;

/** Fallback account for daemon-initiated hooks until PR 4b-2 wires lifecycle caller propagation. */
export const SYSTEM_PLUGIN_ACCOUNT: PluginAccount = Object.freeze({
  id: "system",
  service: true,
  label: "System",
  permissions: Object.freeze([] as DaemonPermission[]),
  metadata: Object.freeze({}),
});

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

/**
 * Combines two callers monotonically. Matching accounts retain the account with intersected
 * permissions; distinct accounts downgrade to `"system"` with the intersection of permissions.
 */
export function intersectDaemonCallers(left: DaemonCaller, right: DaemonCaller): DaemonCaller {
  const rightPermissions = new Set(right.account.permissions);
  const permissions = left.account.permissions.filter((permission) =>
    rightPermissions.has(permission),
  );
  if (left.account.id === right.account.id) {
    const origin =
      left.origin.sessionId === right.origin.sessionId
        ? left.origin
        : { ...left.origin, sessionId: undefined };
    return {
      account: { ...left.account, permissions },
      origin,
    };
  }
  return {
    account: { ...SYSTEM_PLUGIN_ACCOUNT, permissions },
    origin: EMPTY_PLUGIN_ORIGIN,
  };
}

/** Builds a persisted queue sender from a complete caller and optional display/ceiling bounds. */
export function toQueuedSender(
  caller: DaemonCaller,
  options?: {
    author?: UserMessageAuthor;
    origin?: PluginCallOrigin;
    permissionCeiling?: readonly DaemonPermission[];
  },
): QueuedMessageSender {
  const origin = options?.origin ?? caller.origin;
  const author = caller.account.service ? undefined : options?.author;
  return {
    accountId: caller.account.id,
    ...(caller.account.service ? { service: true } : {}),
    ...(author ? { label: author.label, avatarRevision: author.avatarRevision } : {}),
    ...(Object.keys(origin).length > 0 ? { origin } : {}),
    ...(options?.permissionCeiling !== undefined
      ? { permissionCeiling: [...options.permissionCeiling] }
      : {}),
  };
}

/** The single daemon-account to `PluginAccount` mapper at the plugin boundary. */
export function toPluginAccount(account: {
  id: string;
  service: boolean;
  label: string;
  permissions: readonly DaemonPermission[];
  metadata: Readonly<Record<string, JsonValue>>;
}): PluginAccount {
  return {
    id: account.id,
    service: account.service,
    label: account.label,
    permissions: [...account.permissions],
    metadata: { ...account.metadata },
  };
}

/** Resolves an optional actor account ID to a `PluginAccount`, falling back to `SYSTEM_PLUGIN_ACCOUNT`. */
export function resolvePluginActorAccount(
  accessService: AccessService | undefined,
  accountId: string | undefined,
): PluginAccount {
  if (!accessService || !accountId) {
    return SYSTEM_PLUGIN_ACCOUNT;
  }
  const resolved = accessService.resolveAccount(accountId);
  return resolved ? toPluginAccount(resolved) : SYSTEM_PLUGIN_ACCOUNT;
}

/** Maps a committed `AccessChangeEvent` to an `access.*.after` audit hook emission, if any. */
export function mapAccessChangeToAuditHook(event: AccessChangeEvent):
  | {
      [K in AccessAuditHookName]: {
        name: K;
        payload: AccessAuditEvents[K];
        accountId?: string;
        origin: PluginCallOrigin;
      };
    }[AccessAuditHookName]
  | null {
  switch (event.kind) {
    case "accounts_changed":
      return null;
    case "account_created":
      return {
        name: "access.account.change.after",
        payload: {
          action: "created",
          accountId: event.accountId,
          labelChanged: false,
          permissionsChanged: false,
        },
        accountId: event.actor?.accountId,
        origin: originFromActor(event.actor),
      };
    case "account_updated":
      return {
        name: "access.account.change.after",
        payload: {
          action: "updated",
          accountId: event.accountId,
          labelChanged: event.labelChanged,
          permissionsChanged: event.permissionsChanged,
        },
        accountId: event.actor?.accountId,
        origin: originFromActor(event.actor),
      };
    case "account_revoked":
      return {
        name: "access.account.change.after",
        payload: {
          action: "revoked",
          accountId: event.accountId,
        },
        accountId: event.actor?.accountId,
        origin: originFromActor(event.actor),
      };
    case "credential_revoked":
      return {
        name: "access.account.change.after",
        payload: {
          action: "credential_revoked",
          credentialId: event.credentialId,
          accountId: event.accountId,
        },
        accountId: event.actor?.accountId,
        origin: originFromActor(event.actor),
      };
    case "invitation_changed":
      return {
        name: "access.invitation.change.after",
        payload: {
          action: event.action,
          invitationId: event.invitationId,
          targetAccountId: event.targetAccountId,
        },
        accountId: event.actor?.accountId,
        origin: originFromActor(event.actor),
      };
    case "policy_changed":
      return {
        name: "access.policy.change.after",
        payload: {
          previousMode: event.previousPolicy.mode,
          mode: event.policy.mode,
          previousRelayRequiresAuth: event.previousPolicy.relayRequiresAuth,
          relayRequiresAuth: event.policy.relayRequiresAuth,
          enrolledCredentialId: event.enrolledCredential?.id ?? null,
        },
        accountId: event.actor?.accountId,
        origin: originFromActor(event.actor),
      };
  }
}

function originFromActor(
  actor:
    | { sessionId?: string; transport?: "local_ipc" | "direct" | "relay" | "plugin" }
    | undefined,
): PluginCallOrigin {
  if (!actor) return EMPTY_PLUGIN_ORIGIN;
  const origin: { sessionId?: string; transport?: "local_ipc" | "direct" | "relay" | "plugin" } =
    {};
  if (actor.sessionId !== undefined) origin.sessionId = actor.sessionId;
  if (actor.transport !== undefined) origin.transport = actor.transport;
  return origin;
}
