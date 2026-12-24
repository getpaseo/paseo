import { randomBytes as nodeCryptoRandomBytes } from "node:crypto";
import type { Logger } from "pino";
import type {
  AccessAccountEntry,
  AccessAccountSummary,
  AccessAccountUpsertExternalInput,
  AccessAvatarPayload,
  AccessAvatarSource,
  AccessCredentialSummary,
  AccessInvitationSummary,
  AccessInvitationTargetKind,
  AccessMode,
  AccessPolicy,
  DaemonPermission,
  KnownHelloRejectedReason,
  WSHelloMessage,
  AccessAccountUpdateRequest,
} from "@getpaseo/protocol/messages";
import { WS_CLOSE_DAEMON_AUTH_FAILED } from "@getpaseo/protocol/websocket-close-codes";
import type { DaemonPasswordStore } from "../auth/daemon-password-store.js";
import {
  assertPermissionsWithinCeiling,
  intersectPermissions,
  OWNER_PERMISSIONS,
  PermissionCeilingError,
} from "../authorization/index.js";
import type { DaemonDatabase } from "../database/index.js";
import { AccountAvatarStore } from "./internal/avatars.js";
import {
  buildDeviceAuthTranscript,
  isValidEd25519PublicKeyB64,
  verifyEd25519DeviceSignature,
} from "./internal/crypto.js";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { AccessError, type AccessDenialRequirement } from "./internal/errors.js";
import { accessSchema } from "./internal/schema.js";
import {
  AccessStore,
  resolveNextAccessPolicy,
  type ResolvedAccountRecord,
  toPublicAccountEntry,
} from "./internal/store.js";

// Only what code outside access/ needs. Everything else stays behind AccessService.
export { AccessError, accessSchema, buildDeviceAuthTranscript, isValidEd25519PublicKeyB64 };
export type { AccessDenialRequirement, ResolvedAccountRecord };

export const DEFAULT_INVITATION_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_INVITATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CHALLENGE_NONCE_BYTES = 32;

export type AccessAuthMethod =
  | "local_credential"
  | "password"
  | "unprotected"
  | "header_bearer"
  | "hub"
  | "plugin"
  | "device_key";

export interface ProvenDeviceIdentity {
  alg: "ed25519";
  publicKeyB64: string;
  label: string;
  clientType: string;
}

export interface AccessChallenge {
  nonce: string;
  daemonPublicKeyB64: string;
}

export interface AccessAdmission {
  principalId: string;
  accountId?: string;
  accountLabel?: string;
  credentialId?: string | null;
  permissions: readonly DaemonPermission[];
  authMethod: AccessAuthMethod;
  provenDevice?: ProvenDeviceIdentity;
}

export type AccessHttpAdmissionResult =
  | { ok: true; accountId: "owner" }
  | { ok: false; status: 401 | 429; throttled: boolean };

export type AccessWsUpgradeResult =
  | { kind: "none" }
  | { kind: "admitted"; admission: AccessAdmission }
  | { kind: "rejected"; closeCode: number; reason: string; throttled: boolean };

export type AccessHelloResolution =
  | { kind: "admitted"; admission: AccessAdmission }
  | {
      kind: "rejected";
      reason: KnownHelloRejectedReason | "throttled";
      message: string;
      authMethod: AccessAuthMethod | "invite";
    };

type PasswordAdmissionCheck =
  | { ok: true }
  | {
      ok: false;
      reason: "password_required" | "incorrect_password" | "throttled";
      message: string;
    };

type AgentMcpBearerAdmission = { ok: true } | { ok: false; throttled: boolean };

interface AccountAvatarRevision {
  accountId: string;
  avatarRevision: string | null;
}

interface AccountAvatarSnapshot extends AccountAvatarRevision {
  avatar: AccessAvatarPayload | null;
}

interface AccountRevocation {
  accountId: string;
  revoked: boolean;
}

/** How a caller reached the daemon: local IPC, TCP, relay, or a plugin service socket. */
export type AccessTransport = "local_ipc" | "direct" | "relay" | "plugin";

export type AccessSessionEvictTarget =
  | { kind: "account"; accountId: string }
  | { kind: "session"; sessionId: string };

export interface AccessCallerContext {
  accountId?: string;
  permissions: readonly DaemonPermission[];
  provenDevice?: ProvenDeviceIdentity;
  /** Absent means a plain TCP client. The daemon always sets it for a live session. */
  transport?: AccessTransport;
  /** The caller's live session, so policy changes can leave it connected. */
  sessionId?: string;
}

/** Who is making a change, for code that records one rather than checking permission to. */
export type AccessCallerIdentity = Omit<AccessCallerContext, "permissions">;

export interface AccessPolicyChange {
  previousPolicy: AccessPolicy;
  policy: AccessPolicy;
  enrolledCredential: AccessCredentialSummary | null;
}

export type AccessChangeEvent =
  | { kind: "accounts_changed" }
  | {
      kind: "policy_changed";
      previousPolicy: AccessPolicy;
      policy: AccessPolicy;
      enrolledCredential: AccessCredentialSummary | null;
      /** The session that made the change; it stays connected while others are re-evaluated. */
      originSessionId?: string;
      actor?: AccessCallerIdentity;
    }
  | {
      kind: "account_created";
      accountId: string;
      actor?: AccessCallerIdentity;
    }
  | {
      kind: "account_updated";
      accountId: string;
      labelChanged: boolean;
      permissionsChanged: boolean;
      actor?: AccessCallerIdentity;
    }
  | { kind: "account_revoked"; accountId: string; actor?: AccessCallerIdentity }
  | {
      kind: "credential_revoked";
      credentialId: string;
      accountId: string | null;
      actor?: AccessCallerIdentity;
    }
  | {
      kind: "invitation_changed";
      action: "created" | "redeemed" | "revoked";
      invitationId: string | null;
      targetAccountId: string | null;
      actor?: AccessCallerIdentity;
    };

