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
import type { DeviceKeypair } from "@getpaseo/client/node";
import type { HelloRejectedAction } from "@getpaseo/protocol/access";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { DaemonPasswordStore } from "../auth/daemon-password-store.js";
import { intersectPermissions, OWNER_PERMISSIONS } from "../authorization/index.js";
import { sanitizeClientDisplayText } from "../connected-clients.js";
import type { DaemonDatabase } from "../database/index.js";
import { HostPairings, type HostPairing } from "./host-pairings.js";
import {
  enforcePermissionCeiling,
  managesAccess,
  requireIssuingAccount,
  requireManagePermission,
} from "./internal/authorize.js";
import { AccountAvatarStore } from "./internal/avatars.js";
import {
  buildDeviceAuthTranscript,
  buildHostAuthTranscript,
  isValidEd25519PublicKeyB64,
  signEd25519,
  verifyEd25519DeviceSignature,
} from "./internal/crypto.js";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { AccessError, type AccessDenialRequirement } from "./internal/errors.js";
import { HostPairingStore } from "./internal/host-pairing-store.js";
import { accessSchema } from "./internal/schema.js";
import { loginStandingOf } from "./login-standing.js";
import {
  AccessStore,
  resolveNextAccessPolicy,
  type EnrollCallerDeviceInput,
  type ResolvedAccountRecord,
  type ReplacedCredential,
  type ResolvedDeviceCredential,
  toPublicAccountEntry,
} from "./internal/store.js";

// Only what code outside access/ needs. Everything else stays behind AccessService.
export { AccessError, accessSchema, buildDeviceAuthTranscript, isValidEd25519PublicKeyB64 };
export type { AccessDenialRequirement, ResolvedAccountRecord };
export type { HostPairing, HostPairings, HostPairingToken } from "./host-pairings.js";
export { loginStandingOf, loginSurvivesPasswordChange } from "./login-standing.js";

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
  /** Sanitized explicit `hello.device.label`, or `null` when omitted or blank. */
  label: string | null;
  clientType: string;
}

export interface AccessChallenge {
  nonce: string;
  daemonPublicKeyB64: string;
  /** Only for a hello that asked this host to prove itself. */
  hostAuth?: HostChallenge;
}

/** This host's own proof, and what the other host's has to answer. */
interface HostChallenge {
  listenerSigningKeyB64: string;
  listenerSignatureB64: string;
  dialerNonce: string;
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

/** An admission a saved sign-in gives: it always names the account and the sign-in. */
interface SignInAdmission extends AccessAdmission {
  accountId: string;
  credentialId: string;
}

export type AccessHttpAdmissionResult =
  | { ok: true; accountId: "owner"; authMethod: "unprotected" | "header_bearer" }
  | { ok: false; status: 401 | 429; throttled: boolean };

export type AccessHelloResolution =
  | { kind: "admitted"; admission: AccessAdmission }
  | {
      kind: "rejected";
      reason: KnownHelloRejectedReason | "throttled";
      message: string;
      authMethod: AccessAuthMethod | "invite";
    };

/** Who a sign-in plugin says is connecting. */
type PluginIdentity =
  | { type: "account"; accountId: string }
  | {
      type: "external";
      provider: string;
      subject: string;
      label?: string;
      permissions?: readonly DaemonPermission[];
      service?: boolean;
      metadata?: Readonly<Record<string, JsonValue>>;
    };

/** A sign-in plugin's refusal carries its own reason and action, so this is wider than ours. */
export interface AccessHelloRejection {
  kind: "rejected";
  reason: string;
  message?: string;
  authMethod?: AccessAuthMethod | "invite";
  action?: HelloRejectedAction;
}

/** Where the correct host password was sent, or why there is none. */
type HostPasswordVerdict =
  | { kind: "correct"; sentIn: "hello" | "upgrade" }
  | { kind: "wrong" }
  | { kind: "throttled" };

/** What a device proves by signing its challenge. */
export interface AccessDeviceProof {
  device: ProvenDeviceIdentity;
  /** What a host that is not paired yet asks to pair with. */
  hostPairing?: { token: string; serverId: string; label?: string };
}

export type AccessHelloAnswer<Admission = AccessAdmission> =
  | { kind: "admitted"; admission: Admission }
  | AccessHelloRejection
  /** Once the device has signed `challenge`, ask again with the same hello and this `proof`. */
  | { kind: "challenge"; challenge: AccessChallenge; proof: AccessDeviceProof };

/** What a device brought, for `AccessService.resolveHello` to judge. */
export interface AccessHelloEvidence<Admission = AccessAdmission> {
  /** Carries the host password sent in the hello, the device key and the invitation. */
  hello: WSHelloMessage;
  transport?: "direct" | "relay";
  /** Caller source key for password attempt backoff isolation. */
  sourceKey?: string;
  /** The host password sent as a direct connection opened. */
  passwordOnOpen?: string;
  /** How the socket was admitted when it opened: over local IPC, or by the host itself. */
  admittedOnOpen?: Admission | null;
  signInPlugins?: AccessSignInPlugins<Admission>;
  /** From the challenge, once the device has signed it. */
  proof?: AccessDeviceProof;
  beforeInvitationRedeem?: (invitation: {
    targetKind: AccessInvitationTargetKind;
    targetAccountId: string | null;
  }) => Promise<{ allowed: true } | { allowed: false; message: string }>;
}

export interface AccessSignInPlugins<Admission = AccessAdmission> {
  /** Whether any installed plugin judges connections. */
  areInstalled: () => Promise<boolean>;
  /** With `requireMatch`, none of them recognizing the connection is a refusal. */
  authenticate: (options: {
    requireMatch: boolean;
    /** The password sent on open is not theirs to see. */
    withholdPasswordOnOpen: boolean;
  }) => Promise<PluginAnswer<Admission>>;
}

type PluginAnswer<Admission> =
  | { kind: "abstain" }
  | { kind: "admitted"; admission: Admission }
  | AccessHelloRejection;

type MaybePromise<T> = T | Promise<T>;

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

/** The route a device uses to reach the host when deciding whether an invite is mandatory. */
export type AccessRoute = "local" | "direct" | "relay";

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
  /** The saved sign-in that session stands on, when it has one. */
  credentialId?: string | null;
}

