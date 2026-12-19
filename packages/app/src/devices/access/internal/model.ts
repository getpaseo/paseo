import type {
  AccessAccountEntry,
  AccessCredentialSummary,
  AccessInvitationSummary,
  AccessPolicy,
} from "@getpaseo/protocol/access";
import type {
  DaemonSessionSummary,
  DaemonSessionTransport,
} from "@getpaseo/protocol/daemon-clients";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";

/**
 * What the Devices screen shows for a daemon that has accounts. Everything here is plain data in,
 * plain data out: the daemon's answers, the clock and this device's public key arrive as input, so
 * the whole screen can be tested without a daemon or a renderer.
 */

export type AccountRole = "owner" | "collaborator";

export interface CurrentAccountInput {
  id: string;
  kind: AccessAccountEntry["kind"];
  label: string;
  avatarRevision: string | null;
  permissions: readonly DaemonPermission[];
}

export interface DevicesScreenInput {
  /** `server_info.features.daemonAccounts`. */
  daemonAccounts: boolean;
  /** `server_info.permissions`. Omitted by daemons that predate session permissions. */
  serverPermissions: readonly DaemonPermission[] | undefined;
  policy: Pick<AccessPolicy, "mode" | "relayRequiresAuth">;
  currentAccount: CurrentAccountInput;
  accounts: readonly AccessAccountEntry[];
  /** Only an account manager receives invitations. */
  invitations: readonly AccessInvitationSummary[] | undefined;
  /**
   * `daemon.clients.list`, host links included. Null for a caller that may not list clients, whose
   * devices then have no known presence. `isCurrentSession` names the caller's own session.
   */
  liveSessions: readonly DaemonSessionSummary[] | null;
  currentDevicePublicKeyB64: string | null;
  nowMs: number;
}

/** Unknown when the caller cannot see live sessions, which is not the same as offline. */
export type DevicePresence = "online" | "offline" | "unknown";

export interface DeviceView {
  credentialId: string;
  label: string;
  /** ISO timestamp the daemon last saw this device. */
  lastUsedAt: string;
  isThisDevice: boolean;
  presence: DevicePresence;
  /**
   * Revoking the device in use would lock the user out, and only the built-in owner may revoke the
   * built-in owner's devices, so those have no one-click revoke.
   */
  canRevoke: boolean;
}

export interface AccountView {
  id: string;
  label: string;
  avatarRevision: string | null;
  role: AccountRole;
  devices: DeviceView[];
  onlineCount: number;
  /** Whether the caller may invite another device into this account. */
  canAddDevice: boolean;
  /** Whether the caller may revoke the account as a whole. */
  canRevokeAccount: boolean;
}

export interface InvitationView {
  id: string;
  /** Null for an invite to a new account that was created without a name. */
  label: string | null;
  role: AccountRole;
  expiresInMs: number;
  canRevoke: boolean;
}

export interface ProtectionSessionItem {
  sessionId: string;
  isThisDevice: boolean;
  transport: DaemonSessionTransport;
  session: DaemonSessionSummary;
}

export interface ProtectionImpact {
  staysConnected: ProtectionSessionItem[];
  disconnects: ProtectionSessionItem[];
}

export type DevicesScreenModel =
  | { mode: "legacy" }
  | { mode: "collaborator"; yourAccount: AccountView }
  | {
      mode: "owner_open";
      relayRequiresAuth: boolean;
      /** Set while this account has enrolled devices or relay needs authentication, so they stay revocable. */
      yourAccount: AccountView | null;
      protectionImpact: ProtectionImpact;
      /** Accounts and invites created while protection was on, or by invite over relay. */
      sharedAccounts: AccountView[];
      pendingInvitations: InvitationView[];
    }
  | {
      mode: "owner_protected";
      /** Stays set while protection is on, and applies again when protection turns off. */
      relayRequiresAuth: boolean;
      yourAccount: AccountView;
      sharedAccounts: AccountView[];
      pendingInvitations: InvitationView[];
      /** Live sessions no enrolled device credential stands behind: local, hub, password, legacy. */
      otherConnections: DaemonSessionSummary[];
    };