export interface AccessServiceOptions {
  database: DaemonDatabase;
  paseoHome: string;
  serverId: string;
  daemonPublicKeyB64: string;
  passwordStore?: DaemonPasswordStore;
  logger?: Logger;
  now?: () => Date;
  randomBytes?: (size: number) => Buffer;
}

export class AccessService {
  private readonly store: AccessStore;
  private readonly avatars: AccountAvatarStore;
  private readonly serverId: string;
  private readonly daemonPublicKeyB64: string;
  private readonly passwordStore: DaemonPasswordStore | undefined;
  private readonly randomBytes: (size: number) => Buffer;
  private readonly logger: Logger | undefined;
  private readonly listeners = new Set<(event: AccessChangeEvent) => void>();
  // What the database holds. Read on every HTTP request, so it lives in memory; `applyPolicy` is
  // the only writer. Callers want `getPolicy()`, which also accounts for a daemon password.
  private policy: AccessPolicy;

  constructor(options: AccessServiceOptions) {
    const now = options.now ?? (() => new Date());
    this.randomBytes = options.randomBytes ?? ((size) => nodeCryptoRandomBytes(size));
    this.store = new AccessStore(options.database, now, this.randomBytes);
    this.avatars = new AccountAvatarStore(options.paseoHome);
    this.serverId = options.serverId;
    this.daemonPublicKeyB64 = options.daemonPublicKeyB64;
    this.passwordStore = options.passwordStore;
    this.logger = options.logger;
    this.policy = this.store.getPolicy();
    this.recordPasswordLogin();
  }

  subscribe(listener: (event: AccessChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // Listeners react to changes that already committed; one failing must not undo the RPC
  // or starve the others.
  private emit(event: AccessChangeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.logger?.error({ err: error, event: event.kind }, "Access change listener failed");
      }
    }
  }

  /** A daemon password is an owner login under access control, so having one turns it on. */
  getPolicy(): AccessPolicy {
    if (this.passwordStore?.getPasswordHash()) {
      return { ...this.policy, mode: "protected", relayRequiresAuth: true };
    }
    return this.policy;
  }

  isProtected(): boolean {
    return this.getPolicy().mode === "protected";
  }

  /** The credential kinds a client may retry with after a hello rejection. */
  acceptedAuthMethods(rejectionReason: string): string[] {
    const passwordConfigured = Boolean(this.passwordStore?.getPasswordHash());
    switch (rejectionReason) {
      case "password_required":
      case "incorrect_password":
        return ["password"];
      case "auth_required":
      case "invalid_credential":
      case "credential_revoked":
        return passwordConfigured
          ? ["password", "device_auth", "invite"]
          : ["device_auth", "invite"];
      case "invalid_invite":
      case "invite_expired":
      case "invite_used":
        return ["invite"];
      case "account_revoked":
        return ["device_auth", "invite"];
      default:
        return [];
    }
  }

  getAccountSummary(accountId: string): AccessAccountSummary | null {
    return this.store.getActiveAccountSummary(accountId);
  }

  /**
   * Resolves an account's live record, intersecting its current permissions (`[]` when revoked)
   * with an optional ceiling. The ceiling can only narrow, never restore or widen.
   */
  resolveAccount(
    accountId: string,
    permissionCeiling?: readonly DaemonPermission[],
  ): ResolvedAccountRecord | null {
    const account = this.store.getAccount(accountId);
    if (!account) {
      return null;
    }
    const livePermissions = account.revokedAt === null ? account.permissions : [];
    const permissions = intersectPermissions(livePermissions, permissionCeiling);
    return { ...account, permissions };
  }

  ensureServiceAccount(input: {
    id: string;
    label: string;
    permissions: readonly DaemonPermission[];
    metadata?: Record<string, JsonValue>;
  }): ResolvedAccountRecord {
    return this.store.ensureServiceAccount({
      id: input.id,
      label: input.label,
      permissions: input.permissions,
      metadata: input.metadata ?? {},
    });
  }

  /**
   * Re-validates an admission after an async gate (credential active, account not revoked,
   * live permissions intersected with any explicit ceiling, and expiry not elapsed).
   */
  refreshAdmission(
    input: {
      accountId?: string;
      credentialId?: string | null;
      permissionCeiling?: readonly DaemonPermission[];
      expiresAt?: number;
      authMethod: AccessAuthMethod;
    },
    nowMs: number = Date.now(),
  ):
    | { kind: "admitted"; accountLabel?: string; permissions?: readonly DaemonPermission[] }
    | { kind: "rejected"; reason: string; message: string; authMethod: AccessAuthMethod } {
    if (input.credentialId && !this.store.isCredentialActive(input.credentialId)) {
      return {
        kind: "rejected",
        reason: "credential_revoked",
        message: "Credential revoked",
        authMethod: input.authMethod,
      };
    }
    let accountLabel: string | undefined;
    let permissions: readonly DaemonPermission[] | undefined;
    if (input.accountId) {
      const liveAccount = this.resolveAccount(input.accountId);
      if (!liveAccount || liveAccount.revokedAt !== null) {
        return {
          kind: "rejected",
          reason: "account_revoked",
          message: "Account is revoked",
          authMethod: input.authMethod,
        };
      }
      accountLabel = liveAccount.label;
      permissions = intersectPermissions(liveAccount.permissions, input.permissionCeiling);
    }
    if (input.expiresAt !== undefined && input.expiresAt <= nowMs) {
      return {
        kind: "rejected",
        reason: input.authMethod === "plugin" ? "plugin_auth_required" : "auth_required",
        message: "Session expired",
        authMethod: input.authMethod,
      };
    }
    return {
      kind: "admitted",
      ...(accountLabel !== undefined ? { accountLabel } : {}),
      ...(permissions !== undefined ? { permissions } : {}),
    };
  }

  getAccountPermissions(accountId: string): DaemonPermission[] | null {
    const account = this.store.getAccount(accountId);
    if (!account || account.revokedAt !== null) {
      return null;
    }
    return account.permissions;
  }

