import type pino from "pino";
import { BUILT_IN_OWNER_ACCOUNT_ID } from "@getpaseo/protocol/access";
import type { NotificationPreferencesInput } from "@getpaseo/protocol/notification-preferences";
import type { SessionScope } from "@getpaseo/protocol/session-scope";

import { AccessError } from "../access/index.js";
import { computeNotificationPlan, type ClientPresenceState } from "../agent-attention-policy.js";
import {
  intersectPermissions,
  intersectSessionScopes,
  toWireSessionScope,
} from "../authorization/index.js";
import {
  PushChangeNotSavedError,
  type PushNotifications,
  type PushRegistration,
  type PushSubscriptionAuth,
} from "../push/index.js";
import { notificationContentOf, type NotificationEvent } from "./internal/notification-content.js";
import {
  createPushAuthorizer,
  type PushAuthorizer,
  type PushAuthorizerDeps,
} from "./internal/push-authorizer.js";
import { UnreadFinishes, type UnreadFinish } from "./internal/unread-finishes.js";

export type { NotificationEvent };

/** What the daemon knows about a signed-in connection, kept with the phones it registers. */
export type PushLogin = Omit<PushSubscriptionAuth, "version">;

/** A connected client that receives the event. The caller checks that it may. */
export interface NotificationClient {
  accountId: string;
  presence: ClientPresenceState;
  /** False for a client that follows the event without raising notifications. */
  wantsNotification: boolean;
  deliver(shouldNotify: boolean): void;
}

export interface NotificationRequest {
  /** What happened. Who may hear of it, and what they are told, both follow from it. */
  event: NotificationEvent;
  clients: readonly NotificationClient[];
  /** Since when the agent has waited to be read. Each account hears of one unread finish once. */
  unreadSinceMs?: number;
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
  /** Extends the lease of a phone, if this session is the one it is registered with. */
  renew(token: string): void;
  /**
   * Forgets a phone of this login's account. Throws a `permission_denied` `AccessError` for someone
   * else's, unless the session manages access.
   */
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