export function buildDevicesScreenModel(input: DevicesScreenInput): DevicesScreenModel {
  if (!input.daemonAccounts) {
    return { mode: "legacy" };
  }
  const yourAccount = buildYourAccount(input);
  if (!canManageAccess(input.serverPermissions)) {
    return { mode: "collaborator", yourAccount };
  }
  const sharedAccounts = input.accounts
    .filter((entry) => entry.id !== input.currentAccount.id)
    .map((entry) => buildAccountView(entry, roleOfEntry(entry), input));
  const pendingInvitations = buildPendingInvitations(input, [yourAccount, ...sharedAccounts]);
  if (input.policy.mode === "open") {
    return {
      mode: "owner_open",
      relayRequiresAuth: input.policy.relayRequiresAuth,
      yourAccount:
        input.policy.relayRequiresAuth || yourAccount.devices.length > 0 ? yourAccount : null,
      protectionImpact: buildProtectionImpact(input.liveSessions ?? []),
      sharedAccounts,
      pendingInvitations,
    };
  }
  return {
    mode: "owner_protected",
    relayRequiresAuth: input.policy.relayRequiresAuth,
    yourAccount,
    sharedAccounts,
    pendingInvitations,
    otherConnections: buildOtherConnections(input),
  };
}

/**
 * The built-in owner is the root of trust: the daemon refuses every change to its account, devices
 * and invitations from any other account, so the screen never offers them.
 */
const BUILT_IN_OWNER_ID = "owner";

function mayChangeAccount(input: DevicesScreenInput, accountId: string): boolean {
  return accountId !== BUILT_IN_OWNER_ID || input.currentAccount.id === BUILT_IN_OWNER_ID;
}

/** Daemons that omit permissions predate them and grant the connected owner everything. */
function canManageAccess(permissions: readonly DaemonPermission[] | undefined): boolean {
  return permissions === undefined || permissions.includes("access.manage");
}

/** The daemon refuses an invitation that grants more than the inviting session holds. */
function withinCallerCeiling(entry: AccessAccountEntry, input: DevicesScreenInput): boolean {
  const ceiling = input.serverPermissions;
  if (ceiling === undefined || entry.id === input.currentAccount.id) return true;
  return (entry.permissions ?? []).every((permission) => ceiling.includes(permission));
}

function roleOfEntry(entry: Pick<AccessAccountEntry, "kind" | "permissions">): AccountRole {
  return entry.kind === "owner" || entry.permissions?.includes("access.manage")
    ? "owner"
    : "collaborator";
}

function buildYourAccount(input: DevicesScreenInput): AccountView {
  const { currentAccount } = input;
  const entry = input.accounts.find((candidate) => candidate.id === currentAccount.id);
  return buildAccountView(
    {
      id: currentAccount.id,
      kind: currentAccount.kind,
      label: currentAccount.label,
      avatarRevision: currentAccount.avatarRevision,
      permissions: [...currentAccount.permissions],
      credentials: entry?.credentials,
    },
    roleOfEntry({ kind: currentAccount.kind, permissions: [...currentAccount.permissions] }),
    input,
  );
}

function buildAccountView(
  entry: AccessAccountEntry,
  role: AccountRole,
  input: DevicesScreenInput,
): AccountView {
  const devices = (entry.credentials ?? [])
    .filter((credential) => credential.revokedAt === null)
    .map((credential) => buildDeviceView(credential, entry.id, input))
    .sort(compareDevices);
  return {
    id: entry.id,
    label: entry.label,
    avatarRevision: entry.avatarRevision,
    role,
    devices,
    onlineCount: devices.filter((device) => device.presence === "online").length,
    canAddDevice: mayChangeAccount(input, entry.id) && withinCallerCeiling(entry, input),
    // The built-in owner cannot be revoked, and nobody revokes their own account from here.
    canRevokeAccount:
      entry.id !== BUILT_IN_OWNER_ID &&
      entry.id !== input.currentAccount.id &&
      mayChangeAccount(input, entry.id),
  };
}