  createChallenge(): AccessChallenge {
    return {
      nonce: this.randomBytes(CHALLENGE_NONCE_BYTES).toString("base64"),
      daemonPublicKeyB64: this.daemonPublicKeyB64,
    };
  }

  verifyChallengeProof(input: {
    challenge: AccessChallenge;
    publicKeyB64: string;
    signatureB64: string;
  }): boolean {
    const transcript = buildDeviceAuthTranscript({
      serverId: this.serverId,
      daemonPublicKeyB64: input.challenge.daemonPublicKeyB64,
      nonce: input.challenge.nonce,
    });
    return verifyEd25519DeviceSignature({
      publicKeyB64: input.publicKeyB64,
      signatureB64: input.signatureB64,
      transcript,
    });
  }

  private buildOwnerAdmission(input: {
    authMethod: AccessAuthMethod;
    credentialId?: string;
    provenDevice?: ProvenDeviceIdentity;
  }): AccessAdmission {
    const { authMethod, credentialId = null, provenDevice } = input;
    const owner = this.store.getActiveAccountSummary("owner");
    return {
      principalId: "owner",
      accountId: "owner",
      accountLabel: owner?.label ?? "Owner",
      credentialId,
      permissions: OWNER_PERMISSIONS,
      authMethod,
      ...(provenDevice ? { provenDevice } : {}),
    };
  }

  private async verifyPasswordForAdmission(
    auth: WSHelloMessage["auth"],
    versionBefore: number,
  ): Promise<PasswordAdmissionCheck> {
    const passwordStore = this.passwordStore;
    if (!passwordStore || !passwordStore.getPasswordHash()) {
      return { ok: true };
    }
    if (!auth) {
      return { ok: false, reason: "password_required", message: "Daemon password required" };
    }
    if (auth.kind !== "password") {
      return { ok: false, reason: "incorrect_password", message: "Incorrect password" };
    }
    const verification = await passwordStore.verify(auth.password);
    if (verification.throttled) {
      return { ok: false, reason: "throttled", message: "Too many password attempts" };
    }
    if (
      !verification.ok ||
      (passwordStore.getVersion() !== versionBefore && passwordStore.getPasswordHash())
    ) {
      return { ok: false, reason: "incorrect_password", message: "Incorrect password" };
    }
    return { ok: true };
  }

  /**
   * Whether a `hello` is authenticated on its own proof although the upgrade already admitted its
   * socket. A bearer header is read before the `hello`, for clients that send the password only
   * there. A `hello` with the password and a device key is admitted on those instead, so the device
   * is enrolled and its session stands on that credential.
   */
  helloSupersedesUpgrade(
    upgrade: { authMethod?: AccessAuthMethod },
    hello: WSHelloMessage,
  ): boolean {
    return (
      upgrade.authMethod === "header_bearer" &&
      hello.auth?.kind === "password" &&
      hello.device !== undefined
    );
  }

  async admitWsUpgrade(input: {
    localIpc: boolean;
    bearerToken: string | null;
  }): Promise<AccessWsUpgradeResult> {
    if (input.localIpc) {
      return {
        kind: "admitted",
        admission: this.buildOwnerAdmission({ authMethod: "local_credential" }),
      };
    }
    if (input.bearerToken === null) {
      return { kind: "none" };
    }

    const passwordStore = this.passwordStore;
    const passwordHash = passwordStore?.getPasswordHash();
    if (!passwordHash || !passwordStore) {
      if (this.policy.mode === "protected") {
        return {
          kind: "rejected",
          closeCode: WS_CLOSE_DAEMON_AUTH_FAILED,
          reason: "Authentication failed",
          throttled: false,
        };
      }
      return { kind: "none" };
    }

    const versionBefore = passwordStore.getVersion();
    const verification = await passwordStore.verify(input.bearerToken);
    if (!verification.ok) {
      return {
        kind: "rejected",
        closeCode: verification.throttled ? 4408 : WS_CLOSE_DAEMON_AUTH_FAILED,
        reason: verification.throttled ? "Too many password attempts" : "Incorrect password",
        throttled: verification.throttled,
      };
    }
    if (passwordStore.getVersion() !== versionBefore && passwordStore.getPasswordHash()) {
      return {
        kind: "rejected",
        closeCode: WS_CLOSE_DAEMON_AUTH_FAILED,
        reason: "Incorrect password",
        throttled: false,
      };
    }

    return {
      kind: "admitted",
      admission: this.buildOwnerAdmission({ authMethod: "header_bearer" }),
    };
  }

  async admitHttpRequest(input: {
    localIpc: boolean;
    bearerToken: string | null;
  }): Promise<AccessHttpAdmissionResult> {
    if (input.localIpc) {
      return { ok: true, accountId: "owner" };
    }

    const passwordStore = this.passwordStore;
    const passwordHash = passwordStore?.getPasswordHash();
    if (!passwordHash || !passwordStore) {
      if (this.policy.mode === "protected") {
        return { ok: false, status: 401, throttled: false };
      }
      return { ok: true, accountId: "owner" };
    }

    if (input.bearerToken === null) {
      return { ok: false, status: 401, throttled: false };
    }
    const verification = await passwordStore.verify(input.bearerToken);
    if (!verification.ok) {
      return {
        ok: false,
        status: verification.throttled ? 429 : 401,
        throttled: verification.throttled,
      };
    }
    return { ok: true, accountId: "owner" };
  }

  async admitAgentMcpBearer(input: {
    localIpc: boolean;
    bearerToken: string | null;
    hasAuthorizationHeader: boolean;
  }): Promise<AgentMcpBearerAdmission> {
    if (input.bearerToken === null) {
      return input.localIpc && !input.hasAuthorizationHeader
        ? { ok: true }
        : { ok: false, throttled: false };
    }
    const passwordStore = this.passwordStore;
    if (!passwordStore || !passwordStore.getPasswordHash()) {
      return { ok: false, throttled: false };
    }
    const verification = await passwordStore.verify(input.bearerToken);
    if (verification.ok) {
      return { ok: true };
    }
    return { ok: false, throttled: verification.throttled };
  }