/** Who is making a change, for code that records one rather than checking permission to. */
export type AccessCallerIdentity = Omit<AccessCallerContext, "permissions">;

export interface AccessPolicyChange {
  previousPolicy: AccessPolicy;
  policy: AccessPolicy;
  enrolledCredential: AccessCredentialSummary | null;
}

/** How a caller the host password alone let in gets in once that password is gone. */
export type AccessPasswordRemoval =
  | { kind: "no_sign_in_needed" }
  /** `stored` is true when this call made the saved sign-in. */
  | { kind: "signed_in"; credentialId: string; stored: boolean }
  | { kind: "locked_out" };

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
  /** What this host proves itself to other hosts with. */
  hostSigningKey: DeviceKeypair;
  passwordStore?: DaemonPasswordStore;
  logger?: Logger;
  now?: () => Date;
  randomBytes?: (size: number) => Buffer;
}

function refusePassword(verdict: {
  kind: "wrong" | "throttled";
}): Extract<AccessHelloResolution, { kind: "rejected" }> {
  return {
    kind: "rejected",
    ...(verdict.kind === "throttled"
      ? { reason: "throttled", message: "Too many password attempts" }
      : { reason: "incorrect_password", message: "Incorrect password" }),
    authMethod: "password",
  };
}

export class AccessService {
  private readonly store: AccessStore;
  private readonly avatars: AccountAvatarStore;
  private readonly serverId: string;
  private readonly daemonPublicKeyB64: string;
  /** The hosts paired with this one. */
  readonly hostPairings: HostPairings;
  /** The daemon's single password store, shared with WebSocket and HTTP callers. */
  readonly passwordStore: DaemonPasswordStore;
  private readonly randomBytes: (size: number) => Buffer;
  private readonly logger: Logger | undefined;
  private readonly listeners = new Set<(event: AccessChangeEvent) => void>();
  // What the database holds. Read on every HTTP request, so it lives in memory; `applyPolicy` is
  // the only writer.
  private policy: AccessPolicy;

  constructor(options: AccessServiceOptions) {
    const now = options.now ?? (() => new Date());
    this.randomBytes = options.randomBytes ?? ((size) => nodeCryptoRandomBytes(size));
    this.store = new AccessStore(options.database, now, this.randomBytes);
    this.avatars = new AccountAvatarStore(options.paseoHome);
    this.serverId = options.serverId;
    this.daemonPublicKeyB64 = options.daemonPublicKeyB64;
    this.passwordStore = options.passwordStore ?? new DaemonPasswordStore();
    this.logger = options.logger;
    this.hostPairings = new HostPairings({
      signingKey: options.hostSigningKey,
      serverId: options.serverId,
      store: new HostPairingStore({
        database: options.database,
        accounts: this.store,
        now,
        randomBytes: this.randomBytes,
      }),
      onPaired: (accountId) => {
        this.emit({ kind: "account_created", accountId });
        this.emit({ kind: "accounts_changed" });
      },
      onRemoved: (accountId) => this.finishAccountRevocation(accountId),
    });
    this.policy = this.store.getPolicy();
  }

