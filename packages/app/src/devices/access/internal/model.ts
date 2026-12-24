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
  /** `server_info.passwordConfigured`. */
  passwordConfigured: boolean;
  /** `server_info.permissions`. Omitted by hosts that predate session permissions. */
  serverPermissions: readonly DaemonPermission[] | undefined;
  /** Null until the host has answered. */
  access: AccessSnapshot | null;
  clients: LiveClients;
  deviceKey: DeviceKeyState;
  /** The credential this connection was admitted with: null for none, undefined when the host does not say. */
  currentCredentialId: string | null | undefined;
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

/** What names an account on screen. */
export interface AccountIdentity {
  id: string;
  label: string;
  /** Names the account's image; null when it has none. */
  avatarRevision: string | null;
  role: AccountRole;
}

export interface AccountView extends AccountIdentity {
  devices: DeviceView[];
  onlineCount: number;
  canAddDevice: boolean;
  canRevokeAccount: boolean;
}

/** Your own account, with the invites still waiting to add a device to it. */
export interface YourAccountView extends AccountView {
  pendingInvitations: InvitationView[];
}

export interface InvitationView {
  id: string;
  /** Null for an invite to a new account that was created without a name. */
  label: string | null;
  role: AccountRole;
  expiresInMs: number;
  canRevoke: boolean;
}

/** Who keeps their connection and who is cut off when the host starts asking for an invite. */
export interface AccessImpact {
  /** Until `ready`, nobody is promised to stay connected. */
  clientsStatus: "loading" | "ready" | "error";
  staysConnected: DaemonSessionSummary[];
  disconnects: DaemonSessionSummary[];
}

export type DevicesScreenModel =
  | { mode: "legacy" }
  | { mode: "collaborator"; yourAccount: YourAccountView }
  | {
      mode: "owner_open";
      /**
       * Set while relay needs authentication, or this account has enrolled devices or pending
       * invites, so they stay revocable.
       */
      yourAccount: YourAccountView | null;
      /** The other people with access. Service accounts are software, not teammates. */
      sharedAccounts: AccountView[];
      /** Pending invites to anyone but you. */
      sharedInvitations: InvitationView[];
      enableImpact: AccessImpact;
      /** Set while old relay links still connect without an invite. */
      relayUpgradeImpact: AccessImpact | null;
      /** Set once a card lists a device. Null while none does, and every client is listed. */
      otherConnections: DaemonSessionSummary[] | null;
    }
  | {
      mode: "owner_protected";
      relayRequiresAuth: boolean;
      yourAccount: YourAccountView;
      sharedAccounts: AccountView[];
      sharedInvitations: InvitationView[];
      /** Live sessions no account card stands for: local, hub, password, legacy and service. */
      otherConnections: DaemonSessionSummary[];
    };

/**
 * Who this connection is signed in as, from `server_info` alone. Null while disconnected, where the
 * last answer may no longer hold, and on a host that names no account.
 */
export function describeSignedInAccount(input: {
  isConnected: boolean;
  /** `server_info.currentAccount`. */
  currentAccount: Omit<AccountIdentity, "role"> | undefined;
  /** `server_info.permissions`. */
  serverPermissions: readonly DaemonPermission[] | undefined;
}): AccountIdentity | null {
  const { isConnected, currentAccount, serverPermissions } = input;
  if (!isConnected || !currentAccount) return null;
  const role = roleOfEntry({ id: currentAccount.id, permissions: serverPermissions });
  return { ...currentAccount, role };
}

/** Null while the host has not answered, which is neither a mode nor a failure. */
export function buildDevicesScreenModel(input: DevicesScreenInput): DevicesScreenModel | null {
  if (!input.daemonAccounts) {
    return { mode: "legacy" };
  }
  if (input.access === null) {
    return null;
  }
  const context = { ...input, access: input.access };
  const { policy, currentAccount, accounts } = context.access;
  const account = buildYourAccount(context);
  const sharedAccounts = accounts
    .filter((entry) => entry.id !== currentAccount.id && !entry.service)
    .map((entry) => buildAccountView(entry, roleOfEntry(entry), context));
  const invitations = buildPendingInvitations(context, [account, ...sharedAccounts]);
  const yourAccount: YourAccountView = { ...account, pendingInvitations: invitations.yours };
  if (!canManageAccess(input.serverPermissions)) {
    return { mode: "collaborator", yourAccount };
  }
  if (policy.mode === "open") {
    const impact = buildAccessImpact(input.clients);
    const cards = [yourAccount, ...sharedAccounts];
    return {
      mode: "owner_open",
      otherConnections: cards.some((card) => card.devices.length > 0)
        ? buildOtherConnections(context, cards)
        : null,
      yourAccount:
        policy.relayRequiresAuth ||
        yourAccount.devices.length > 0 ||
        yourAccount.pendingInvitations.length > 0
          ? yourAccount
          : null,
      sharedAccounts,
      sharedInvitations: invitations.shared,
      enableImpact: impact,
      relayUpgradeImpact: admitsUncredentialedRelay({
        policy,
        passwordConfigured: input.passwordConfigured,
      })
        ? overRelay(impact)
        : null,
    };
  }
  return {
    mode: "owner_protected",
    relayRequiresAuth: policy.relayRequiresAuth,
    yourAccount,
    sharedAccounts,
    sharedInvitations: invitations.shared,
    otherConnections: buildOtherConnections(context, [yourAccount, ...sharedAccounts]),
  };
}