  async resolveHello(input: {
    hello: WSHelloMessage;
    transport?: "direct" | "relay";
    provenDevice?: ProvenDeviceIdentity;
    beforeInvitationRedeem?: (invitation: {
      targetKind: AccessInvitationTargetKind;
      targetAccountId: string | null;
    }) => Promise<{ allowed: true } | { allowed: false; message: string }>;
  }): Promise<AccessHelloResolution> {
    const policy = this.getPolicy();
    const transport = input.transport ?? "direct";
    const authRequired =
      policy.mode === "protected" || (policy.relayRequiresAuth && transport === "relay");
    const passwordStore = this.passwordStore;
    const passwordConfigured = Boolean(passwordStore?.getPasswordHash());
    const versionBefore = passwordStore?.getVersion() ?? 0;

    if (input.hello.invite !== undefined) {
      return await this.resolveInviteHello(
        input.hello,
        input.provenDevice,
        input.beforeInvitationRedeem,
      );
    }

    if (input.provenDevice) {
      const deviceResolution = await this.resolveProvenDeviceHello({
        hello: input.hello,
        provenDevice: input.provenDevice,
        passwordConfigured,
        versionBefore,
      });
      if (deviceResolution) {
        return deviceResolution;
      }
    }

    return this.resolvePasswordOrOpenHello({
      hello: input.hello,
      provenDevice: input.provenDevice,
      passwordConfigured,
      versionBefore,
      authRequired,
    });
  }

  private async resolveInviteHello(
    hello: WSHelloMessage,
    provenDevice: ProvenDeviceIdentity | undefined,
    beforeInvitationRedeem?: (invitation: {
      targetKind: AccessInvitationTargetKind;
      targetAccountId: string | null;
    }) => Promise<{ allowed: true } | { allowed: false; message: string }>,
  ): Promise<AccessHelloResolution> {
    if (!provenDevice || hello.invite === undefined) {
      return {
        kind: "rejected",
        reason: "invalid_invite",
        message: "Device authentication is required to redeem an invitation",
        authMethod: "invite",
      };
    }
    if (beforeInvitationRedeem) {
      const pendingInvite = this.store.peekInvitationByToken(hello.invite);
      if (pendingInvite) {
        const decision = await beforeInvitationRedeem(pendingInvite);
        if (!decision.allowed) {
          return {
            kind: "rejected",
            reason: "auth_required",
            message: decision.message,
            authMethod: "invite",
          };
        }
      }
    }
    const redemption = this.store.redeemInvitation({
      token: hello.invite,
      alg: provenDevice.alg,
      publicKeyB64: provenDevice.publicKeyB64,
      label: provenDevice.label,
      clientType: hello.clientType,
    });
    if (redemption.kind === "rejected") {
      return {
        kind: "rejected",
        reason: redemption.reason,
        message: redemption.message,
        authMethod: "invite",
      };
    }
    if (redemption.createdAccount) {
      this.emit({ kind: "account_created", accountId: redemption.account.id });
    }
    this.emit({
      kind: "invitation_changed",
      action: "redeemed",
      invitationId: redemption.invitationId,
      targetAccountId: redemption.account.id,
    });
    this.emit({ kind: "accounts_changed" });
    return {
      kind: "admitted",
      admission: {
        principalId: redemption.account.id,
        accountId: redemption.account.id,
        accountLabel: redemption.account.label,
        credentialId: redemption.credential.id,
        permissions: redemption.account.permissions,
        authMethod: "device_key",
        provenDevice,
      },
    };
  }

  private async resolveProvenDeviceHello(input: {
    hello: WSHelloMessage;
    provenDevice: ProvenDeviceIdentity;
    passwordConfigured: boolean;
    versionBefore: number;
  }): Promise<AccessHelloResolution | null> {
    const resolved = this.store.resolveCredentialByPublicKey(input.provenDevice.publicKeyB64);
    if (!resolved) {
      return null;
    }
    if (resolved.account.revokedAt === null && resolved.credential.revokedAt === null) {
      if (input.passwordConfigured && input.hello.auth !== undefined) {
        const passwordCheck = await this.verifyPasswordForAdmission(
          input.hello.auth,
          input.versionBefore,
        );
        if (!passwordCheck.ok) {
          return {
            kind: "rejected",
            reason: passwordCheck.reason,
            message: passwordCheck.message,
            authMethod: "password",
          };
        }
      }
      return {
        kind: "admitted",
        admission: {
          principalId: resolved.account.id,
          accountId: resolved.account.id,
          accountLabel: resolved.account.label,
          credentialId: resolved.credential.id,
          permissions: resolved.account.permissions,
          authMethod: "device_key",
          provenDevice: input.provenDevice,
        },
      };
    }
    if (input.passwordConfigured && input.hello.auth !== undefined) {
      return this.resolvePasswordEnrollmentHello({
        auth: input.hello.auth,
        versionBefore: input.versionBefore,
        provenDevice: input.provenDevice,
      });
    }
    return resolved.account.revokedAt !== null
      ? {
          kind: "rejected",
          reason: "account_revoked",
          message: "Account has been revoked",
          authMethod: "device_key",
        }
      : {
          kind: "rejected",
          reason: "credential_revoked",
          message: "Device credential has been revoked",
          authMethod: "device_key",
        };
  }

  private async resolvePasswordOrOpenHello(input: {
    hello: WSHelloMessage;
    provenDevice?: ProvenDeviceIdentity;
    passwordConfigured: boolean;
    versionBefore: number;
    authRequired: boolean;
  }): Promise<AccessHelloResolution> {
    if (input.passwordConfigured) {
      return this.resolvePasswordEnrollmentHello({
        auth: input.hello.auth,
        versionBefore: input.versionBefore,
        provenDevice: input.provenDevice,
      });
    }
    if (input.authRequired) {
      return {
        kind: "rejected",
        reason: "auth_required",
        message: "Daemon requires authentication",
        authMethod: input.provenDevice ? "device_key" : "unprotected",
      };
    }
    return {
      kind: "admitted",
      admission: this.buildOwnerAdmission({
        authMethod: "unprotected",
        provenDevice: input.provenDevice,
      }),
    };
  }