  subscribe(listener: (event: AccessChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Ends the connections of a sign-in whose key an enrollment moved to another account. */
  private emitReplacedSignIn(replaced: ReplacedCredential | null): void {
    if (replaced) {
      this.emit({ kind: "credential_revoked", ...replaced });
    }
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

  /**
   * Access control as stored. A host password is a separate way in, as Owner: it never changes this.
   */
  getPolicy(): AccessPolicy {
    return this.policy;
  }

  /**
   * Single source of truth for whether a device that brings nothing must hold an invite on `route`.
   * The local route never requires an invite; access control mandates invites on every non-local
   * route; invite-only relay mandates invites on the relay route alone.
   */
  isInviteMandatoryOn(
    route: AccessRoute,
    policy: Pick<AccessPolicy, "mode" | "relayRequiresAuth"> = this.getPolicy(),
  ): boolean {
    if (route === "local") return false;
    if (policy.mode === "protected") return true;
    if (route === "relay") return policy.relayRequiresAuth;
    return false;
  }

  /** Whether any non-local route requires an invite when no host password is set. */
  isInviteMandatoryOnAnyRoute(
    policy: Pick<AccessPolicy, "mode" | "relayRequiresAuth"> = this.getPolicy(),
  ): boolean {
    return this.isInviteMandatoryOn("direct", policy) || this.isInviteMandatoryOn("relay", policy);
  }

  /**
   * Whether the host still lets in a login like this one, for code that acts for a login after its
   * connection is gone. A login with something of its own is `refreshAdmission`'s to judge.
   * `passwordEpoch` is the host password it signed in with.
   */
  stillAcceptsLogin(login: {
    authMethod: AccessAuthMethod;
    credentialId: string | null;
    route: AccessRoute;
    passwordEpoch: string | null;
  }): boolean {
    const standing = loginStandingOf(login);
    if (standing === "protected") return true;
    const currentEpoch = this.passwordStore.getEpoch();
    if (currentEpoch !== null) {
      return standing === "password" && login.passwordEpoch === currentEpoch;
    }
    return login.passwordEpoch === null && !this.isInviteMandatoryOn(login.route);
  }

  /** Whether everyone who can reach this host is the Owner, and always has been. */
  isOpenToOwnerAlone(): boolean {
    return (
      !this.hasHostPassword() &&
      !this.isInviteMandatoryOnAnyRoute() &&
      !this.store.hasEverHadCollaborator()
    );
  }

  /** The credential kinds a client may retry with after a hello rejection. */
  acceptedAuthMethods(rejectionReason: string): string[] {
    const passwordConfigured = this.hasHostPassword();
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
        message: "Device signed out",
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

  /** `host` is the host that asks this one to prove itself, with its nonce. */
  createChallenge(host?: { nonce: string; publicKeyB64: string }): AccessChallenge {
    const nonce = this.randomBytes(CHALLENGE_NONCE_BYTES).toString("base64");
    const challenge: AccessChallenge = { nonce, daemonPublicKeyB64: this.daemonPublicKeyB64 };
    if (!host) return challenge;

    const { publicKeyB64, privateKeyBytes } = this.hostPairings.signingKey;
    const transcript = buildHostAuthTranscript({
      role: "listener",
      serverId: this.serverId,
      listenerX25519KeyB64: this.daemonPublicKeyB64,
      listenerSigningKeyB64: publicKeyB64,
      dialerSigningKeyB64: host.publicKeyB64,
      dialerNonce: host.nonce,
      listenerNonce: nonce,
    });
    return {
      ...challenge,
      hostAuth: {
        listenerSigningKeyB64: publicKeyB64,
        listenerSignatureB64: signEd25519(transcript, privateKeyBytes),
        dialerNonce: host.nonce,
      },
    };
  }

  verifyChallengeProof(input: {
    challenge: AccessChallenge;
    publicKeyB64: string;
    signatureB64: string;
  }): boolean {
    const { nonce, daemonPublicKeyB64, hostAuth } = input.challenge;
    const transcript = hostAuth
      ? buildHostAuthTranscript({
          role: "dialer",
          serverId: this.serverId,
          listenerX25519KeyB64: daemonPublicKeyB64,
          listenerSigningKeyB64: hostAuth.listenerSigningKeyB64,
          dialerSigningKeyB64: input.publicKeyB64,
          dialerNonce: hostAuth.dialerNonce,
          listenerNonce: nonce,
        })
      : buildDeviceAuthTranscript({ serverId: this.serverId, daemonPublicKeyB64, nonce });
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

  private buildDeviceAdmission(
    signIn: Pick<ResolvedDeviceCredential, "account" | "credential">,
    provenDevice: ProvenDeviceIdentity,
  ): SignInAdmission {
    return {
      principalId: signIn.account.id,
      accountId: signIn.account.id,
      accountLabel: signIn.account.label,
      credentialId: signIn.credential.id,
      permissions: signIn.account.permissions,
      authMethod: "device_key",
      provenDevice,
    };
  }

  /**
   * Who is let in as a socket opens: only the host machine itself. Everyone else is judged in
   * `resolveHello`, once the host knows everything the device brings.
   */
  admitOnOpen({ localIpc }: { localIpc: boolean }): AccessAdmission | null {
    return localIpc ? this.buildOwnerAdmission({ authMethod: "local_credential" }) : null;
  }

  async admitHttpRequest(input: {
    localIpc: boolean;
    bearerToken: string | null;
    sourceKey?: string;
  }): Promise<AccessHttpAdmissionResult> {
    if (input.localIpc) {
      return { ok: true, accountId: "owner", authMethod: "unprotected" };
    }

    const passwordHash = this.passwordStore.getPasswordHash();
    if (!passwordHash) {
      if (this.isInviteMandatoryOn("direct")) {
        return { ok: false, status: 401, throttled: false };
      }
      return { ok: true, accountId: "owner", authMethod: "unprotected" };
    }

    if (input.bearerToken === null) {
      return { ok: false, status: 401, throttled: false };
    }
    const verification = await this.passwordStore.verify(input.bearerToken, {
      sourceKey: input.sourceKey,
    });
    if (!verification.ok) {
      return {
        ok: false,
        status: verification.throttled ? 429 : 401,
        throttled: verification.throttled,
      };
    }
    return { ok: true, accountId: "owner", authMethod: "header_bearer" };
  }

  async admitAgentMcpBearer(input: {
    localIpc: boolean;
    bearerToken: string | null;
    hasAuthorizationHeader: boolean;
    sourceKey?: string;
  }): Promise<AgentMcpBearerAdmission> {
    if (input.bearerToken === null) {
      return input.localIpc && !input.hasAuthorizationHeader
        ? { ok: true }
        : { ok: false, throttled: false };
    }
    if (!this.passwordStore.getPasswordHash()) {
      return { ok: false, throttled: false };
    }
    const verification = await this.passwordStore.verify(input.bearerToken, {
      sourceKey: input.sourceKey,
    });
    if (verification.ok) {
      return { ok: true };
    }
    return { ok: false, throttled: verification.throttled };
  }

  /**
   * Who gets in after a device's first message. The host decides once, when it has everything the
   * device brings, so a device that names a key signs a challenge first. The connection sends the
   * challenge, reaches the plugins and delivers the answer.
   */
  resolveHello<Admission = AccessAdmission>(
    evidence: AccessHelloEvidence<Admission>,
  ): MaybePromise<AccessHelloAnswer<Admission | AccessAdmission>> {
    const { hello, admittedOnOpen, signInPlugins, proof } = evidence;
    // A paired host gets in as itself or not at all, so no other way in is tried for it.
    if (hello.hostAuth) return this.resolveHostHello(hello, proof);
    if (admittedOnOpen) {
      // Answered without a promise: such a client may send requests right behind its hello.
      return { kind: "admitted", admission: admittedOnOpen };
    }
    // With the plugin's own credential its answer is final, and an invitation's key goes unused. A
    // client that signs a challenge and gets in saves that key over the one the host has stored.
    const keyGoesUnused =
      signInPlugins && hello.auth?.kind === "plugin" && hello.invite !== undefined;
    if (hello.device && !proof && !keyGoesUnused) return this.challengeDevice(hello, hello.device);
    return this.decideHello(evidence);
  }

  private resolveHostHello(hello: WSHelloMessage, proof?: AccessDeviceProof): AccessHelloAnswer {
    if (!hello.device) {
      return {
        kind: "rejected",
        reason: "invalid_credential",
        message: "A host must send its signing key",
        authMethod: "device_key",
      };
    }
    if (!proof) return this.challengeDevice(hello, hello.device);

    const { device, hostPairing } = proof;
    const signIn = this.findHostSignIn(device);
    if (signIn) return { kind: "admitted", admission: signIn };
    if (hostPairing) {
      const redemption = this.hostPairings.redeemToken({
        ...hostPairing,
        signingKeyB64: device.publicKeyB64,
      });
      if (redemption.kind === "rejected") return { ...redemption, authMethod: "device_key" };
      const paired = this.findHostSignIn(device);
      if (paired) return { kind: "admitted", admission: paired };
    }
    return {
      kind: "rejected",
      reason: "credential_revoked",
      message: "This host is not paired",
      authMethod: "device_key",
    };
  }

  private findHostSignIn(device: ProvenDeviceIdentity): SignInAdmission | null {
    const signIn = this.store.resolveCredentialByPublicKey(device.publicKeyB64);
    if (!signIn) return null;
    const { publicKeyB64 } = device;
    if (!this.findHostSignedInBy({ accountId: signIn.account.id, publicKeyB64 })) return null;
    return this.buildDeviceAdmission(signIn, device);
  }

  /** The paired host this key signs in. Another key on the host's account is not the host. */
  private findHostSignedInBy(credential: {
    accountId: string;
    publicKeyB64: string;
  }): HostPairing | null {
    const pairing = this.hostPairings.byAccount(credential.accountId);
    return pairing?.signingKeyB64 === credential.publicKeyB64 ? pairing : null;
  }

  /**
   * A paired host's account is entered only with `hostAuth`. Any other way in would skip the proof
   * that both sides sign, or move the host's key to another account.
   */
  private signsInPairedHost(device: ProvenDeviceIdentity): boolean {
    const accountId = this.store.getAccountIdByPublicKey(device.publicKeyB64);
    return accountId !== null && this.hostPairings.byAccount(accountId) !== null;
  }

  /** This is the whole order: whatever comes first decides. */
  private async decideHello<Admission>(
    evidence: AccessHelloEvidence<Admission>,
  ): Promise<AccessHelloAnswer<Admission | AccessAdmission>> {
    const { hello, passwordOnOpen, proof } = evidence;
    const provenDevice = proof?.device;
    if (provenDevice && this.signsInPairedHost(provenDevice)) {
      return {
        kind: "rejected",
        reason: "invalid_credential",
        message: "A paired host must sign in as a host",
        authMethod: "device_key",
      };
    }
    // A password sent along with an invitation is not looked at.
    const sentPassword =
      hello.invite === undefined && (hello.auth !== undefined || passwordOnOpen !== undefined);

    const asked = await this.askSignInPlugins(evidence, sentPassword);
    if (asked.answer) return asked.answer;

    if (hello.invite !== undefined) return this.redeemInvite(evidence, hello.invite);

    const signIn = provenDevice ? this.findSignIn(provenDevice) : null;
    if (signIn) return { kind: "admitted", admission: signIn };

    if (this.hasHostPassword() && sentPassword) {
      const password = asked.password ?? (await this.judgeHostPassword(evidence));
      if (password.kind !== "correct") return refusePassword(password);
      return this.admitWithPassword(password.sentIn, {
        keepsPassword: hello.capabilities?.[CLIENT_CAPS.keepsHostPassword] === true,
        provenDevice,
      });
    }
    if (this.hasHostPassword()) {
      return {
        kind: "rejected",
        reason: "password_required",
        message: "Host password required",
        authMethod: "password",
      };
    }
    if (this.isInviteMandatoryOn(evidence.transport ?? "direct")) {
      return {
        kind: "rejected",
        reason: "auth_required",
        message: "Invite required",
        authMethod: provenDevice ? "device_key" : "unprotected",
      };
    }
    return {
      kind: "admitted",
      admission: this.buildOwnerAdmission({ authMethod: "unprotected", provenDevice }),
    };
  }

  /**
   * What the sign-in plugins decide about a device that the host password does not let in. Without
   * an answer from them, `password` is the host password's verdict if it had to be checked.
   */
  private async askSignInPlugins<Admission>(
    evidence: AccessHelloEvidence<Admission>,
    sentPassword: boolean,
  ): Promise<{
    answer?: AccessHelloAnswer<Admission | AccessAdmission>;
    password?: HostPasswordVerdict;
  }> {
    const { hello, signInPlugins } = evidence;
    const ownCredential = hello.auth?.kind === "plugin";
    if (!signInPlugins || (hello.invite !== undefined && !ownCredential)) return {};

    // Checking a password can cost the device an attempt, so without a plugin that waits.
    if (!ownCredential && !(await signInPlugins.areInstalled())) return {};

    let password: HostPasswordVerdict | undefined;
    if (sentPassword && this.hasHostPassword()) {
      password = await this.judgeHostPassword(evidence);
      if (password.kind === "correct") return { password };
      // It might have been right, and then the plugins have no say.
      if (password.kind === "throttled") return { answer: refusePassword(password) };
    }
    const answer = await signInPlugins.authenticate({
      requireMatch: ownCredential,
      withholdPasswordOnOpen: this.hasHostPassword() || this.isInviteMandatoryOn("direct"),
    });
    return answer.kind === "abstain" ? { password } : { answer };
  }

  /**
   * A correct password counts wherever it was sent, and plugin hooks are told where. The one sent
   * on open is tried first, except for a device that proved a key: only the hello's enrolls it.
   */
  private async judgeHostPassword({
    hello,
    passwordOnOpen,
    proof,
    sourceKey,
  }: AccessHelloEvidence<unknown>): Promise<HostPasswordVerdict> {
    const onOpen = { sentIn: "upgrade" as const, password: passwordOnOpen };
    const inHello = {
      sentIn: "hello" as const,
      password: hello.auth?.kind === "password" ? hello.auth.password : undefined,
    };
    const [first, second] = proof ? [inHello, onOpen] : [onOpen, inHello];
    // Clients send the same one in both places, which is one attempt.
    const sent = first.password === second.password ? [first] : [first, second];
    for (const { sentIn, password } of sent) {
      if (password === undefined) continue;
      // The store accepts anything once it holds no password, which can happen between two checks.
      if (!this.hasHostPassword()) return { kind: "wrong" };
      const verification = await this.passwordStore.verify(password, { sourceKey });
      if (verification.ok) return { kind: "correct", sentIn };
      if (verification.throttled) return { kind: "throttled" };
    }
    return { kind: "wrong" };
  }

  private hasHostPassword(): boolean {
    return Boolean(this.passwordStore.getPasswordHash());
  }

  private findSignIn(provenDevice: ProvenDeviceIdentity): SignInAdmission | null {
    const signIn = this.store.resolveCredentialByPublicKey(provenDevice.publicKeyB64, {
      label: provenDevice.label,
      clientType: provenDevice.clientType,
    });
    if (!signIn) return null;
    if (signIn.metadataChanged) {
      this.emit({ kind: "accounts_changed" });
    }
    return this.buildDeviceAdmission(signIn, provenDevice);
  }

  private challengeDevice(
    hello: WSHelloMessage,
    device: NonNullable<WSHelloMessage["device"]>,
  ): AccessHelloAnswer {
    if (hello.capabilities?.[CLIENT_CAPS.deviceAuth] !== true) {
      return {
        kind: "rejected",
        reason: "invalid_credential",
        message: "device_auth capability is required to sign in this device",
      };
    }
    if (!isValidEd25519PublicKeyB64(device.publicKeyB64)) {
      return {
        kind: "rejected",
        reason: "invalid_credential",
        message: "Invalid device public key",
      };
    }
    return {
      kind: "challenge",
      challenge: this.createChallenge(
        hello.hostAuth && {
          nonce: hello.hostAuth.nonce,
          publicKeyB64: device.publicKeyB64,
        },
      ),
      proof: {
        device: {
          alg: "ed25519",
          publicKeyB64: device.publicKeyB64,
          label: sanitizeClientDisplayText(device.label, 128),
          clientType: hello.clientType,
        },
      },
    };
  }

  private async redeemInvite(
    { hello, proof, beforeInvitationRedeem }: AccessHelloEvidence<unknown>,
    token: string,
  ): Promise<AccessHelloResolution> {
    const provenDevice = proof?.device;
    if (!provenDevice) {
      return {
        kind: "rejected",
        reason: "invalid_invite",
        message: "Device verification is required to redeem an invite",
        authMethod: "invite",
      };
    }
    if (beforeInvitationRedeem) {
      const pendingInvite = this.store.peekInvitationByToken(token);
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
      token,
      alg: provenDevice.alg,
      publicKeyB64: provenDevice.publicKeyB64,
      label: provenDevice.label ?? hello.clientType,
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
    this.emitReplacedSignIn(redemption.replaced);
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
    return { kind: "admitted", admission: this.buildDeviceAdmission(redemption, provenDevice) };
  }

  /**
   * Signs in as the Owner. An app that keeps the password sends it again, so nothing is stored for
   * it, and neither for a password sent only on open. Both keep the proven key: the host can still
   * sign that device in when a change asks for it.
   */
  private admitWithPassword(
    sentIn: "hello" | "upgrade",
    device: { keepsPassword: boolean; provenDevice?: ProvenDeviceIdentity },
  ): AccessHelloResolution {
    const { keepsPassword, provenDevice } = device;
    if (sentIn === "upgrade") {
      return {
        kind: "admitted",
        admission: this.buildOwnerAdmission({ authMethod: "header_bearer", provenDevice }),
      };
    }
    // COMPAT(keepsHostPassword): added in v0.22.5, remove after 2027-06-25 once no supported app
    // lacks the capability. Such an app has dropped the password, so a saved sign-in is its way back.
    const savedSignIn =
      provenDevice && !keepsPassword ? this.saveOwnerSignIn(provenDevice) : undefined;
    return {
      kind: "admitted",
      admission: this.buildOwnerAdmission({
        authMethod: "password",
        credentialId: savedSignIn?.id,
        provenDevice,
      }),
    };
  }

  private saveOwnerSignIn(device: ProvenDeviceIdentity): AccessCredentialSummary {
    const enrolled = this.store.enrollPasswordDevice({
      alg: device.alg,
      publicKeyB64: device.publicKeyB64,
      label: device.label ?? device.clientType,
      clientType: device.clientType,
    });
    this.emitReplacedSignIn(enrolled.replaced);
    this.emit({ kind: "accounts_changed" });
    return enrolled.credential;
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
    requireManagePermission(caller);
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
   * Call before a daemon password is removed, for a caller the password alone let in. Where an
   * invitation is mandatory on any route, that caller needs a saved sign-in from then on: this
   * stores one for the device key it proved through the same non-reassigning enrollment rule as
   * policy changes. Without a proven key, or if the key is already registered to another account,
   * it returns `locked_out`.
   */
  prepareForPasswordRemoval(caller: AccessCallerIdentity): AccessPasswordRemoval {
    if (!this.isInviteMandatoryOnAnyRoute() || caller.transport === "local_ipc") {
      return { kind: "no_sign_in_needed" };
    }
    const enrollment = this.callerDeviceEnrollment(caller);
    if (!enrollment) {
      return { kind: "locked_out" };
    }
    try {
      const { credential, created, replaced } = this.store.enrollCallerDevice(enrollment);
      this.emitReplacedSignIn(replaced);
      if (created) {
        this.emit({ kind: "accounts_changed" });
      }
      return { kind: "signed_in", credentialId: credential.id, stored: created };
    } catch (error) {
      if (error instanceof AccessError && error.code === "device_key_conflict") {
        return { kind: "locked_out" };
      }
      throw error;
    }
  }

  private callerDeviceEnrollment(
    caller: AccessCallerIdentity | undefined,
  ): EnrollCallerDeviceInput | null {
    if (!caller || caller.transport === "local_ipc" || !caller.provenDevice || !caller.accountId) {
      return null;
    }
    return {
      accountId: caller.accountId,
      alg: caller.provenDevice.alg,
      publicKeyB64: caller.provenDevice.publicKeyB64,
      label: caller.provenDevice.label,
      clientType: caller.provenDevice.clientType,
      onSavedSignIn: Boolean(caller.credentialId),
    };
  }

  private applyPolicy(
    caller: AccessCallerIdentity | undefined,
    input: { mode?: AccessMode; relayRequiresAuth?: boolean },
  ): AccessPolicyChange {
    const previousPolicy = this.getPolicy();
    const enrollCallerDevice = this.enrollsCallerDevice(input)
      ? (this.callerDeviceEnrollment(caller) ?? undefined)
      : undefined;
    const result = this.store.setPolicy({
      mode: input.mode,
      relayRequiresAuth: input.relayRequiresAuth,
      enrollCallerDevice,
    });
    this.policy = result.policy;
    this.emitReplacedSignIn(result.replaced);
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
    const includeSensitive = managesAccess(caller);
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
      requireManagePermission(caller);
    }
    if (patch.permissions !== undefined) {
      enforcePermissionCeiling(caller.permissions, patch.permissions);
    }

    const result = this.store.updateAccount(targetAccountId, patch);
    const account = managesAccess(caller)
      ? result.account
      : toPublicAccountEntry(result.account, caller.accountId);
    this.emitAccountUpdated(targetAccountId, result, callerIdentityOf(caller));
    return { account, permissionsChanged: result.permissionsChanged };
  }

  /**
   * Resolves an identity asserted by a pluggable access authenticator against live account state.
   * External identities reuse the unique `(external_provider, external_subject)` upsert path.
   */
  resolvePluginAuthenticatedAccount(identity: PluginIdentity): AccessHelloResolution {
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
    requireManagePermission(caller);
    enforcePermissionCeiling(caller.permissions, input.permissions);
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
    requireManagePermission(caller);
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
    requireManagePermission(caller);
    const revoked = this.store.revokeAccount(accountId);
    if (!revoked) {
      return { accountId, revoked };
    }
    await this.finishAccountRevocation(accountId, callerIdentityOf(caller));
    return { accountId, revoked };
  }

  private async finishAccountRevocation(
    accountId: string,
    actor?: AccessCallerIdentity,
  ): Promise<void> {
    // Live sockets are evicted from these events, so they go out before any file cleanup.
    this.emit({ kind: "account_revoked", accountId, ...(actor ? { actor } : {}) });
    this.emit({ kind: "accounts_changed" });
    await this.avatars
      .serialize(accountId, () => this.avatars.remove(accountId))
      .catch((error: unknown) => {
        this.logger?.warn({ err: error, accountId }, "Failed to remove revoked account avatar");
      });
  }

  revokeCredential(
    caller: AccessCallerContext,
    credentialId: string,
  ): { credentialId: string; revoked: boolean } {
    const credential = this.store.getCredential(credentialId);
    const credentialAccountId = credential?.accountId ?? null;
    if (managesAccess(caller)) {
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
    // A host has no other way in, so without its key its account and pairing go too.
    const host = credential && this.findHostSignedInBy(credential);
    const revoked = host
      ? this.store.revokeAccount(host.accountId)
      : this.store.revokeCredential(credentialId);
    if (revoked) {
      this.emit({
        kind: "credential_revoked",
        credentialId,
        accountId: credentialAccountId,
        actor: callerIdentityOf(caller),
      });
      this.emit({ kind: "accounts_changed" });
    }
    if (host && revoked) {
      void this.finishAccountRevocation(host.accountId, callerIdentityOf(caller));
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
    const createdByAccountId = requireIssuingAccount(caller);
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
          "targetAccountId is required for existing_account invites",
        );
      }
      const targetAccount = this.store.getAccount(input.targetAccountId);
      if (!targetAccount) {
        throw new AccessError("account_not_found", "Target account not found");
      }
      if (targetAccount.revokedAt !== null) {
        throw new AccessError("account_revoked", "Target account is revoked");
      }
      if (this.hostPairings.byAccount(targetAccount.id)) {
        throw new AccessError("invalid_input", "A paired host's account cannot add another device");
      }
      this.requireOwnerToTouchOwner(caller, targetAccount.id);
      enforcePermissionCeiling(caller.permissions, targetAccount.permissions);
    } else {
      if (!input.targetPermissions || input.targetPermissions.length === 0) {
        throw new AccessError(
          "invalid_input",
          "targetPermissions is required for new_account invites",
        );
      }
      enforcePermissionCeiling(caller.permissions, input.targetPermissions);
    }

    const created = this.store.createInvitation({
      createdByAccountId,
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
    requireManagePermission(caller);
    return this.store.listInvitations();
  }

  revokeInvitation(
    caller: AccessCallerContext,
    invitationId: string,
  ): { invitationId: string; revoked: boolean } {
    requireManagePermission(caller);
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
      requireManagePermission(caller);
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

  // The relay latch is one-way.
  private requireAllowedChange(input: { relayRequiresAuth?: boolean }): void {
    if (input.relayRequiresAuth === false && this.getPolicy().relayRequiresAuth) {
      throw new AccessError("invalid_input", "Invite-only relay cannot be turned off");
    }
  }

  // Open mode admits unauthenticated clients as owner.
  private relaxesPolicy(input: { mode?: AccessMode }): boolean {
    return input.mode === "open" && this.getPolicy().mode === "protected";
  }

  // A manager can only hand out what they hold, so they cannot hand out the owner's authority
  // by relaxing the policy either.
  private requireOwnerGradeAuthority(caller: AccessCallerContext): void {
    if (OWNER_PERMISSIONS.every((permission) => caller.permissions.includes(permission))) {
      return;
    }
    throw new AccessError(
      "permission_denied",
      "Turning off access control requires every owner permission",
      { kind: "all_permissions", permissions: OWNER_PERMISSIONS },
    );
  }

  // A remote caller that makes invites mandatory on its own route is evicted on its next reconnect
  // unless the change enrolls its device key. A host password is a way back in for any caller.
  private requireWayBackIn(
    caller: AccessCallerContext,
    input: { mode?: AccessMode; relayRequiresAuth?: boolean },
  ): void {
    const current = this.getPolicy();
    const route = accessRouteOf(caller.transport);
    if (
      this.hasHostPassword() ||
      this.isInviteMandatoryOn("direct", current) ||
      route === "local"
    ) {
      return;
    }
    const next = resolveNextAccessPolicy(current, input);
    const evictsCaller =
      this.isInviteMandatoryOn("direct", next) ||
      (!this.isInviteMandatoryOn(route, current) && this.isInviteMandatoryOn(route, next));
    if (!evictsCaller || caller.provenDevice) {
      return;
    }
    throw new AccessError(
      "permission_denied",
      "Turning on access control from a remote connection requires a verified device",
      { kind: "proven_device" },
    );
  }

  private turnsOnRelayAuthentication(input: { relayRequiresAuth?: boolean }): boolean {
    const current = this.getPolicy();
    return input.relayRequiresAuth === true && !this.isInviteMandatoryOn("relay", current);
  }

  // The caller's device is enrolled in the same write that makes the daemon ask for one.
  private enrollsCallerDevice(input: { mode?: AccessMode; relayRequiresAuth?: boolean }): boolean {
    const next = resolveNextAccessPolicy(this.getPolicy(), input);
    return this.isInviteMandatoryOn("direct", next) || this.turnsOnRelayAuthentication(input);
  }
}

function accessRouteOf(transport: AccessTransport | undefined): AccessRoute {
  if (transport === "local_ipc") return "local";
  if (transport === "relay") return "relay";
  return "direct";
}

function callerIdentityOf(caller: AccessCallerContext): AccessCallerIdentity {
  return {
    accountId: caller.accountId,
    provenDevice: caller.provenDevice,
    transport: caller.transport,
    sessionId: caller.sessionId,
  };
}
