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
import { canManageAccess } from "@/devices/can-manage-access";
import { partitionSessions, sessionsSignedInAs, type LiveClients } from "@/devices/live-clients";
import {
  describeSignIn,
  signInRulesOf,
  type SignInStatus,
} from "@getpaseo/protocol/sign-in-status";
import {
  describeAccessControlChange,
  isRelayOpen,
  type AccessControlEffects,
  type AccessControlHost,
} from "./access-control-effects";
import { describeSignOut, type SignOutEffects, type SignOutHost } from "./sign-out-effects";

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
  /** The sessions the screen lists. */
  clients: LiveClients;
  /** Every session, for which devices are online and what a change disconnects. */
  connections: LiveClients;
  deviceKey: DeviceKeyState;
  /** The credential this connection was admitted with: null for none, undefined when the host does not say. */
  currentCredentialId: string | null | undefined;
  /** `server_info.localCredentialAuth`. */
  isLocalCredential: boolean;
  /** `server_info.passwordConfigured`. */
  passwordConfigured: boolean;
  /** `server_info.features.independentHostPassword`. */
  independentHostPassword: boolean;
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
  /** How it is connected, or was until it dropped a moment ago. Empty when the host does not say. */
  routes: DaemonSessionTransport[];
  /** Null when this device is not offered to be signed out. */
  signOut: SignOutEffects | null;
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
  /** What removing the person does. Null when that is not offered. */
  removal: SignOutEffects | null;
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

export interface AccessControlSetting {
  on: boolean;
  /**
   * What access control does on this host. With a host password a device that brings nothing is
   * refused either way, so it only adds invites. A host that ties the two together holds it on.
   */
  effect: "requires_sign_in" | "adds_invites" | "held_on_by_password";
}

/** How a device gets into this host, and the owner's say in it. */
export interface HostAccess {
  signIn: SignInStatus;
  accessControl: AccessControlSetting;
}

export type DevicesScreenModel =
  | { mode: "legacy" }
  | { mode: "collaborator"; yourAccount: YourAccountView }
  | {
      mode: "owner_open";
      hostAccess: HostAccess;
      /**
       * Set while relay needs authentication, or this account has enrolled devices or pending
       * invites, so they stay revocable.
       */
      yourAccount: YourAccountView | null;
      /** The other people with access. Service accounts are software, not teammates. */
      sharedAccounts: AccountView[];
      /** Pending invites to anyone but you. */
      sharedInvitations: InvitationView[];
      /** True only while access control is on. */
      canInvitePeople: boolean;
      turnOn: AccessControlEffects;
      /** Set while the relay lets in a device that brings nothing. */
      requireRelayInvites: AccessControlEffects | null;
      /** Set once a card lists a device. Null while none does, and every client is listed. */
      otherConnections: DaemonSessionSummary[] | null;
    }
  | {
      mode: "owner_protected";
      hostAccess: HostAccess;
      /** Null while the host password holds access control on. */
      turnOff: AccessControlEffects | null;
      yourAccount: YourAccountView;
      sharedAccounts: AccountView[];
      sharedInvitations: InvitationView[];
      /** True only while access control is on. */
      canInvitePeople: boolean;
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
  const hostAccess = buildHostAccess(context);
  const cards = [yourAccount, ...sharedAccounts];
  const accessControlHost: AccessControlHost = {
    policy,
    passwordConfigured: input.passwordConfigured,
    isLocalCredential: input.isLocalCredential,
    currentCredentialId: input.currentCredentialId,
    accountLabel: yourAccount.label,
    accounts: cards,
    connections: input.connections,
  };
  const hasAnySavedDevice = cards.some((card) => card.devices.length > 0);
  if (policy.mode === "open") {
    return {
      mode: "owner_open",
      hostAccess,
      otherConnections: hasAnySavedDevice ? buildOtherConnections(context, cards) : null,
      yourAccount:
        policy.relayRequiresAuth || hasAnySavedDevice || yourAccount.pendingInvitations.length > 0
          ? yourAccount
          : null,
      sharedAccounts,
      sharedInvitations: invitations.shared,
      canInvitePeople: hostAccess.accessControl.on,
      turnOn: describeAccessControlChange("turn_on", accessControlHost),
      requireRelayInvites: isRelayOpen(accessControlHost)
        ? describeAccessControlChange("require_relay_invites", accessControlHost)
        : null,
    };
  }
  return {
    mode: "owner_protected",
    hostAccess,
    turnOff:
      hostAccess.accessControl.effect === "held_on_by_password"
        ? null
        : describeAccessControlChange("turn_off", accessControlHost),
    yourAccount,
    sharedAccounts,
    sharedInvitations: invitations.shared,
    canInvitePeople: hostAccess.accessControl.on,
    otherConnections: buildOtherConnections(context, cards),
  };
}