  private async resolvePasswordEnrollmentHello(input: {
    auth: WSHelloMessage["auth"];
    versionBefore: number;
    provenDevice?: ProvenDeviceIdentity;
  }): Promise<AccessHelloResolution> {
    const { auth, versionBefore, provenDevice } = input;
    const passwordCheck = await this.verifyPasswordForAdmission(auth, versionBefore);
    if (!passwordCheck.ok) {
      return {
        kind: "rejected",
        reason: passwordCheck.reason,
        message: passwordCheck.message,
        authMethod: "password",
      };
    }
    if (provenDevice) {
      const enrolled = this.store.enrollPasswordDevice({
        alg: provenDevice.alg,
        publicKeyB64: provenDevice.publicKeyB64,
        label: provenDevice.label,
        clientType: provenDevice.clientType,
      });
      if (enrolled.replaced) {
        this.emit({ kind: "credential_revoked", ...enrolled.replaced });
      }
      this.emit({ kind: "accounts_changed" });
      return {
        kind: "admitted",
        admission: this.buildOwnerAdmission({
          authMethod: "password",
          credentialId: enrolled.credential.id,
          provenDevice,
        }),
      };
    }
    return {
      kind: "admitted",
      admission: this.buildOwnerAdmission({ authMethod: "password" }),
    };
  }

  getStatus(callerAccountId: string): {
    policy: AccessPolicy;
    currentAccount: AccessAccountSummary & { permissions: DaemonPermission[] };
  } {
    const account = this.store.getAccount(callerAccountId);
    if (!account || account.revokedAt !== null) {
      throw new AccessError("account_revoked", "Account is revoked or unavailable");
    }
    return {
      policy: this.getPolicy(),
      currentAccount: {
        id: account.id,
        service: account.service,
        label: account.label,
        avatarRevision: account.avatarRevision,
        permissions: account.permissions,
      },
    };
  }

  previewPolicy(input: { mode?: AccessMode; relayRequiresAuth?: boolean }): {
    previousMode: AccessMode;
    mode: AccessMode;
    previousRelayRequiresAuth: boolean;
    relayRequiresAuth: boolean;
  } {
    const current = this.getPolicy();
    const next = resolveNextAccessPolicy(current, input);
    return {
      previousMode: current.mode,
      mode: next.mode,
      previousRelayRequiresAuth: current.relayRequiresAuth,
      relayRequiresAuth: next.relayRequiresAuth,
    };
  }

  setPolicy(
    caller: AccessCallerContext,
    input: { mode?: AccessMode; relayRequiresAuth?: boolean },
  ): AccessPolicyChange {
    this.requireManagePermission(caller);
    this.requireAllowedChange(input);
    this.requireWayBackIn(caller, input);
    if (this.relaxesPolicy(input)) {
      this.requireOwnerGradeAuthority(caller);
    }
    const change = this.applyPolicy(caller, input);
    this.emit({
      kind: "policy_changed",
      ...change,
      ...(caller.sessionId ? { originSessionId: caller.sessionId } : {}),
      actor: callerIdentityOf(caller),
    });
    return change;
  }

  /**
   * Call after a daemon password is set. Writes down that access control is on, so removing the
   * password later leaves it on, and enrolls the caller's device in the same write.
   *
   * A `PASEO_PASSWORD` is never written down: unsetting it brings back what was stored. Returns
   * null when there was nothing to record. Announces no policy change: setting a password drops
   * sessions itself, and that one pass covers what the change would.
   */
  recordPasswordLogin(caller?: AccessCallerIdentity): AccessPolicyChange | null {
    const password = this.passwordStore?.getStatus();
    if (!password?.configured || password.managedByEnv || this.policy.mode === "protected") {
      return null;
    }
    return this.applyPolicy(caller, { mode: "protected" });
  }

  private applyPolicy(
    caller: AccessCallerIdentity | undefined,
    input: { mode?: AccessMode; relayRequiresAuth?: boolean },
  ): AccessPolicyChange {
    const previousPolicy = this.getPolicy();
    const result = this.store.setPolicy({
      mode: input.mode,
      relayRequiresAuth: input.relayRequiresAuth,
      enrollCallerDevice:
        caller?.provenDevice && caller.accountId && this.enrollsCallerDevice(input)
          ? {
              accountId: caller.accountId,
              alg: caller.provenDevice.alg,
              publicKeyB64: caller.provenDevice.publicKeyB64,
              label: caller.provenDevice.label,
              clientType: caller.provenDevice.clientType,
            }
          : undefined,
    });
    this.policy = result.policy;
    const change: AccessPolicyChange = {
      previousPolicy,
      policy: this.getPolicy(),
      enrolledCredential: result.enrolledCredential,
    };
    if (change.enrolledCredential) {
      this.emit({ kind: "accounts_changed" });
    }
    return change;
  }

  listAccounts(caller: AccessCallerContext): {
    accounts: AccessAccountEntry[];
    invitations?: AccessInvitationSummary[];
  } {
    const includeSensitive = this.managesAccess(caller);
    return this.store.listAccounts({ includeSensitive, selfAccountId: caller.accountId });
  }

  updateAccount(
    caller: AccessCallerContext,
    { accountId, ...patch }: Omit<AccessAccountUpdateRequest, "type" | "requestId">,
  ): { account: AccessAccountEntry; permissionsChanged: boolean } {
    const targetAccountId = this.authorizeAccountEdit(caller, accountId);
    // Permissions and metadata both decide how an account is treated (plugins read metadata), so
    // changing either takes access.manage, even on your own account.
    if (patch.permissions !== undefined || patch.metadata !== undefined) {
      this.requireManagePermission(caller);
    }
    if (patch.permissions !== undefined) {
      this.enforcePermissionCeiling(caller.permissions, patch.permissions);
    }

    const result = this.store.updateAccount(targetAccountId, patch);
    const account = this.managesAccess(caller)
      ? result.account
      : toPublicAccountEntry(result.account, caller.accountId);
    this.emitAccountUpdated(targetAccountId, result, callerIdentityOf(caller));
    return { account, permissionsChanged: result.permissionsChanged };
  }

