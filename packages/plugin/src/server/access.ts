import type { PaseoApi } from "@getpaseo/client";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import type { SessionScope } from "@getpaseo/protocol/session-scope";

export type { SessionScope };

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
  | { readonly kind: "authenticated_account" }
  | { readonly kind: "scope" };

/** Where a plugin RPC call, subscription, or hook originated. */
export interface PluginCallOrigin {
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly scheduleId?: string;
  readonly transport?: "local_ipc" | "direct" | "relay" | "hub" | "plugin";
  readonly sessionMetadata?: Readonly<Record<string, JsonValue>>;
}

/** Transport-agnostic classification of an inbound connection presented to access authenticators. */
export type PluginAccessTransport = "direct" | "tailscale" | "relay" | "http";

/** Normalized inbound connection metadata handed to `registerAccessAuthenticator`. */
export interface PluginAccessConnection {
  readonly transport: PluginAccessTransport;
  readonly peer: "loopback" | "local_ipc" | "external";
  readonly remoteAddress?: string;
  readonly host?: string;
  readonly origin?: string;
  readonly userAgent?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly auth?: {
    readonly kind: "plugin";
    readonly pluginId?: string;
    readonly payload?: Readonly<Record<string, unknown>>;
  };
  readonly clientId?: string;
  readonly clientType?: string;
}

/** Safe, evolvable follow-up action attached to an auth challenge or refusal. */
export interface PluginAccessRefusalAction {
  readonly type: "open_url";
  readonly url: string;
  readonly label?: string;
}

/** Account identity returned by a pluggable access authenticator. */
export type PluginAccessIdentity =
  | { readonly type: "account"; readonly accountId: string }
  | {
      readonly type: "external";
      readonly provider: string;
      readonly subject: string;
      readonly label?: string;
      readonly permissions?: readonly DaemonPermission[];
      readonly service?: boolean;
      readonly metadata?: Readonly<Record<string, JsonValue>>;
    };

/** Discriminated result returned by `AccessAuthenticatorRegistration.authenticate`. */
export type PluginAccessAuthResult =
  | { readonly type: "abstain" }
  | {
      readonly type: "authenticated";
      readonly identity: PluginAccessIdentity;
      readonly permissions?: readonly DaemonPermission[];
      readonly scope?: SessionScope;
      readonly expiresAt?: string;
      readonly sessionMetadata?: Readonly<Record<string, JsonValue>>;
    }
  | {
      readonly type: "challenge";
      readonly reason?: string;
      readonly message?: string;
      readonly action?: PluginAccessRefusalAction;
    }
  | {
      readonly type: "rejected";
      readonly reason?: string;
      readonly message?: string;
      readonly action?: PluginAccessRefusalAction;
    };

/** Context passed to an access authenticator callback. */
export interface AccessAuthenticatorContext {
  readonly paseo: PaseoApi;
  readonly signal: AbortSignal;
}

/** Transport-agnostic inbound authenticator registered via `server.registerAccessAuthenticator`. */
export interface AccessAuthenticatorRegistration {
  readonly id: string;
  authenticate(
    connection: PluginAccessConnection,
    context: AccessAuthenticatorContext,
  ): Promise<PluginAccessAuthResult> | PluginAccessAuthResult;
}

/** Admission snapshot passed to `access.admit.before` after authentication completes. */
export interface PluginAccessAdmitRequest {
  readonly authMethod: PluginAccessAuthMethod;
  readonly transport: PluginAccessTransport | "local_ipc" | "hub" | "plugin";
  readonly sessionId?: string;
  readonly credentialId: string | null;
  readonly resumed: boolean;
  readonly permissions: readonly DaemonPermission[];
  readonly scope?: SessionScope;
  readonly expiresAt?: string;
  readonly sessionMetadata?: Readonly<Record<string, JsonValue>>;
}

/** Decision returned by an `access.admit.before` hook. */
export type PluginAccessAdmitDecision =
  | {
      readonly type: "allow";
      readonly permissions?: readonly DaemonPermission[];
      readonly scope?: SessionScope;
      readonly expiresAt?: string;
      readonly sessionMetadata?: Readonly<Record<string, JsonValue>>;
    }
  | {
      readonly type: "deny";
      readonly reason?: string;
      readonly message?: string;
      readonly action?: PluginAccessRefusalAction;
    }
  | void;

/** Request payload passed to `access.policy.before`. */
export type PluginAccessPolicyChangeRequest =
  | {
      readonly kind: "policy";
      readonly previousMode: "open" | "protected";
      readonly mode: "open" | "protected";
      readonly previousRelayRequiresAuth: boolean;
      readonly relayRequiresAuth: boolean;
    }
  | {
      readonly kind: "password";
      readonly action: "set" | "clear";
    };

/** Request payload passed to `access.invitation.before`. */
export type PluginAccessInvitationRequest =
  | {
      readonly kind: "create";
      readonly targetKind: "existing_account" | "new_account";
      readonly targetAccountId?: string;
      readonly targetLabel?: string;
      readonly targetPermissions?: readonly DaemonPermission[];
      readonly expiresInMs?: number;
    }
  | {
      readonly kind: "redeem";
      readonly targetAccountId: string | null;
      readonly targetKind: "existing_account" | "new_account";
    };

/** Decision returned by coarse allow/deny policy gates. */
export type PluginAccessPolicyDecision =
  | { readonly type: "allow" }
  | { readonly type: "deny"; readonly message?: string }
  | void;

/** Decision returned by `agent.permission.before`. Omitting or returning `passthrough` keeps the request pending. */
export type PluginAgentPermissionDecision =
  | { readonly type: "passthrough" }
  | { readonly type: "allow" }
  | { readonly type: "deny"; readonly message?: string }
  | void;

/** Request payload passed to `agent.message.before` before dispatching or queueing a prompt. */
export interface PluginAgentMessageBeforeRequest {
  readonly agent: {
    readonly id: string;
    readonly workspaceId: string | null;
    readonly provider: string;
    readonly cwd: string;
    readonly title: string | null;
  };
  readonly text: string;
  readonly source: "user" | "agent" | "queue";
  readonly activeTurnBehavior?: string;
  readonly messageId?: string;
}
