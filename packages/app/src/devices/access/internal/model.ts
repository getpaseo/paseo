import type {
  AccessAccountEntry,
  AccessCredentialSummary,
  AccessInvitationSummary,
  AccessPolicy,
} from "@getpaseo/protocol/access";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import { canManageAccess } from "@/devices/can-manage-access";
import { partitionSessions, type LiveClients } from "@/devices/live-clients";

/**
 * What the Devices screen shows for a host with accounts. Plain data in, plain data out: the host's
 * answers, the clock and this device's public key arrive as input, so the screen's rules are tested
 * without a daemon or a renderer.
 */

export type AccountRole = "owner" | "collaborator";

/** The built-in owner is the root of trust: only that account may change it. */
const BUILT_IN_OWNER_ID = "owner";

export interface AccessSnapshot {
  policy: Pick<AccessPolicy, "mode" | "relayRequiresAuth">;
  currentAccount: {
    id: string;
    service: boolean;
    label: string;
    avatarRevision: string | null;
    permissions: readonly DaemonPermission[];
  };
  accounts: readonly AccessAccountEntry[];
  /** Only an account manager receives invitations. */
  invitations: readonly AccessInvitationSummary[] | undefined;
}

/** This device's public key, or null when it has never paired. Unknown while it is being read. */
export type DeviceKeyState =
  | { status: "loading" }
  | { status: "ready"; publicKeyB64: string | null };

export interface DevicesScreenInput {
  /** `server_info.features.daemonAccounts`. */
  daemonAccounts: boolean;
  /** `server_info.permissions`. Omitted by hosts that predate session permissions. */
  serverPermissions: readonly DaemonPermission[] | undefined;
  /** Null until the host has answered. */
  access: AccessSnapshot | null;
  clients: LiveClients;
  deviceKey: DeviceKeyState;
  nowMs: number;
}

/** Unknown while the caller cannot see live sessions, which is not the same as offline. */
export type DevicePresence = "online" | "offline" | "unknown";

export interface DeviceView {
  credentialId: string;
  label: string;
  /** ISO timestamp the host last saw this device. */
  lastUsedAt: string;
  isThisDevice: boolean;
  presence: DevicePresence;
  canRevoke: boolean;
}