  /**
   * Resolves an identity asserted by a pluggable access authenticator against live account state.
   * External identities reuse the unique `(external_provider, external_subject)` upsert path.
   */
  resolvePluginAuthenticatedAccount(
    identity:
      | { type: "account"; accountId: string }
      | {
          type: "external";
          provider: string;
          subject: string;
          label?: string;
          permissions?: readonly DaemonPermission[];
          service?: boolean;
          metadata?: Readonly<Record<string, JsonValue>>;
        },
  ): AccessHelloResolution {
    if (identity.type === "account") {
      return this.resolvePluginAccountById(identity.accountId);
    }
    return this.resolvePluginExternalIdentity(identity);
  }

  private resolvePluginAccountById(accountId: string): AccessHelloResolution {
    const account = this.store.getAccount(accountId);
    if (!account) return this.rejectPluginAuth("invalid_credential", "Account not found");
    if (account.revokedAt !== null)
      return this.rejectPluginAuth("account_revoked", "Account is revoked");
    return this.admitPluginAccount(account);
  }

  private rejectPluginAuth(
    reason: KnownHelloRejectedReason,
    message: string,
  ): AccessHelloResolution {
    return { kind: "rejected", reason, message, authMethod: "plugin" };
  }

  private admitPluginAccount(account: {
    id: string;
    label: string;
    permissions?: readonly DaemonPermission[];
  }): AccessHelloResolution {
    return {
      kind: "admitted",
      admission: {
        principalId: account.id,
        accountId: account.id,
        accountLabel: account.label,
        credentialId: null,
        permissions: account.permissions ?? [],
        authMethod: "plugin",
      },
    };
  }

  private resolvePluginExternalIdentity(identity: {
    provider: string;
    subject: string;
    label?: string;
    permissions?: readonly DaemonPermission[];
    service?: boolean;
    metadata?: Readonly<Record<string, JsonValue>>;
  }): AccessHelloResolution {
    const existing = this.store.getAccountByExternalIdentity(identity.provider, identity.subject);
    if (existing !== null && existing.revokedAt !== null) {
      return this.rejectPluginAuth("account_revoked", "Account is revoked");
    }
    const effectivePermissions = identity.permissions ?? existing?.permissions;
    if (!effectivePermissions || effectivePermissions.length === 0) {
      return this.rejectPluginAuth(
        "invalid_credential",
        "External identity requires at least one permission",
      );
    }
    try {
      const result = this.store.upsertExternalAccount({
        provider: identity.provider,
        subject: identity.subject,
        label: identity.label ?? existing?.label ?? identity.subject,
        permissions: effectivePermissions,
        ...(identity.service !== undefined ? { service: identity.service } : {}),
        ...(identity.metadata !== undefined ? { metadata: identity.metadata } : {}),
      });
      this.publishExternalUpsertResult(result);
      return this.admitPluginAccount(result.account);
    } catch (error) {
      const reason =
        error instanceof AccessError && error.code === "account_revoked"
          ? "account_revoked"
          : "invalid_credential";
      return this.rejectPluginAuth(
        reason,
        error instanceof Error ? error.message : "Failed to resolve external account",
      );
    }
  }

  upsertExternalAccount(
    caller: AccessCallerContext,
    input: AccessAccountUpsertExternalInput,
  ): { account: AccessAccountEntry; created: boolean; permissionsChanged: boolean } {
    this.requireManagePermission(caller);
    this.enforcePermissionCeiling(caller.permissions, input.permissions);
    const result = this.store.upsertExternalAccount(input);
    this.publishExternalUpsertResult(result, callerIdentityOf(caller));
    return {
      account: result.account,
      created: result.created,
      permissionsChanged: result.permissionsChanged,
    };
  }

  private publishExternalUpsertResult(
    result: {
      account: AccessAccountEntry;
      created: boolean;
      labelChanged: boolean;
      permissionsChanged: boolean;
    },
    actor?: AccessCallerIdentity,
  ): void {
    if (result.created) {
      this.emit({
        kind: "account_created",
        accountId: result.account.id,
        ...(actor ? { actor } : {}),
      });
      this.emit({ kind: "accounts_changed" });
    } else {
      this.emitAccountUpdated(result.account.id, result, actor);
    }
  }

  private emitAccountUpdated(
    accountId: string,
    changes: { labelChanged: boolean; permissionsChanged: boolean },
    actor?: AccessCallerIdentity,
  ): void {
    this.emit({
      kind: "account_updated",
      accountId,
      labelChanged: changes.labelChanged,
      permissionsChanged: changes.permissionsChanged,
      ...(actor ? { actor } : {}),
    });
    this.emit({ kind: "accounts_changed" });
  }

  parseSessionEvictTarget(raw: {
    sessionId?: string;
    accountId?: string;
  }): AccessSessionEvictTarget {
    const sessionId = raw.sessionId?.trim() ?? "";
    const accountId = raw.accountId?.trim() ?? "";
    if (sessionId.length > 0 === accountId.length > 0) {
      throw new AccessError("invalid_input", "Specify exactly one of sessionId or accountId");
    }
    return accountId.length > 0 ? { kind: "account", accountId } : { kind: "session", sessionId };
  }

  authorizeSessionEvict(
    caller: AccessCallerContext,
    targetAccountIds: readonly (string | undefined)[],
  ): void {
    this.requireManagePermission(caller);
    for (const accountId of targetAccountIds) {
      if (accountId !== undefined) {
        this.requireOwnerToTouchOwner(caller, accountId);
      }
    }
  }