function buildDeviceView(
  credential: AccessCredentialSummary,
  accountId: string,
  input: DevicesScreenInput,
): DeviceView {
  const liveSession = input.liveSessions?.find((session) => session.credentialId === credential.id);
  const isThisDevice =
    (input.currentDevicePublicKeyB64 !== null &&
      credential.publicKeyB64 === input.currentDevicePublicKeyB64) ||
    liveSession?.isCurrentSession === true;
  return {
    credentialId: credential.id,
    label: credential.label,
    lastUsedAt: credential.lastUsedAt,
    isThisDevice,
    // A session kept with no sockets is a device that dropped and has not come back yet.
    presence: presenceOf(
      (liveSession !== undefined && liveSession.socketCount > 0) || isThisDevice,
      input.liveSessions,
    ),
    canRevoke: !isThisDevice && mayChangeAccount(input, accountId),
  };
}

function presenceOf(
  connected: boolean,
  liveSessions: readonly DaemonSessionSummary[] | null,
): DevicePresence {
  if (connected) return "online";
  return liveSessions === null ? "unknown" : "offline";
}

function compareDevices(a: DeviceView, b: DeviceView): number {
  if (a.isThisDevice !== b.isThisDevice) {
    return a.isThisDevice ? -1 : 1;
  }
  const aOnline = a.presence === "online";
  if (aOnline !== (b.presence === "online")) {
    return aOnline ? -1 : 1;
  }
  return Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt);
}

function buildPendingInvitations(
  input: DevicesScreenInput,
  accounts: readonly AccountView[],
): InvitationView[] {
  return (input.invitations ?? [])
    .map((invitation) => ({
      invitation,
      expiresInMs: Date.parse(invitation.expiresAt) - input.nowMs,
    }))
    .filter(({ expiresInMs }) => expiresInMs > 0)
    .sort((a, b) => a.expiresInMs - b.expiresInMs)
    .map(({ invitation, expiresInMs }) => {
      const target = accounts.find((account) => account.id === invitation.targetAccountId);
      return {
        id: invitation.id,
        label: invitation.targetLabel ?? target?.label ?? null,
        role: roleOfInvitation(invitation, target),
        expiresInMs,
        canRevoke:
          invitation.targetAccountId === null ||
          mayChangeAccount(input, invitation.targetAccountId),
      };
    });
}

function roleOfInvitation(
  invitation: AccessInvitationSummary,
  target: AccountView | undefined,
): AccountRole {
  if (invitation.targetPermissions) {
    return invitation.targetPermissions.includes("access.manage") ? "owner" : "collaborator";
  }
  return target?.role ?? "collaborator";
}

function buildOtherConnections(input: DevicesScreenInput): DaemonSessionSummary[] {
  const enrolled = new Set(
    input.accounts.flatMap((entry) => (entry.credentials ?? []).map((credential) => credential.id)),
  );
  return (input.liveSessions ?? []).filter(
    (session) =>
      session.servesHostLink !== true &&
      (session.credentialId == null || !enrolled.has(session.credentialId)),
  );
}

/**
 * Mirrors what the daemon does when protection turns on: it closes every session admitted without
 * credentials, except the one that asked. Sessions admitted by a password, a device key, a local
 * credential or the hub keep their connection.
 */
export function buildProtectionImpact(sessions: readonly DaemonSessionSummary[]): ProtectionImpact {
  const impact: ProtectionImpact = { staysConnected: [], disconnects: [] };
  for (const session of sessions) {
    const item: ProtectionSessionItem = {
      sessionId: session.sessionId,
      isThisDevice: session.isCurrentSession,
      transport: session.transport,
      session,
    };
    const disconnects = session.authMethod === "unprotected" && !session.isCurrentSession;
    (disconnects ? impact.disconnects : impact.staysConnected).push(item);
  }
  return impact;
}

export interface InviteExpiry {
  unit: "minutes" | "hours" | "days";
  count: number;
}

export function describeInviteExpiry(remainingMs: number): InviteExpiry {
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const minutes = Math.max(1, Math.ceil(remainingMs / minute));
  // 59m30s rounds up to 60 minutes, which reads as 1 hour.
  if (minutes < 60) {
    return { unit: "minutes", count: minutes };
  }
  if (remainingMs < day) {
    return { unit: "hours", count: Math.max(1, Math.floor(remainingMs / hour)) };
  }
  return { unit: "days", count: Math.floor(remainingMs / day) };
}