export interface AccountView {
  id: string;
  label: string;
  /** Names the account's image; null when it has none. */
  avatarRevision: string | null;
  role: AccountRole;
  devices: DeviceView[];
  onlineCount: number;
  canAddDevice: boolean;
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

export interface ProtectionImpact {
  /** Until `ready`, nobody is promised to stay connected. */
  clientsStatus: "loading" | "ready" | "error";
  staysConnected: DaemonSessionSummary[];
  disconnects: DaemonSessionSummary[];
}

export type DevicesScreenModel =
  | { mode: "legacy" }
  | { mode: "collaborator"; yourAccount: AccountView }
  | {
      mode: "owner_open";
      relayRequiresAuth: boolean;
      /** Set while relay needs authentication or this account has enrolled devices, so they stay revocable. */
      yourAccount: AccountView | null;
      /** The other people with access. Service accounts are software, not teammates. */
      sharedAccounts: AccountView[];
      pendingInvitations: InvitationView[];
      protectionImpact: ProtectionImpact;
    }
  | {
      mode: "owner_protected";
      relayRequiresAuth: boolean;
      yourAccount: AccountView;
      sharedAccounts: AccountView[];
      pendingInvitations: InvitationView[];
      /** Live sessions no enrolled device credential stands behind: local, hub, password, legacy. */
      otherConnections: DaemonSessionSummary[];
    };

/** Null while the host has not answered, which is neither a mode nor a failure. */
export function buildDevicesScreenModel(input: DevicesScreenInput): DevicesScreenModel | null {
  if (!input.daemonAccounts) {
    return { mode: "legacy" };
  }
  if (input.access === null) {
    return null;
  }
  const context = { ...input, access: input.access };
  const yourAccount = buildYourAccount(context);
  if (!canManageAccess(input.serverPermissions)) {
    return { mode: "collaborator", yourAccount };
  }
  const { policy, currentAccount, accounts } = context.access;
  const sharedAccounts = accounts
    .filter((entry) => entry.id !== currentAccount.id && !entry.service)
    .map((entry) => buildAccountView(entry, roleOfEntry(entry), context));
  const pendingInvitations = buildPendingInvitations(context, [yourAccount, ...sharedAccounts]);
  if (policy.mode === "open") {
    return {
      mode: "owner_open",
      relayRequiresAuth: policy.relayRequiresAuth,
      yourAccount: policy.relayRequiresAuth || yourAccount.devices.length > 0 ? yourAccount : null,
      sharedAccounts,
      pendingInvitations,
      protectionImpact: buildProtectionImpact(input.clients),
    };
  }
  return {
    mode: "owner_protected",
    relayRequiresAuth: policy.relayRequiresAuth,
    yourAccount,
    sharedAccounts,
    pendingInvitations,
    otherConnections: buildOtherConnections(context),
  };
}

type Context = DevicesScreenInput & { access: AccessSnapshot };

function mayChangeAccount(context: Context, accountId: string): boolean {
  return accountId !== BUILT_IN_OWNER_ID || context.access.currentAccount.id === BUILT_IN_OWNER_ID;
}

/** The host refuses an invitation that grants more than the inviting session holds. */
function holdsAllOf(entry: AccessAccountEntry, context: Context): boolean {
  const held = context.serverPermissions;
  if (held === undefined || entry.id === context.access.currentAccount.id) return true;
  return (entry.permissions ?? []).every((permission) => held.includes(permission));
}

function roleOfEntry(entry: Pick<AccessAccountEntry, "id" | "permissions">): AccountRole {
  return entry.id === BUILT_IN_OWNER_ID || entry.permissions?.includes("access.manage")
    ? "owner"
    : "collaborator";
}

function buildYourAccount(context: Context): AccountView {
  const { currentAccount, accounts } = context.access;
  const listed = accounts.find((entry) => entry.id === currentAccount.id);
  // The directory is pushed on every edit; the status is only read again later.
  const entry: AccessAccountEntry = {
    ...currentAccount,
    label: listed?.label ?? currentAccount.label,
    avatarRevision: listed ? listed.avatarRevision : currentAccount.avatarRevision,
    permissions: [...currentAccount.permissions],
    credentials: listed?.credentials,
  };
  return buildAccountView(entry, roleOfEntry(entry), context);
}

function buildAccountView(
  entry: AccessAccountEntry,
  role: AccountRole,
  context: Context,
): AccountView {
  const isCurrentAccount = entry.id === context.access.currentAccount.id;
  const devices = (entry.credentials ?? [])
    .filter((credential) => credential.revokedAt === null)
    .map((credential) => buildDeviceView(credential, entry.id, context))
    .sort(compareDevices);
  return {
    id: entry.id,
    label: entry.label,
    avatarRevision: entry.avatarRevision,
    role,
    devices,
    onlineCount: devices.filter((device) => device.presence === "online").length,
    // Your own account is neither extended nor revoked from here, and nobody revokes the built-in owner.
    canAddDevice:
      !isCurrentAccount && mayChangeAccount(context, entry.id) && holdsAllOf(entry, context),
    canRevokeAccount:
      !isCurrentAccount && entry.id !== BUILT_IN_OWNER_ID && mayChangeAccount(context, entry.id),
  };
}

function buildDeviceView(
  credential: AccessCredentialSummary,
  accountId: string,
  context: Context,
): DeviceView {
  const { clients, deviceKey } = context;
  const sessions = clients.status === "ready" ? clients.sessions : null;
  const liveSession = sessions?.find((session) => session.credentialId === credential.id);
  const keyMatches =
    deviceKey.status === "ready" &&
    deviceKey.publicKeyB64 !== null &&
    credential.publicKeyB64 === deviceKey.publicKeyB64;
  const isThisDevice = keyMatches || liveSession?.isCurrentSession === true;
  // A session kept with no sockets is a device that dropped and has not come back yet.
  const isConnected = (liveSession !== undefined && liveSession.socketCount > 0) || isThisDevice;
  let presence: DevicePresence = "unknown";
  if (isConnected) presence = "online";
  else if (sessions !== null) presence = "offline";
  return {
    credentialId: credential.id,
    label: credential.label,
    lastUsedAt: credential.lastUsedAt,
    isThisDevice,
    presence,
    // Revoking the device in use locks the user out, and so does revoking it before this device
    // knows which one it is.
    canRevoke:
      deviceKey.status === "ready" && !isThisDevice && mayChangeAccount(context, accountId),
  };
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
  context: Context,
  accounts: readonly AccountView[],
): InvitationView[] {
  return (context.access.invitations ?? [])
    .map((invitation) => ({
      invitation,
      expiresInMs: Date.parse(invitation.expiresAt) - context.nowMs,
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
          mayChangeAccount(context, invitation.targetAccountId),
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

function buildOtherConnections(context: Context): DaemonSessionSummary[] {
  if (context.clients.status !== "ready") return [];
  // A service account has no card here, so its live sessions belong in this list.
  const enrolled = new Set(
    context.access.accounts
      .filter((entry) => !entry.service)
      .flatMap((entry) => (entry.credentials ?? []).map((credential) => credential.id)),
  );
  return partitionSessions(context.clients.sessions).clients.filter(
    (session) => session.credentialId == null || !enrolled.has(session.credentialId),
  );
}

/**
 * Mirrors what the host does when protection turns on: it closes every session admitted without
 * credentials, except the one that asked. Sessions admitted by a password, a device key, a local
 * credential or the hub keep their connection. Every live session counts, host links included.
 */
export function buildProtectionImpact(clients: LiveClients): ProtectionImpact {
  const impact: ProtectionImpact = {
    clientsStatus:
      clients.status === "ready" || clients.status === "loading" ? clients.status : "error",
    staysConnected: [],
    disconnects: [],
  };
  if (clients.status !== "ready") return impact;
  for (const session of clients.sessions) {
    const disconnects = session.authMethod === "unprotected" && !session.isCurrentSession;
    (disconnects ? impact.disconnects : impact.staysConnected).push(session);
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
  // 59m30s rounds up to 60 minutes, which reads better as 1 hour.
  if (minutes < 60) {
    return { unit: "minutes", count: minutes };
  }
  if (remainingMs < day) {
    return { unit: "hours", count: Math.max(1, Math.floor(remainingMs / hour)) };
  }
  return { unit: "days", count: Math.floor(remainingMs / day) };
}