  async setAccountAvatar(
    caller: AccessCallerContext,
    input: { accountId?: string; source: AccessAvatarSource },
  ): Promise<AccountAvatarRevision> {
    const targetAccountId = this.authorizeAccountEdit(caller, input.accountId);

    return this.avatars.serialize(targetAccountId, async () => {
      const existing = this.store.getAccount(targetAccountId);
      if (!existing) {
        throw new AccessError("account_not_found", "Account not found");
      }
      if (existing.revokedAt !== null) {
        throw new AccessError("account_revoked", "Account is revoked");
      }

      const { avatarRevision, rollback } = await this.avatars.applySource(
        targetAccountId,
        input.source,
      );
      try {
        this.store.setAvatarRevision(targetAccountId, avatarRevision);
      } catch (error) {
        await rollback().catch((rollbackError: unknown) => {
          this.logger?.warn(
            { err: rollbackError, accountId: targetAccountId },
            "Failed to restore previous account avatar",
          );
        });
        throw error;
      }

      this.emit({
        kind: "account_updated",
        accountId: targetAccountId,
        labelChanged: false,
        permissionsChanged: false,
        actor: callerIdentityOf(caller),
      });
      this.emit({ kind: "accounts_changed" });
      return { accountId: targetAccountId, avatarRevision };
    });
  }

  // Read under the account's write lock, so the image and the revision come from one state.
  getAccountAvatar(accountId: string): Promise<AccountAvatarSnapshot> {
    return this.avatars.serialize(accountId, async () => {
      const account = this.store.getAccount(accountId);
      if (!account) {
        throw new AccessError("account_not_found", "Account not found");
      }
      if (account.avatarRevision === null) {
        return { accountId, avatarRevision: null, avatar: null };
      }
      const avatar = await this.avatars.read(accountId);
      return {
        accountId,
        avatarRevision: avatar ? account.avatarRevision : null,
        avatar,
      };
    });
  }

  async revokeAccount(caller: AccessCallerContext, accountId: string): Promise<AccountRevocation> {
    this.requireManagePermission(caller);
    const revoked = this.store.revokeAccount(accountId);
    if (!revoked) {
      return { accountId, revoked };
    }
    // Live sockets are evicted from these events, so they go out before any file cleanup.
    this.emit({ kind: "account_revoked", accountId, actor: callerIdentityOf(caller) });
    this.emit({ kind: "accounts_changed" });
    await this.avatars
      .serialize(accountId, () => this.avatars.remove(accountId))
      .catch((error: unknown) => {
        this.logger?.warn({ err: error, accountId }, "Failed to remove revoked account avatar");
      });
    return { accountId, revoked };
  }

  revokeCredential(
    caller: AccessCallerContext,
    credentialId: string,
  ): { credentialId: string; revoked: boolean } {
    const credentialAccountId = this.store.getCredentialAccountId(credentialId);
    if (this.managesAccess(caller)) {
      if (credentialAccountId !== null) {
        this.requireOwnerToTouchOwner(caller, credentialAccountId);
      }
    } else if (!caller.accountId || credentialAccountId !== caller.accountId) {
      // A device may revoke only its own account's credentials. A foreign or unknown id gets the
      // same answer, so a caller cannot probe which credential ids exist.
      throw new AccessError("permission_denied", "You can only revoke your own devices", {
        kind: "any_permission",
        permissions: ["access.manage"],
      });
    }
    const revoked = this.store.revokeCredential(credentialId);
    if (revoked) {
      this.emit({
        kind: "credential_revoked",
        credentialId,
        accountId: credentialAccountId,
        actor: callerIdentityOf(caller),
      });
      this.emit({ kind: "accounts_changed" });
    }
    return { credentialId, revoked };
  }

  createInvitation(
    caller: AccessCallerContext,
    input: {
      targetKind: AccessInvitationTargetKind;
      targetAccountId?: string;
      targetLabel?: string;
      targetPermissions?: readonly DaemonPermission[];
      expiresInMs?: number;
    },
  ): { invitation: AccessInvitationSummary; token: string } {
    this.requireManagePermission(caller);
    if (!caller.accountId) {
      throw new AccessError("permission_denied", "Authenticated daemon account is required", {
        kind: "authenticated_account",
      });
    }

    const expiresInMs = input.expiresInMs ?? DEFAULT_INVITATION_TTL_MS;
    if (!Number.isFinite(expiresInMs) || expiresInMs <= 0 || expiresInMs > MAX_INVITATION_TTL_MS) {
      throw new AccessError(
        "invalid_input",
        `expiresInMs must be between 1 and ${MAX_INVITATION_TTL_MS}`,
      );
    }

    if (input.targetKind === "existing_account") {
      if (!input.targetAccountId) {
        throw new AccessError(
          "invalid_input",
          "targetAccountId is required for existing_account invitations",
        );
      }
      const targetAccount = this.store.getAccount(input.targetAccountId);
      if (!targetAccount) {
        throw new AccessError("account_not_found", "Target account not found");
      }
      if (targetAccount.revokedAt !== null) {
        throw new AccessError("account_revoked", "Target account is revoked");
      }
      this.requireOwnerToTouchOwner(caller, targetAccount.id);
      this.enforcePermissionCeiling(caller.permissions, targetAccount.permissions);
    } else {
      if (!input.targetPermissions || input.targetPermissions.length === 0) {
        throw new AccessError(
          "invalid_input",
          "targetPermissions is required for new_account invitations",
        );
      }
      this.enforcePermissionCeiling(caller.permissions, input.targetPermissions);
    }

    const created = this.store.createInvitation({
      createdByAccountId: caller.accountId,
      targetKind: input.targetKind,
      targetAccountId: input.targetAccountId,
      targetLabel: input.targetLabel,
      targetPermissions: input.targetPermissions,
      expiresInMs,
    });
    this.emit({
      kind: "invitation_changed",
      action: "created",
      invitationId: created.invitation.id,
      targetAccountId: created.invitation.targetAccountId,
      actor: callerIdentityOf(caller),
    });
    this.emit({ kind: "accounts_changed" });
    return created;
  }

  listInvitations(caller: AccessCallerContext): AccessInvitationSummary[] {
    this.requireManagePermission(caller);
    return this.store.listInvitations();
  }