/**
 * Whether the host lets in a relay connection that carries no credential, which is what keeps old
 * relay links working. A host password turns those away whatever the policy says.
 */
export function admitsUncredentialedRelay(input: {
  policy: AccessSnapshot["policy"];
  passwordConfigured: boolean;
}): boolean {
  const { policy, passwordConfigured } = input;
  return !passwordConfigured && policy.mode !== "protected" && !policy.relayRequiresAuth;
}

/** How the switch turns access control off, and what it says before doing it. */
export type DisableAccessPlan =
  | { kind: "removePassword" }
  | { kind: "confirm"; titleKey: string; messageKeys: string[] };

export interface AccessSwitchPlan {
  /** `PASEO_PASSWORD` holds access control on, so the switch cannot move. */
  lockedByEnv: boolean;
  disable: DisableAccessPlan;
}

export function planAccessSwitch(input: {
  /** `server_info.features.accessControlOffWithPassword`. */
  accessControlOffWithPassword: boolean;
  passwordConfigured: boolean;
  passwordManagedByEnv: boolean;
  relayRequiresAuth: boolean;
}): AccessSwitchPlan {
  const { passwordConfigured, relayRequiresAuth } = input;
  // COMPAT(accessControlOffWithPassword): added in v0.23.0, remove gate after 2027-06-24. Without
  // it, a password holds access control on, so turning that off takes the password away first.
  if (!input.accessControlOffWithPassword) {
    const relayNote = relayRequiresAuth ? ["devices.access.disableRelayNote"] : [];
    return {
      lockedByEnv: input.passwordManagedByEnv,
      disable: passwordConfigured
        ? { kind: "removePassword" }
        : {
            kind: "confirm",
            titleKey: "devices.access.disableTitle",
            messageKeys: ["devices.access.disableMessage", ...relayNote],
          },
    };
  }
  const withoutPassword = relayRequiresAuth ? "relayOnly" : "noSignIn";
  const after = `devices.accessAfter.${passwordConfigured ? "hostPassword" : withoutPassword}`;
  return {
    lockedByEnv: false,
    disable: { kind: "confirm", titleKey: `${after}.title`, messageKeys: [`${after}.body`] },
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

function roleOfEntry(entry: {
  id: string;
  permissions?: readonly DaemonPermission[];
}): AccountRole {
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
  const { clients, deviceKey, currentCredentialId } = context;
  const sessions = clients.status === "ready" ? clients.sessions : null;
  const liveSession = sessions?.find((session) => session.credentialId === credential.id);
  const keyMatches =
    deviceKey.status === "ready" &&
    deviceKey.publicKeyB64 !== null &&
    credential.publicKeyB64 === deviceKey.publicKeyB64;
  // Only a host that does not say leaves it to the saved key and the live sessions.
  const isThisDevice =
    currentCredentialId === undefined
      ? keyMatches || liveSession?.isCurrentSession === true
      : credential.id === currentCredentialId;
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
      (currentCredentialId !== undefined || deviceKey.status === "ready") &&
      !isThisDevice &&
      mayChangeAccount(context, accountId),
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

/** Unexpired invites, soonest first: those that add a device to your account, and the rest. */
function buildPendingInvitations(
  context: Context,
  accounts: readonly AccountView[],
): { yours: InvitationView[]; shared: InvitationView[] } {
  const yours: InvitationView[] = [];
  const shared: InvitationView[] = [];
  const pending = (context.access.invitations ?? [])
    .map((invitation) => ({
      invitation,
      expiresInMs: Date.parse(invitation.expiresAt) - context.nowMs,
    }))
    .filter(({ expiresInMs }) => expiresInMs > 0)
    .sort((a, b) => a.expiresInMs - b.expiresInMs);
  for (const { invitation, expiresInMs } of pending) {
    const target = accounts.find((account) => account.id === invitation.targetAccountId);
    const section =
      invitation.targetAccountId === context.access.currentAccount.id ? yours : shared;
    section.push({
      id: invitation.id,
      label: invitation.targetLabel ?? target?.label ?? null,
      role: roleOfInvitation(invitation, target),
      expiresInMs,
      canRevoke:
        invitation.targetAccountId === null ||
        mayChangeAccount(context, invitation.targetAccountId),
    });
  }
  return { yours, shared };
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

/** Live sessions that none of the account cards on screen stands for. */
function buildOtherConnections(
  context: Context,
  cards: readonly AccountView[],
): DaemonSessionSummary[] {
  if (context.clients.status !== "ready") return [];
  const onCards = new Set(
    cards.flatMap((card) => card.devices.map((device) => device.credentialId)),
  );
  return partitionSessions(context.clients.sessions).clients.filter(
    (session) => session.credentialId == null || !onCards.has(session.credentialId),
  );
}

/**
 * Mirrors what the host does when access control turns on: it closes every session admitted without
 * credentials, except the one that asked. Sessions admitted by a password, a device key, a local
 * credential or the hub keep their connection. Every live session counts, host links included.
 */
export function buildAccessImpact(clients: LiveClients): AccessImpact {
  const impact: AccessImpact = {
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

/** Requiring invites over the relay leaves every other way in as it is. */
function overRelay(impact: AccessImpact): AccessImpact {
  const relayed = (session: DaemonSessionSummary) => session.transport === "relay";
  return {
    clientsStatus: impact.clientsStatus,
    staysConnected: impact.staysConnected.filter(relayed),
    disconnects: impact.disconnects.filter(relayed),
  };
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
