import type pino from "pino";
import { BUILT_IN_OWNER_ACCOUNT_ID } from "@getpaseo/protocol/access";
import type {
  NotificationKind,
  NotificationPreferencesInput,
} from "@getpaseo/protocol/notification-preferences";
import type { SessionScope } from "@getpaseo/protocol/session-scope";

import { AccessError } from "../access/index.js";
import {
  computeNotificationPlan,
  type AttentionFocusTarget,
  type ClientPresenceState,
} from "../agent-attention-policy.js";
import { intersectPermissions } from "../authorization/index.js";
import type { SessionOutboundMessage } from "../messages.js";
import type { PushNotifications, PushPayload, PushSubscriptionAuth } from "../push/index.js";
import {
  createPushAuthorizer,
  type PushAuthorizer,
  type PushAuthorizerDeps,
} from "./internal/push-authorizer.js";
import { UnreadFinishes, type UnreadFinish } from "./internal/unread-finishes.js";

/** What the daemon knows about a signed-in connection, kept with the phones it registers. */
export type PushLogin = Omit<PushSubscriptionAuth, "version">;

/** The daemon events that can notify a person. */
export type NotificationEvent = Extract<
  SessionOutboundMessage,
  { type: "agent_attention_required" | "terminal_attention_required" | "plugin.notification" }
>;

/** A connected client that receives the event. The caller checks that it may. */
export interface NotificationClient {
  accountId: string;
  presence: ClientPresenceState;
  /** False for a client that follows the event without raising notifications. */
  wantsNotification: boolean;
  deliver(shouldNotify: boolean): void;
}

export interface NotificationRequest {
  /** Decides which phones may be told. `push` is what they are sent. */
  event: NotificationEvent;
  clients: readonly NotificationClient[];
  focusTarget: AttentionFocusTarget | null;
  pushEligible: boolean;
  push: PushPayload;
  kind: NotificationKind;
  /** Set for a finished agent the user has not read: each account hears of it once. */
  unreadFinish?: UnreadFinish;
}

export interface NotificationOutcome {
  /** Someone was looking at the target, and nobody else was notified. */
  suppressedByFocus: boolean;
  /** Settles when the pushes were handed over. Never rejects. */
  pushed: Promise<void>;
}

/** A session's access to push tokens. Each token is stored with the login that registered it. */
export interface PushRegistrar {
  /** Registers a phone for this login, taking it over from any other. */
  register(token: string, preferences?: NotificationPreferencesInput): void;
  /** Extends the lease of a phone this login registered, unless another account has it now. */
  renew(token: string): void;
  revoke(token: string): void;
}

export interface NotificationsDeps extends PushAuthorizerDeps {
  logger: pino.Logger;
  push: PushNotifications;
}

/**
 * Decides who hears about an event, and how. Accounts are independent: one person looking at an
 * agent says nothing about whether another has seen it. A phone may be offline for days, so its
 * login is judged again for every push.
 */
export class Notifications {
  private readonly logger: pino.Logger;
  private readonly push: PushNotifications;
  private readonly authorizer: PushAuthorizer;
  private readonly unreadFinishes = new UnreadFinishes();

  constructor(private readonly deps: NotificationsDeps) {
    this.logger = deps.logger;
    this.push = deps.push;
    this.authorizer = createPushAuthorizer(deps);
  }

  /** Clients are told before this returns. Pushes follow once their logins are checked. */
  notify(request: NotificationRequest): NotificationOutcome {
    const nowMs = Date.now();
    const recipients: PushRecipients = [];
    const notified = new Set<NotificationClient>();
    let someoneWatching = false;
    let someoneReached = false;

    for (const [accountId, { clients, phones }] of this.groupByAccount(request.clients)) {
      const plan = this.unreadFinishes.planOnce(
        accountId,
        request.unreadFinish,
        computeNotificationPlan({
          allStates: clients.map((client) => client.presence),
          focusTarget: request.focusTarget,
          pushEligible: request.pushEligible,
          nowMs,
        }),
      );
      if (plan.suppressedByFocus) someoneWatching = true;
      if (plan.inAppRecipientIndex !== null) {
        notified.add(clients[plan.inAppRecipientIndex]);
        someoneReached = true;
      }
      if (plan.shouldPush && phones.length > 0) {
        recipients.push(...phones);
        someoneReached = true;
      }
    }

    for (const client of request.clients) {
      client.deliver(notified.has(client));
    }
    return {
      suppressedByFocus: someoneWatching && !someoneReached,
      pushed: this.pushTo(recipients, request),
    };
  }

  /** Forgets which of an agent's finishes were heard of. */
  forgetAgent(agentId: string): void {
    this.unreadFinishes.forget(agentId);
  }