  revokeInvitation(
    caller: AccessCallerContext,
    invitationId: string,
  ): { invitationId: string; revoked: boolean } {
    this.requireManagePermission(caller);
    const { revoked, targetAccountId } = this.store.revokeInvitation(invitationId, (accountId) => {
      this.requireOwnerToTouchOwner(caller, accountId);
    });
    if (revoked) {
      this.emit({
        kind: "invitation_changed",
        action: "revoked",
        invitationId,
        targetAccountId,
        actor: callerIdentityOf(caller),
      });
      this.emit({ kind: "accounts_changed" });
    }
    return { invitationId, revoked };
  }

  /**
   * A caller may edit their own account, or any account when they hold `access.manage`.
   * Returns the resolved target account id.
   */
  private authorizeAccountEdit(caller: AccessCallerContext, requestedAccountId?: string): string {
    const targetAccountId = requestedAccountId ?? caller.accountId;
    if (!targetAccountId) {
      throw new AccessError("invalid_input", "Target accountId is required");
    }
    if (caller.accountId !== targetAccountId) {
      this.requireManagePermission(caller);
      this.requireOwnerToTouchOwner(caller, targetAccountId);
    }
    return targetAccountId;
  }

  // Delegated managers administer other accounts, but the owner is the root of trust.
  private requireOwnerToTouchOwner(caller: AccessCallerContext, targetAccountId: string): void {
    if (targetAccountId === "owner" && caller.accountId !== "owner") {
      throw new AccessError("permission_denied", "Only the owner can modify the owner account", {
        kind: "owner_account",
      });
    }
  }

  // Changes that would contradict a password, or be overridden as soon as they were stored.
  private requireAllowedChange(input: { mode?: AccessMode; relayRequiresAuth?: boolean }): void {
    const password = this.passwordStore?.getStatus();
    if (input.mode === "open" && password?.configured) {
      throw new AccessError(
        "invalid_input",
        password.managedByEnv
          ? "Access control cannot be disabled while PASEO_PASSWORD is set"
          : "Remove the daemon password before disabling access control",
      );
    }
    if (input.relayRequiresAuth !== false) return;
    const cause = this.whatKeepsRelaySignInOn(input.mode);
    if (cause) {
      throw new AccessError("invalid_input", `Relay sign-in cannot be turned off while ${cause}`);
    }
  }

  private whatKeepsRelaySignInOn(nextMode?: AccessMode): string | null {
    const password = this.passwordStore?.getStatus();
    if (password?.configured) {
      return password.managedByEnv ? "PASEO_PASSWORD is set" : "a host password is set";
    }
    return (nextMode ?? this.getPolicy().mode) === "protected" ? "access control is on" : null;
  }

  // Open mode, and a relay without sign-in, admit unauthenticated clients as owner.
  private relaxesPolicy(input: { mode?: AccessMode; relayRequiresAuth?: boolean }): boolean {
    const current = this.getPolicy();
    return (
      (input.mode === "open" && current.mode === "protected") ||
      (input.relayRequiresAuth === false && current.relayRequiresAuth)
    );
  }

  // A manager can only hand out what they hold, so they cannot hand out the owner's authority
  // by relaxing the policy either.
  private requireOwnerGradeAuthority(caller: AccessCallerContext): void {
    if (OWNER_PERMISSIONS.every((permission) => caller.permissions.includes(permission))) {
      return;
    }
    throw new AccessError(
      "permission_denied",
      "Relaxing the access policy requires every owner permission",
      { kind: "all_permissions", permissions: OWNER_PERMISSIONS },
    );
  }

  // A remote caller that turns authentication on is evicted on its next reconnect unless the
  // change enrolls its device key. Relay-only authentication evicts only relay callers. With a
  // daemon password set, authentication is already on.
  private requireWayBackIn(
    caller: AccessCallerContext,
    input: { mode?: AccessMode; relayRequiresAuth?: boolean },
  ): void {
    if (this.getPolicy().mode === "protected" || caller.transport === "local_ipc") {
      return;
    }
    const turnsOnProtected = input.mode === "protected";
    const evictsCaller =
      turnsOnProtected || (this.turnsOnRelayAuthentication(input) && caller.transport === "relay");
    if (!evictsCaller || caller.provenDevice) {
      return;
    }
    throw new AccessError(
      "permission_denied",
      "Turning on authentication from a remote connection requires a proven device key",
      { kind: "proven_device" },
    );
  }

  private turnsOnRelayAuthentication(input: { relayRequiresAuth?: boolean }): boolean {
    return input.relayRequiresAuth === true && !this.policy.relayRequiresAuth;
  }

  // The caller's device is enrolled in the same write that makes the daemon ask for one.
  private enrollsCallerDevice(input: { mode?: AccessMode; relayRequiresAuth?: boolean }): boolean {
    return (
      (input.mode ?? this.policy.mode) === "protected" || this.turnsOnRelayAuthentication(input)
    );
  }

  private managesAccess(caller: AccessCallerContext): boolean {
    return caller.permissions.includes("access.manage");
  }

  private requireManagePermission(caller: AccessCallerContext): void {
    if (!this.managesAccess(caller)) {
      throw new AccessError("permission_denied", "Operation requires access.manage permission", {
        kind: "any_permission",
        permissions: ["access.manage"],
      });
    }
  }

  private enforcePermissionCeiling(
    ceiling: readonly DaemonPermission[],
    requested: readonly DaemonPermission[],
  ): void {
    try {
      assertPermissionsWithinCeiling(requested, ceiling);
    } catch (error) {
      if (error instanceof PermissionCeilingError) {
        throw new AccessError("permission_denied", error.message, {
          kind: "all_permissions",
          permissions: error.missingPermissions,
        });
      }
      throw error;
    }
  }
}

function callerIdentityOf(caller: AccessCallerContext): AccessCallerIdentity {
  return {
    accountId: caller.accountId,
    provenDevice: caller.provenDevice,
    transport: caller.transport,
    sessionId: caller.sessionId,
  };
}
