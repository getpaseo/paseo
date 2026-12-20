import type { Logger } from "pino";
import type { UserMessageAuthor } from "@getpaseo/protocol/agent-types";
import type {
  AccessCredentialSummary,
  AccessInvitationRequest,
  AccessPolicy,
  SessionInboundMessage,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import type { SessionDelivery } from "../session/owned-subscriptions/index.js";
import {
  type AccessCallerContext,
  type AccessService,
  type AccessSessionEvictTarget,
} from "./index.js";
import { AccessError, type AccessDenialRequirement } from "./internal/errors.js";

type AccessInboundMessage = Extract<SessionInboundMessage, { type: `access.${string}` }>;
type AccessRequest<T extends AccessInboundMessage["type"]> = Extract<
  AccessInboundMessage,
  { type: T }
>;

function isAccessMessage(message: SessionInboundMessage): message is AccessInboundMessage {
  return message.type.startsWith("access.");
}

function assertNever(message: never): never {
  throw new Error(`Unhandled access message: ${JSON.stringify(message)}`);
}

export interface AccessPolicyAppliedEvent {
  previousPolicy: AccessPolicy;
  policy: AccessPolicy;
  enrolledCredential: AccessCredentialSummary | null;
}

/**
 * Adapts {@link AccessService} to an authenticated client session, forwarding
 * policy eviction counts and live directory subscriptions cleanly.
 */
export interface AccessSessionOptions {
  accessService: AccessService;
  delivery: SessionDelivery;
  emit: (message: SessionOutboundMessage) => void;
  caller: () => AccessCallerContext;
  logger: Logger;
  onPolicyApplied?: (event: AccessPolicyAppliedEvent) => Promise<number> | number;
  beforePolicyChange?: (input: {
    previousMode: AccessPolicy["mode"];
    mode: AccessPolicy["mode"];
    previousRelayRequiresAuth: boolean;
    relayRequiresAuth: boolean;
  }) => Promise<void>;
  beforeInvitationCreate?: (input: AccessInvitationRequest) => Promise<void>;
  onSessionEvict?: (
    caller: AccessCallerContext,
    target: AccessSessionEvictTarget,
  ) => Promise<number> | number;
  onSessionSetScope?: (
    caller: AccessCallerContext,
    sessionId: string,
    scope: import("@getpaseo/protocol/session-scope").SessionScope | null,
  ) =>
    | Promise<{
        sessionId: string;
        updated: boolean;
        scope: import("@getpaseo/protocol/session-scope").SessionScope | null;
      }>
    | {
        sessionId: string;
        updated: boolean;
        scope: import("@getpaseo/protocol/session-scope").SessionScope | null;
      };
  onAccessDenied?: (event: {
    operation: string;
    requirement: AccessDenialRequirement;
    reason: string;
  }) => void;
}

export class AccessSession {
  private readonly accessService: AccessService;
  private readonly delivery: SessionDelivery;
  private readonly emit: AccessSessionOptions["emit"];
  private readonly caller: AccessSessionOptions["caller"];
  private readonly logger: Logger;
  private readonly onPolicyApplied: AccessSessionOptions["onPolicyApplied"];
  private readonly beforePolicyChange: AccessSessionOptions["beforePolicyChange"];
  private readonly beforeInvitationCreate: AccessSessionOptions["beforeInvitationCreate"];
  private readonly onSessionEvict: AccessSessionOptions["onSessionEvict"];
  private readonly onSessionSetScope: AccessSessionOptions["onSessionSetScope"];
  private readonly onAccessDenied: AccessSessionOptions["onAccessDenied"];

  constructor(options: AccessSessionOptions) {
    this.accessService = options.accessService;
    this.delivery = options.delivery;
    this.emit = options.emit;
    this.caller = options.caller;
    this.logger = options.logger;
    this.onPolicyApplied = options.onPolicyApplied;
    this.beforePolicyChange = options.beforePolicyChange;
    this.beforeInvitationCreate = options.beforeInvitationCreate;
    this.onSessionEvict = options.onSessionEvict;
    this.onSessionSetScope = options.onSessionSetScope;
    this.onAccessDenied = options.onAccessDenied;
  }

  /**
   * The human account behind this connection as the author of a prompt it sends, read live so a
   * renamed account or new avatar shows on its next prompt. Undefined for service accounts or
   * accounts the daemon no longer knows.
   */
  promptAuthor(): UserMessageAuthor | undefined {
    const { accountId } = this.caller();
    if (!accountId) {
      return undefined;
    }
    const summary = this.accessService.getAccountSummary(accountId);
    if (!summary || summary.service) {
      return undefined;
    }
    return { accountId: summary.id, label: summary.label, avatarRevision: summary.avatarRevision };
  }

  dispatch(message: SessionInboundMessage): Promise<void> | undefined {
    if (!isAccessMessage(message)) {
      return;
    }
    return this.handle(message);
  }

  private async handle(message: AccessInboundMessage): Promise<void> {
    try {
      await this.execute(message);
    } catch (error) {
      this.fail(message, error);
    }
  }

  // Only `AccessError` messages are written for callers; anything else is an internal failure.
  private fail(message: AccessInboundMessage, error: unknown): void {
    if (error instanceof AccessError && error.code === "permission_denied") {
      if (!error.denial) {
        throw new Error("permission_denied AccessError must carry a denial requirement");
      }
      this.onAccessDenied?.({
        operation: message.type,
        requirement: error.denial,
        reason: error.message,
      });
    }
    if (!(error instanceof AccessError)) {
      this.logger.error({ err: error, requestType: message.type }, "Access request failed");
    }
    this.emit({
      type: "rpc_error",
      payload: {
        requestId: message.requestId,
        requestType: message.type,
        code: error instanceof AccessError ? error.code : "access_error",
        error: error instanceof AccessError ? error.message : "Access request failed",
      },
    });
  }

  private async execute(message: AccessInboundMessage): Promise<void> {
    const caller = this.caller();
    switch (message.type) {
      case "access.status.get.request": {
        if (!caller.accountId) {
          throw new AccessError("permission_denied", "Authenticated daemon account is required", {
            kind: "authenticated_account",
          });
        }
        const status = this.accessService.getStatus(caller.accountId);
        this.emit({
          type: "access.status.get.response",
          payload: {
            requestId: message.requestId,
            ...status,
          },
        });
        return;
      }
      case "access.policy.set.request":
        await this.setPolicy(message, caller);
        return;
      case "access.accounts.list.request":
        this.listAccounts(message, caller);
        return;
      case "access.account.update.request": {
        const { type: _type, requestId, ...update } = message;
        const updated = this.accessService.updateAccount(caller, update);
        this.emit({
          type: "access.account.update.response",
          payload: {
            requestId,
            account: updated.account,
          },
        });
        return;
      }
      case "access.account.avatar.set.request": {
        const result = await this.accessService.setAccountAvatar(caller, {
          accountId: message.accountId,
          source: message.source,
        });
        this.emit({
          type: "access.account.avatar.set.response",
          payload: {
            requestId: message.requestId,
            ...result,
          },
        });
        return;
      }
      case "access.account.avatar.get.request": {
        const result = await this.accessService.getAccountAvatar(message.accountId);
        this.emit({
          type: "access.account.avatar.get.response",
          payload: {
            requestId: message.requestId,
            ...result,
          },
        });
        return;
      }
      case "access.account.revoke.request": {
        const result = await this.accessService.revokeAccount(caller, message.accountId);
        this.emit({
          type: "access.account.revoke.response",
          payload: {
            requestId: message.requestId,
            ...result,
          },
        });
        return;
      }
      case "access.credential.revoke.request": {
        const result = this.accessService.revokeCredential(caller, message.credentialId);
        this.emit({
          type: "access.credential.revoke.response",
          payload: {
            requestId: message.requestId,
            ...result,
          },
        });
        return;
      }
      case "access.invitation.create.request":
        await this.createInvitation(message, caller);
        return;
      case "access.invitation.list.request": {
        const invitations = this.accessService.listInvitations(caller);
        this.emit({
          type: "access.invitation.list.response",
          payload: {
            requestId: message.requestId,
            invitations,
          },
        });
        return;
      }
      case "access.invitation.revoke.request": {
        const result = this.accessService.revokeInvitation(caller, message.invitationId);
        this.emit({
          type: "access.invitation.revoke.response",
          payload: {
            requestId: message.requestId,
            ...result,
          },
        });
        return;
      }
      case "access.account.upsert_external.request": {
        const { type: _type, requestId, ...input } = message;
        const result = this.accessService.upsertExternalAccount(caller, input);
        this.emit({
          type: "access.account.upsert_external.response",
          payload: {
            requestId,
            account: result.account,
          },
        });
        return;
      }
      case "access.session.evict.request":
        await this.evictSessions(message, caller);
        return;
      case "access.session.set_scope.request":
        await this.setSessionScope(message, caller);
        return;
      default:
        return assertNever(message);
    }
  }

  private async setPolicy(
    message: AccessRequest<"access.policy.set.request">,
    caller: AccessCallerContext,
  ): Promise<void> {
    if (this.beforePolicyChange) {
      await this.beforePolicyChange(
        this.accessService.previewPolicy({
          mode: message.mode,
          relayRequiresAuth: message.relayRequiresAuth,
        }),
      );
    }
    const applied = this.accessService.setPolicy(caller, {
      mode: message.mode,
      relayRequiresAuth: message.relayRequiresAuth,
    });
    const disconnectedSessionCount = this.onPolicyApplied
      ? await this.onPolicyApplied({
          previousPolicy: applied.previousPolicy,
          policy: applied.policy,
          enrolledCredential: applied.enrolledCredential,
        })
      : 0;
    this.emit({
      type: "access.policy.set.response",
      payload: {
        requestId: message.requestId,
        policy: applied.policy,
        enrolledCredentialId: applied.enrolledCredential?.id ?? null,
        disconnectedSessionCount,
      },
    });
  }

  private async createInvitation(
    message: AccessRequest<"access.invitation.create.request">,
    caller: AccessCallerContext,
  ): Promise<void> {
    const { type: _type, requestId, ...request } = message;
    if (this.beforeInvitationCreate) {
      await this.beforeInvitationCreate(request);
    }
    const created = this.accessService.createInvitation(caller, request);
    this.emit({
      type: "access.invitation.create.response",
      payload: {
        requestId,
        ...created,
      },
    });
  }

  private async evictSessions(
    message: AccessRequest<"access.session.evict.request">,
    caller: AccessCallerContext,
  ): Promise<void> {
    const target = this.accessService.parseSessionEvictTarget(message);
    if (!this.onSessionEvict) {
      throw new Error("Session eviction handler is not configured");
    }
    const evicted = await this.onSessionEvict(caller, target);
    this.emit({
      type: "access.session.evict.response",
      payload: {
        requestId: message.requestId,
        evicted,
      },
    });
  }

  private async setSessionScope(
    message: AccessRequest<"access.session.set_scope.request">,
    caller: AccessCallerContext,
  ): Promise<void> {
    if (!this.onSessionSetScope) {
      throw new Error("Session scope handler is not configured");
    }
    const result = await this.onSessionSetScope(caller, message.sessionId, message.scope);
    this.emit({
      type: "access.session.set_scope.response",
      payload: {
        requestId: message.requestId,
        sessionId: result.sessionId,
        updated: result.updated,
        scope: result.scope
          ? {
              ...(result.scope.projectIds !== undefined
                ? { projectIds: [...result.scope.projectIds] }
                : {}),
              ...(result.scope.workspaceIds !== undefined
                ? { workspaceIds: [...result.scope.workspaceIds] }
                : {}),
              ...(result.scope.pathPrefixes !== undefined
                ? { pathPrefixes: [...result.scope.pathPrefixes] }
                : {}),
            }
          : null,
      },
    });
  }

  private listAccounts(
    message: AccessRequest<"access.accounts.list.request">,
    caller: AccessCallerContext,
  ): void {
    const snapshot = this.accessService.listAccounts(caller);
    if (!message.observe) {
      this.emit({
        type: "access.accounts.list.response",
        payload: {
          requestId: message.requestId,
          ...snapshot,
        },
      });
      return;
    }
    let stop = () => {};
    const owner = this.delivery.begin("access.accounts", undefined, () => stop());
    stop = this.accessService.subscribe((event) => {
      // Every edit that changes the directory ends with accounts_changed, so it is the only
      // event that rebuilds the snapshot.
      if (event.kind !== "accounts_changed") {
        return;
      }
      const nextSnapshot = this.accessService.listAccounts(this.caller());
      owner.emit({
        type: "access.accounts.changed",
        payload: {
          subscriptionId: owner.id,
          ...nextSnapshot,
        },
      });
    });
    this.emit({
      type: "access.accounts.list.response",
      payload: {
        requestId: message.requestId,
        subscriptionId: owner.id,
        ...snapshot,
      },
    });
  }
}