  /**
   * Clients are told before this first waits. It waits for the phones' logins to be checked only
   * when that decides whether anybody was told, and never for the pushes themselves.
   */
  async notify(request: NotificationRequest): Promise<NotificationOutcome> {
    const { event, clients } = request;
    const content = notificationContentOf(event);
    const unreadFinish = unreadFinishOf(request);
    const nowMs = Date.now();
    const candidates: PushRegistration[] = [];
    const notified = new Set<NotificationClient>();
    let someoneWatching = false;

    for (const [accountId, account] of this.groupByAccount(clients)) {
      if (unreadFinish && this.unreadFinishes.hasHeard(accountId, unreadFinish)) continue;
      const plan = computeNotificationPlan({
        allStates: account.clients.map((client) => client.presence),
        focusTarget: content.focusTarget,
        pushEligible: content.pushEligible,
        nowMs,
      });
      if (plan.suppressedByFocus) someoneWatching = true;
      if (plan.inAppRecipientIndex !== null) {
        notified.add(account.clients[plan.inAppRecipientIndex]);
        if (unreadFinish) this.unreadFinishes.markHeard(accountId, unreadFinish);
      }
      if (plan.shouldPush) candidates.push(...account.phones);
    }

    for (const client of clients) {
      client.deliver(notified.has(client));
    }
    const phones = this.allowedPhones(candidates, event).then((allowed) =>
      unreadFinish ? this.takeUnheard(allowed, unreadFinish) : allowed,
    );
    const pushed = phones.then((allowed) => this.pushTo(allowed, content));
    return {
      suppressedByFocus: someoneWatching && notified.size === 0 && (await phones).length === 0,
      pushed,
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
    const registrationOf = (token: string) =>
      this.push.registrations().find((registration) => registration.token === token.trim());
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
        const holderId = registrationOf(token)?.auth?.sessionId;
        if (login && holderId === login.sessionId) store(login, token);
      },
      revoke: (token) => {
        const registration = registrationOf(token);
        if (!registration) return;
        const isOwn = accountOfPhone(registration) === session.getLogin()?.accountId;
        if (!isOwn && !session.canManageAccess()) {
          throw new AccessError(
            "permission_denied",
            "This device is registered to another account",
            { kind: "any_permission", permissions: ["access.manage"] },
          );
        }
        this.push.revoke(token);
      },
    };
  }

  /** Throws when it could not be saved. The phones are forgotten until the daemon restarts. */
  revokeAccount(accountId: string): void {
    this.saveForManager(() =>
      this.push.revokeWhere((auth) => accountOfPhone({ auth }) === accountId),
    );
  }

  /**
   * Forgets the phones a session registered, itself or through a session opened on its behalf.
   * Throws like `revokeAccount`.
   */
  revokeSession(sessionId: string): void {
    this.saveForManager(() =>
      this.push.revokeWhere((auth) => auth !== null && belongsToSession(auth, sessionId)),
    );
  }

  revokeCredential(credentialId: string): void {
    this.tidyUp(() => this.push.revokeWhere((auth) => auth?.credentialId === credentialId));
  }

  /** Forgets every phone whose login the host no longer accepts, after its rules changed. */
  revokeLapsed(options: { exceptSessionId?: string }): void {
    this.tidyUp(() =>
      this.push.revokeWhere((auth) => {
        if (auth === null) return !this.deps.access.isOpenToOwnerAlone();
        const { exceptSessionId } = options;
        if (exceptSessionId !== undefined && belongsToSession(auth, exceptSessionId)) return false;
        return !this.deps.access.stillAcceptsLogin(auth);
      }),
    );
  }

  /** The accounts whose phones a session registered, so changing it can be authorized. */
  accountsOfSession(sessionId: string): string[] {
    const accounts = this.push
      .registrations()
      .flatMap(({ auth }) => (auth && belongsToSession(auth, sessionId) ? [auth.accountId] : []));
    return [...new Set(accounts)];
  }

  /**
   * Throws when it could not be saved. The scope applies until the daemon restarts. It can only
   * narrow a session that acts for another, whose stored scope does not say which of the two set a
   * limit. If it is connected, its next activity stores what it may reach now.
   */
  setSessionScope(sessionId: string, scope: SessionScope | null): void {
    this.saveForManager(() =>
      this.push.updateAuth((auth) => {
        if (!belongsToSession(auth, sessionId)) return auth;
        const isOwnLogin = auth.parentSessionId === null;
        return { ...auth, scope: narrowScope(isOwnLogin ? null : auth.scope, scope) };
      }),
    );
  }

  /** Carries a change in what a live session rests on over to the phones it registered. */
  rebindSession(login: PushLogin): void {
    this.tidyUp(() =>
      this.push.updateAuth((auth) => {
        if (auth.sessionId === login.sessionId) return { version: 1, ...login };
        if (auth.parentSessionId !== login.sessionId) return auth;
        return {
          version: 1,
          ...login,
          sessionId: auth.sessionId,
          parentSessionId: auth.parentSessionId,
          permissionCeiling: narrowCeiling(auth.permissionCeiling, login.permissionCeiling),
          scope: narrowScope(auth.scope, login.scope),
        };
      }),
    );
  }

  /** For a manager's decision that is recorded only with the phones. The push store logs why. */
  private saveForManager(change: () => void): void {
    try {
      change();
    } catch (error) {
      if (!(error instanceof PushChangeNotSavedError)) throw error;
      throw new AccessError(
        "not_saved",
        "The change is in effect, but it could not be saved for phones that are offline. " +
          "Restarting the daemon before it can be saved undoes it for them.",
      );
    }
  }

  /**
   * For a change recorded elsewhere, which every push is checked against anyway. The push store logs
   * a failed save and tries again later.
   */
  private tidyUp(change: () => void): void {
    try {
      change();
    } catch (error) {
      if (!(error instanceof PushChangeNotSavedError)) throw error;
    }
  }

  private groupByAccount(clients: readonly NotificationClient[]) {
    const accounts = new Map<
      string,
      { clients: NotificationClient[]; phones: PushRegistration[] }
    >();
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
      accountOf(accountOfPhone(registration)).phones.push(registration);
    }
    return accounts;
  }

  /** The phones that may be told, without those that changed hands or limits during the check. */
  private async allowedPhones(
    phones: readonly PushRegistration[],
    event: NotificationEvent,
  ): Promise<PushRegistration[]> {
    try {
      const allowed = await this.authorizer.filterAllowed(phones, event);
      const current = new Set(this.push.registrations().map(({ revision }) => revision));
      return allowed.filter(({ revision }) => current.has(revision));
    } catch (err) {
      this.logger.warn({ err, type: event.type }, "Failed to authorize push recipients");
      return [];
    }
  }

  /**
   * Counts the finish as heard by the accounts of `phones`, and returns the phones of those that had
   * not heard of it. It may have been reported again while the phones were being checked.
   */
  private takeUnheard(
    phones: readonly PushRegistration[],
    finish: UnreadFinish,
  ): PushRegistration[] {
    const unheard = phones.filter(
      (phone) => !this.unreadFinishes.hasHeard(accountOfPhone(phone), finish),
    );
    for (const phone of unheard) this.unreadFinishes.markHeard(accountOfPhone(phone), finish);
    return unheard;
  }

  private async pushTo(
    phones: readonly PushRegistration[],
    { push, kind }: ReturnType<typeof notificationContentOf>,
  ): Promise<void> {
    if (phones.length === 0) return;
    try {
      await this.push.send(phones, push, kind);
    } catch (err) {
      this.logger.warn({ err, kind }, "Failed to send push notification");
    }
  }
}

function unreadFinishOf({ event, unreadSinceMs }: NotificationRequest): UnreadFinish | undefined {
  if (event.type !== "agent_attention_required" || event.payload.reason !== "finished") {
    return undefined;
  }
  return unreadSinceMs === undefined
    ? undefined
    : { agentId: event.payload.agentId, at: unreadSinceMs };
}

/** A phone stored by a daemon that did not record logins counts as the Owner's. */
function accountOfPhone({ auth }: Pick<PushRegistration, "auth">): string {
  return auth?.accountId ?? BUILT_IN_OWNER_ACCOUNT_ID;
}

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

function narrowScope(
  left: SessionScope | null,
  right: SessionScope | null,
): PushSubscriptionAuth["scope"] {
  return toWireSessionScope(intersectSessionScopes(left ?? undefined, right ?? undefined));
}