type Context = DevicesScreenInput & { access: AccessSnapshot };

function buildHostAccess(context: Context): HostAccess {
  const { passwordConfigured, independentHostPassword } = context;
  const { policy } = context.access;
  return {
    signIn: describeSignIn(signInRulesOf(policy, passwordConfigured)),
    accessControl: buildAccessControl({
      isProtected: policy.mode === "protected",
      passwordConfigured,
      independentHostPassword,
    }),
  };
}

function buildAccessControl(host: {
  isProtected: boolean;
  passwordConfigured: boolean;
  independentHostPassword: boolean;
}): AccessControlSetting {
  if (!host.passwordConfigured) return { on: host.isProtected, effect: "requires_sign_in" };
  if (host.independentHostPassword) return { on: host.isProtected, effect: "adds_invites" };
  // A new password reaches the app before the policy it turned on does.
  return { on: true, effect: "held_on_by_password" };
}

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
  // Your own account is neither extended nor removed from here, and nobody removes the built-in owner.
  const canRemove =
    !isCurrentAccount && entry.id !== BUILT_IN_OWNER_ID && mayChangeAccount(context, entry.id);
  return {
    id: entry.id,
    label: entry.label,
    avatarRevision: entry.avatarRevision,
    role,
    devices,
    onlineCount: devices.filter((device) => device.presence === "online").length,
    canAddDevice:
      !isCurrentAccount && mayChangeAccount(context, entry.id) && holdsAllOf(entry, context),
    removal: canRemove ? describeSignOut(devices, signOutHostOf(context)) : null,
  };
}

function buildDeviceView(
  credential: AccessCredentialSummary,
  accountId: string,
  context: Context,
): DeviceView {
  const { connections, deviceKey, currentCredentialId } = context;
  const sessions =
    connections.status === "ready" ? sessionsSignedInAs(connections.sessions, credential.id) : null;
  const keyMatches =
    deviceKey.status === "ready" &&
    deviceKey.publicKeyB64 !== null &&
    credential.publicKeyB64 === deviceKey.publicKeyB64;
  // Only a host that does not say leaves it to the saved key and the live sessions.
  const isThisDevice =
    currentCredentialId === undefined
      ? keyMatches || sessions?.some((session) => session.isCurrentSession) === true
      : credential.id === currentCredentialId;
  // A session kept with no sockets is a device that dropped and has not come back yet.
  const connected = sessions?.filter((session) => session.socketCount > 0) ?? [];
  const latest = connected.length > 0 ? connected : (sessions ?? []);
  let presence: DevicePresence = "unknown";
  if (connected.length > 0 || isThisDevice) presence = "online";
  else if (sessions !== null) presence = "offline";
  const device = {
    credentialId: credential.id,
    label: credential.label,
    lastUsedAt: credential.lastUsedAt,
    presence,
    routes: latest.map((session) => session.transport),
  };
  // Signing out the device in use locks the user out, and so does signing it out before this
  // device knows which one it is.
  const canSignOut =
    (currentCredentialId !== undefined || deviceKey.status === "ready") &&
    !isThisDevice &&
    mayChangeAccount(context, accountId);
  return {
    ...device,
    isThisDevice,
    signOut: canSignOut ? describeSignOut([device], signOutHostOf(context)) : null,
  };
}

function signOutHostOf(context: Context): SignOutHost {
  const { access, passwordConfigured, independentHostPassword } = context;
  return { policy: access.policy, passwordConfigured, independentHostPassword };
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
