import type pino from "pino";
import {
  normalizeNotificationPreferences,
  shouldDeliverNotification,
  type NotificationKind,
  type NotificationPreferences,
} from "@getpaseo/protocol/notification-preferences";

import { PushService, type PushPayload } from "./push-service.js";
import { redactPushPayload } from "./redact.js";
import type { PushSubscriptionAuth } from "./subscription-auth.js";
import { PushChangeNotSavedError, PushTokenStore, type PushTokenRenewal } from "./token-store.js";

export { PushChangeNotSavedError };
export type { PushPayload, PushSubscriptionAuth, PushTokenRenewal };

const PUSH_TOKEN_LEASE_MS = 48 * 60 * 60 * 1000;

// COMPAT(pushNotificationPreferences): added in v0.18.0, remove after 2027-06-01.
// Mobile apps predating notification preferences cannot opt back into finished pushes, so
// tokens registered without explicit preferences retain the pre-v0.18 push filter.
const LEGACY_PUSH_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  enabled: true,
  hidePreviews: false,
  events: {
    agentPermission: true,
    agentError: false,
    agentFinished: true,
    terminalNeedsInput: true,
    terminalFinished: true,
  },
  plugins: {
    enabled: true,
    muted: [],
  },
};

/** A registered phone and the login that registered it. */
export interface PushRegistration {
  readonly token: string;
  /** Null for a token stored by a daemon that did not record who registered it. */
  readonly auth: PushSubscriptionAuth | null;
  /**
   * Identifies this registration among all of them. Another login on the token, or a change to
   * `auth`, makes it a new one. Lasts as long as the process.
   */
  readonly revision: number;
}

/**
 * Stores push tokens and delivers to them. It records each token's `auth` but never judges it: the
 * caller names the recipients of every push.
 */
export interface PushNotifications {
  /** Registers a token or extends its lease. The token belongs to the last login that did so. */
  renew(renewal: PushTokenRenewal): void;
  revoke(token: string): void;
  registrations(): readonly PushRegistration[];
  /** Throws `PushChangeNotSavedError` when it holds only until a restart. */
  revokeWhere(matches: (auth: PushSubscriptionAuth | null) => boolean): void;
  /** Holds like `revokeWhere`. */
  updateAuth(update: (auth: PushSubscriptionAuth) => PushSubscriptionAuth): void;
  /**
   * Delivers to `recipients`, as `registrations()` returned them. One that was revoked, or whose
   * `auth` changed since, is skipped: the caller's decision was about a login that no longer holds.
   */
  send(
    recipients: readonly PushRegistration[],
    payload: PushPayload,
    kind?: NotificationKind,
  ): Promise<void>;
}

export function createPushNotifications(options: {
  logger: pino.Logger;
  filePath: string;
  now?: () => number;
  deliver?: (tokens: string[], payload: PushPayload) => Promise<void>;
}): PushNotifications {
  const now = options.now ?? Date.now;
  const store = new PushTokenStore(options.logger, options.filePath, now, PUSH_TOKEN_LEASE_MS);
  const service = new PushService({
    logger: options.logger,
    revokeToken: (token) => store.revokeToken(token),
  });
  const deliver =
    options.deliver ??
    ((tokens: string[], payload: PushPayload) => service.sendPush(tokens, payload));

  return {
    renew(renewal) {
      store.renewToken(renewal);
    },
    revoke(token) {
      store.revokeToken(token);
    },
    registrations() {
      return store.getActiveSubscriptions().map(({ token, auth, revision }) => ({
        token,
        auth,
        revision,
      }));
    },
    revokeWhere(matches) {
      store.revokeWhere(matches);
    },
    updateAuth(update) {
      store.updateAuth(update);
    },
    async send(recipients, payload, kind) {
      const revisions = new Map(recipients.map(({ token, revision }) => [token, revision]));
      const active = store.getActiveSubscriptions();
      const subscriptions = active.filter(
        ({ token, revision }) => revisions.get(token) === revision,
      );
      const fullTokens: string[] = [];
      const redactedTokens: string[] = [];
      for (const entry of subscriptions) {
        const preferences =
          entry.preferences !== undefined
            ? normalizeNotificationPreferences(entry.preferences)
            : LEGACY_PUSH_NOTIFICATION_PREFERENCES;
        const eligible = kind ? shouldDeliverNotification(preferences, kind) : preferences.enabled;
        if (!eligible) continue;
        if (preferences.hidePreviews) {
          redactedTokens.push(entry.token);
        } else {
          fullTokens.push(entry.token);
        }
      }
      options.logger.info(
        {
          tokenCount: fullTokens.length + redactedTokens.length,
          fullTokenCount: fullTokens.length,
          redactedTokenCount: redactedTokens.length,
          recipientCount: recipients.length,
          activeTokenCount: active.length,
          kind,
        },
        "Sending push notification",
      );
      const deliveries: Promise<void>[] = [];
      if (fullTokens.length > 0) {
        deliveries.push(deliver(fullTokens, payload));
      }
      if (redactedTokens.length > 0) {
        deliveries.push(deliver(redactedTokens, redactPushPayload(payload, kind)));
      }
      await Promise.all(deliveries);
    },
  };
}