  /** `getLogin` returns null for a connection whose notifications must not outlive it. */
  registrarFor(session: {
    getLogin: () => PushLogin | null;
    canManageAccess: () => boolean;
  }): PushRegistrar {
    const ownerOf = (token: string) =>
      this.push.registrations().find((registration) => registration.token === token.trim())?.auth
        ?.accountId;
    const store = (login: PushLogin, token: string, preferences?: NotificationPreferencesInput) =>
      this.push.renew({
        token,
        auth: { version: 1, ...login },
        ...(preferences !== undefined ? { preferences } : {}),
      });
    return {
      register: (token, preferences) => {
        const login = session.getLogin();
        if (login) store(login, token, preferences);
      },
      renew: (token) => {
        const login = session.getLogin();
        if (!login) return;
        const owner = ownerOf(token);
        if (owner === undefined || owner === login.accountId) store(login, token);
      },
      revoke: (token) => {
        const owner = ownerOf(token);
        const isOwn = owner === undefined || owner === session.getLogin()?.accountId;
        if (!isOwn && !session.canManageAccess()) {
          throw new AccessError("invalid_input", "This device is registered to another account");
        }
        this.push.revoke(token);
      },
    };
  }

  revokeAccount(accountId: string): void {
    this.push.revokeWhere((auth) => (auth?.accountId ?? BUILT_IN_OWNER_ACCOUNT_ID) === accountId);
  }

  revokeCredential(credentialId: string): void {
    this.push.revokeWhere((auth) => auth?.credentialId === credentialId);
  }

  /** Forgets the phones a session registered, itself or through a session opened on its behalf. */
  revokeSession(sessionId: string): void {
    this.push.revokeWhere((auth) => auth !== null && belongsToSession(auth, sessionId));
  }

  /** Forgets every phone whose login the host no longer accepts, after its rules changed. */
  revokeLapsed(options: { exceptSessionId?: string }): void {
    this.push.revokeWhere((auth) => {
      if (auth === null) return !this.deps.access.isOpenToOwnerAlone();
      const { exceptSessionId } = options;
      if (exceptSessionId !== undefined && belongsToSession(auth, exceptSessionId)) return false;
      return !this.deps.access.stillAcceptsLogin(auth);
    });
  }

  /** The accounts whose phones a session registered, so changing it can be authorized. */
  accountsOfSession(sessionId: string): string[] {
    const accounts = this.push
      .registrations()
      .flatMap(({ auth }) => (auth && belongsToSession(auth, sessionId) ? [auth.accountId] : []));
    return [...new Set(accounts)];
  }

  setSessionScope(sessionId: string, scope: SessionScope | null): void {
    this.push.updateAuth((auth) =>
      belongsToSession(auth, sessionId) ? { ...auth, scope: toStoredScope(scope) } : auth,
    );
  }

  /** Carries a change in what a live session rests on over to the phones it registered. */
  rebindSession(login: PushLogin): void {
    this.push.updateAuth((auth) => {
      if (auth.sessionId === login.sessionId) return { version: 1, ...login };
      if (auth.parentSessionId !== login.sessionId) return auth;
      return {
        version: 1,
        ...login,
        sessionId: auth.sessionId,
        parentSessionId: auth.parentSessionId,
        permissionCeiling: narrowCeiling(auth.permissionCeiling, login.permissionCeiling),
      };
    });
  }

  private groupByAccount(clients: readonly NotificationClient[]) {
    const accounts = new Map<string, { clients: NotificationClient[]; phones: PushRecipients }>();
    const accountOf = (accountId: string) => {
      const existing = accounts.get(accountId);
      if (existing) return existing;
      const created = { clients: [], phones: [] };
      accounts.set(accountId, created);
      return created;
    };
    for (const client of clients) {
      const account = accountOf(client.accountId);
      if (client.wantsNotification) account.clients.push(client);
    }
    for (const registration of this.push.registrations()) {
      accountOf(registration.auth?.accountId ?? BUILT_IN_OWNER_ACCOUNT_ID).phones.push(
        registration,
      );
    }
    return accounts;
  }

  private async pushTo(phones: PushRecipients, request: NotificationRequest): Promise<void> {
    if (phones.length === 0) return;
    try {
      const allowed = await this.authorizer.filterAllowed(phones, request.event);
      if (allowed.length > 0) await this.push.send(allowed, request.push, request.kind);
    } catch (err) {
      this.logger.warn({ err, kind: request.kind }, "Failed to send push notification");
    }
  }
}

type PushRecipients = ReturnType<PushNotifications["registrations"]>[number][];

function belongsToSession(auth: PushSubscriptionAuth, sessionId: string): boolean {
  return auth.sessionId === sessionId || auth.parentSessionId === sessionId;
}

function narrowCeiling(
  left: PushSubscriptionAuth["permissionCeiling"],
  right: PushSubscriptionAuth["permissionCeiling"],
): PushSubscriptionAuth["permissionCeiling"] {
  if (left === null) return right;
  return intersectPermissions(left, right ?? undefined);
}

function toStoredScope(scope: SessionScope | null): PushSubscriptionAuth["scope"] {
  if (scope === null) return null;
  return {
    ...(scope.projectIds ? { projectIds: [...scope.projectIds] } : {}),
    ...(scope.workspaceIds ? { workspaceIds: [...scope.workspaceIds] } : {}),
    ...(scope.pathPrefixes ? { pathPrefixes: [...scope.pathPrefixes] } : {}),
  };
}
