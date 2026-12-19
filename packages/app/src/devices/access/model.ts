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
  /** `daemon.clients.list`. Empty for a caller that may not list clients. */
  liveSessions: readonly DaemonSessionSummary[];
  currentDevicePublicKeyB64: string | null;
  nowMs: number;
}

export interface DeviceView {
  credentialId: string;
  label: string;
  /** ISO timestamp the daemon last saw this device. */
  lastUsedAt: string;
  isThisDevice: boolean;
  isOnline: boolean;
  /** Revoking the device in use would lock the user out, so it has no one-click revoke. */
  canRevoke: boolean;
}

export interface AccountView {
  id: string;
  label: string;
  avatarRevision: string | null;
  role: AccountRole;
  devices: DeviceView[];
  onlineCount: number;
}

export interface InvitationView {
  id: string;
  /** Null for an invite to a new account that was created without a name. */
  label: string | null;
  role: AccountRole;
  expiresInMs: number;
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
      protectionImpact: ProtectionImpact;
    }
  | {
      mode: "owner_protected";
      yourAccount: AccountView;
      sharedAccounts: AccountView[];
      pendingInvitations: InvitationView[];
    };

export function buildDevicesScreenModel(input: DevicesScreenInput): DevicesScreenModel {
  if (!input.daemonAccounts) {
    return { mode: "legacy" };
  }
  const yourAccount = buildYourAccount(input);
  if (!canManageAccess(input.serverPermissions)) {
    return { mode: "collaborator", yourAccount };
  }
  if (input.policy.mode === "open") {
    return {
      mode: "owner_open",
      relayRequiresAuth: input.policy.relayRequiresAuth,
      protectionImpact: buildProtectionImpact(input.liveSessions),
    };
  }
  const sharedAccounts = input.accounts
    .filter((entry) => entry.id !== input.currentAccount.id)
    .map((entry) => buildAccountView(entry, roleOfEntry(entry), input));
  return {
    mode: "owner_protected",
    yourAccount,
    sharedAccounts,
    pendingInvitations: buildPendingInvitations(input, sharedAccounts),
  };
}

/** Daemons that omit permissions predate them and grant the connected owner everything. */
function canManageAccess(permissions: readonly DaemonPermission[] | undefined): boolean {
  return permissions === undefined || permissions.includes("access.manage");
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
    .map((credential) => buildDeviceView(credential, input))
    .sort(compareDevices);
  return {
    id: entry.id,
    label: entry.label,
    avatarRevision: entry.avatarRevision,
    role,
    devices,
    onlineCount: devices.filter((device) => device.isOnline).length,
  };
}

function buildDeviceView(
  credential: AccessCredentialSummary,
  input: DevicesScreenInput,
): DeviceView {
  const liveSession = input.liveSessions.find((session) => session.credentialId === credential.id);
  const isThisDevice =
    (input.currentDevicePublicKeyB64 !== null &&
      credential.publicKeyB64 === input.currentDevicePublicKeyB64) ||
    liveSession?.isCurrentSession === true;
  return {
    credentialId: credential.id,
    label: credential.label,
    lastUsedAt: credential.lastUsedAt,
    isThisDevice,
    isOnline: liveSession !== undefined || isThisDevice,
    canRevoke: !isThisDevice,
  };
}

function compareDevices(a: DeviceView, b: DeviceView): number {
  if (a.isThisDevice !== b.isThisDevice) {
    return a.isThisDevice ? -1 : 1;
  }
  if (a.isOnline !== b.isOnline) {
    return a.isOnline ? -1 : 1;
  }
  return Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt);
}

function buildPendingInvitations(
  input: DevicesScreenInput,
  sharedAccounts: readonly AccountView[],
): InvitationView[] {
  return (input.invitations ?? [])
    .map((invitation) => ({
      invitation,
      expiresInMs: Date.parse(invitation.expiresAt) - input.nowMs,
    }))
    .filter(({ expiresInMs }) => expiresInMs > 0)
    .sort((a, b) => a.expiresInMs - b.expiresInMs)
    .map(({ invitation, expiresInMs }) => {
      const target = sharedAccounts.find((account) => account.id === invitation.targetAccountId);
      return {
        id: invitation.id,
        label: invitation.targetLabel ?? target?.label ?? null,
        role: roleOfInvitation(invitation, target),
        expiresInMs,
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
  if (remainingMs < hour) {
    return { unit: "minutes", count: Math.max(1, Math.ceil(remainingMs / minute)) };
  }
  if (remainingMs < day) {
    return { unit: "hours", count: Math.floor(remainingMs / hour) };
  }
  return { unit: "days", count: Math.floor(remainingMs / day) };
}
