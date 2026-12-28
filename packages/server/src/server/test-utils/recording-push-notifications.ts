import type { NotificationKind } from "@getpaseo/protocol/notification-preferences";
import type {
  PushNotifications,
  PushPayload,
  PushRegistration,
  PushSubscriptionAuth,
  PushTokenRenewal,
} from "../push/index.js";

/** The login of a client on the host machine, which nothing on the host can refuse. */
export const OWNER_PUSH_AUTH: PushSubscriptionAuth = {
  version: 1,
  accountId: "owner",
  sessionId: "owner-session",
  parentSessionId: null,
  credentialId: null,
  authMethod: "local_credential",
  route: "local",
  transport: "direct",
  permissionCeiling: null,
  scope: null,
  sessionExpiresAt: null,
  sessionMetadata: null,
  passwordEpoch: null,
};

/** In-memory push notifications with one phone, the Owner's, that records what it is sent. */
export class RecordingPushNotifications implements PushNotifications {
  readonly sent: PushPayload[] = [];
  readonly sentWithKind: Array<{ payload: PushPayload; kind?: NotificationKind }> = [];
  private phones: PushRegistration[] = [
    { token: "ExponentPushToken[owner-phone]", auth: OWNER_PUSH_AUTH, revision: 0 },
  ];

  renew({ token, auth }: PushTokenRenewal): void {
    this.phones = [
      ...this.phones.filter((phone) => phone.token !== token),
      { token, auth, revision: 0 },
    ];
  }

  revoke(token: string): void {
    this.phones = this.phones.filter((phone) => phone.token !== token);
  }

  registrations(): readonly PushRegistration[] {
    return this.phones;
  }

  revokeWhere(matches: (auth: PushSubscriptionAuth | null) => boolean): void {
    this.phones = this.phones.filter((phone) => !matches(phone.auth));
  }

  updateAuth(update: (auth: PushSubscriptionAuth) => PushSubscriptionAuth): void {
    this.phones = this.phones.map((phone) => ({
      ...phone,
      auth: phone.auth && update(phone.auth),
    }));
  }

  async send(
    _recipients: readonly PushRegistration[],
    payload: PushPayload,
    kind?: NotificationKind,
  ): Promise<void> {
    this.sent.push(payload);
    this.sentWithKind.push({ payload, kind });
  }
}
