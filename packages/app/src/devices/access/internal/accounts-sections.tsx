import { useCallback, useMemo, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import Link from "lucide-react-native/icons/link";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import { HostAccountAvatar } from "@/accounts";
import {
  SettingsAddRow,
  SettingsCard,
  SettingsCollapsibleRow,
  SettingsRow,
  SettingsSection,
} from "@/components/settings";
import { useSettingsRowLayout } from "@/components/settings/row-density";
import { Button } from "@/components/ui/button";
import { ControlSizeProvider } from "@/components/ui/control-size";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { StatusBadge } from "@/components/ui/status-badge";
import { useIsCompactFormFactor } from "@/constants/layout";
import {
  formatDurationLabel,
  formatSessionHint,
  formatSessionTitle,
  describeSessionStatus,
} from "@/devices/device-display";
import { StatusDot } from "@/devices/status-dot";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { ICON_SIZE } from "@/styles/theme";
import type { InviteTargetAccount } from "./invite-form-model";
import {
  describeInviteExpiry,
  describeSignedInAccount,
  type AccountIdentity,
  type AccountRole,
  type AccountView,
  type DevicePresence,
  type DeviceView,
  type InvitationView,
  type InviteExpiry,
  type YourAccountView,
} from "./model";
import type { AccessActions } from "./use-access-actions";

/** Wide enough for the avatar, so device and invitee names sit on the account name's rail. */
const LEADING_SLOT_WIDTH = 20;

const ThemedLink = withUnistyles(Link);

const DOT_ONLINE = <StatusDot tone="online" slotWidth={LEADING_SLOT_WIDTH} />;
const DOT_OFFLINE = <StatusDot tone="offline" slotWidth={LEADING_SLOT_WIDTH} />;
const DOT_WARNING = <StatusDot tone="warning" slotWidth={LEADING_SLOT_WIDTH} />;
const DOT_UNKNOWN = <StatusDot tone="unknown" slotWidth={LEADING_SLOT_WIDTH} />;
const DEVICE_DOTS: Record<DevicePresence, ReactNode> = {
  online: DOT_ONLINE,
  offline: DOT_OFFLINE,
  unknown: DOT_UNKNOWN,
};
const SESSION_DOTS = { online: DOT_ONLINE, warning: DOT_WARNING };
const INVITE_ICON = <InviteIcon />;

const INVITE_EXPIRY_KEYS: Record<InviteExpiry["unit"], string> = {
  minutes: "devices.access.inviteExpiresMinutes",
  hours: "devices.access.inviteExpiresHours",
  days: "devices.access.inviteExpiresDays",
};

function roleLabel(role: AccountRole, t: TFunction): string {
  return role === "owner" ? t("devices.access.roleOwner") : t("devices.access.roleCollaborator");
}

function accountSummary(account: AccountView, t: TFunction): string {
  const count =
    account.devices.length === 0
      ? t("devices.access.deviceCountNone")
      : t("devices.access.deviceCount", { count: account.devices.length });
  return account.onlineCount > 0 ? `${count} · ${t("devices.access.online")}` : count;
}

function RoleBadge({ role }: { role: AccountRole }) {
  const { t } = useTranslation();
  return <StatusBadge label={roleLabel(role, t)} variant="muted" size="xs" />;
}

/** The avatar and role badge of an account's row, stable enough to pass as props. */
function useAccountRowMarks(serverId: string, account: AccountIdentity) {
  const avatar = useMemo(
    () => (
      <HostAccountAvatar
        serverId={serverId}
        accountId={account.id}
        label={account.label}
        avatarRevision={account.avatarRevision}
      />
    ),
    [account.avatarRevision, account.id, account.label, serverId],
  );
  const roleBadge = useMemo(() => <RoleBadge role={account.role} />, [account.role]);
  return { avatar, roleBadge };
}

/** Who this device is signed in as on a host, for a page outside Devices. */
export function SignedInAccountSection({ serverId }: { serverId: string }) {
  const isConnected = useHostRuntimeIsConnected(serverId);
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo);
  const account = describeSignedInAccount({
    isConnected,
    currentAccount: serverInfo?.currentAccount,
    serverPermissions: serverInfo?.permissions,
  });
  return account ? <SignedInAccountCard serverId={serverId} account={account} /> : null;
}

function SignedInAccountCard({
  serverId,
  account,
}: {
  serverId: string;
  account: AccountIdentity;
}) {
  const { t } = useTranslation();
  const { avatar, roleBadge } = useAccountRowMarks(serverId, account);
  return (
    <SettingsSection title={t("devices.access.yourAccountTitle")}>
      <SettingsCard testID="host-page-account-card">
        <SettingsRow label={account.label} leading={avatar} labelAccessory={roleBadge} />
      </SettingsCard>
    </SettingsSection>
  );
}

export interface AccountsSectionActions extends Pick<AccessActions, "revokeInvitation"> {
  /** Opens the sheet that confirms it. */
  requestSignOut(device: DeviceView): void;
  requestRemoval(account: AccountView): void;
}

export function YourAccountSection({
  serverId,
  account,
  nowMs,
  actions,
  disabled,
  onEditProfile,
  onConnectAnotherDevice,
}: {
  serverId: string;
  account: YourAccountView;
  nowMs: number;
  actions: AccountsSectionActions;
  disabled: boolean;
  onEditProfile: () => void;
  /** Shown for Owners whatever access control and host password are set to. Omitted for Collaborators. */
  onConnectAnotherDevice?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <SettingsSection title={t("devices.access.yourAccountTitle")}>
      <SettingsCard testID="devices-your-account-card">
        <AccountRow
          serverId={serverId}
          account={account}
          nowMs={nowMs}
          actions={actions}
          disabled={disabled}
          defaultExpanded
          onEditProfile={onEditProfile}
        />
        {invitationRows(account.pendingInvitations, actions, disabled)}
        {onConnectAnotherDevice ? (
          <SettingsAddRow
            label={t("devices.access.connectAnotherDevice")}
            onPress={onConnectAnotherDevice}
            disabled={disabled}
            testID="devices-connect-another-device"
          />
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

export function SharedAccessSection({
  serverId,
  accounts,
  invitations,
  nowMs,
  actions,
  disabled,
  canInvitePeople,
  onInviteSomeone,
  onAddDeviceForAccount,
}: {
  serverId: string;
  accounts: readonly AccountView[];
  invitations: readonly InvitationView[];
  nowMs: number;
  actions: AccountsSectionActions;
  disabled: boolean;
  /** True only while access control is on. */
  canInvitePeople: boolean;
  onInviteSomeone?: () => void;
  /** Offers `Connect another device` inside each shared account. Without it the row is not drawn. */
  onAddDeviceForAccount?: (account: InviteTargetAccount) => void;
}) {
  const { t } = useTranslation();
  const showInviteRow = canInvitePeople && onInviteSomeone !== undefined;
  if (accounts.length === 0 && invitations.length === 0 && !showInviteRow) return null;
  return (
    <SettingsSection title={t("devices.access.sharedTitle")}>
      <SettingsCard testID="devices-shared-access-card">
        {accounts.map((account) => (
          <AccountRow
            key={account.id}
            serverId={serverId}
            account={account}
            nowMs={nowMs}
            actions={actions}
            disabled={disabled}
            onAddDevice={onAddDeviceForAccount}
          />
        ))}
        {invitationRows(invitations, actions, disabled)}
        {showInviteRow ? (
          <SettingsAddRow
            label={t("devices.access.inviteSomeone")}
            onPress={onInviteSomeone}
            disabled={disabled}
            testID="devices-invite-someone"
          />
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

/** Live sessions no account card stands for: local, hub, password, legacy and service accounts. */
export function OtherConnectionsSection({
  sessions,
}: {
  sessions: readonly DaemonSessionSummary[];
}) {
  const { t } = useTranslation();
  if (sessions.length === 0) return null;
  return (
    <SettingsSection title={t("devices.access.otherConnectionsTitle")}>
      <SettingsCard testID="devices-other-connections-card">
        {sessions.map((session) => {
          const { tone, label } = describeSessionStatus(session, t);
          return (
            <SettingsRow
              key={session.sessionId}
              label={formatSessionTitle(session, t)}
              hint={formatSessionHint(session, null, t)}
              leading={SESSION_DOTS[tone]}
              testID={`devices-other-connection-${session.sessionId}`}
            >
              {label ? <Text style={styles.status}>{label}</Text> : null}
            </SettingsRow>
          );
        })}
      </SettingsCard>
    </SettingsSection>
  );
}

function AccountRow({
  serverId,
  account,
  nowMs,
  actions,
  disabled,
  defaultExpanded = false,
  onAddDevice,
  onEditProfile,
}: {
  serverId: string;
  account: AccountView;
  nowMs: number;
  actions: AccountsSectionActions;
  disabled: boolean;
  defaultExpanded?: boolean;
  onAddDevice?: (account: InviteTargetAccount) => void;
  /** Offers `Edit` on the row. Only your own account has a profile you can change. */
  onEditProfile?: () => void;
}) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const summary = accountSummary(account, t);
  const showAddDevice = onAddDevice !== undefined && account.canAddDevice;
  const showRemove = account.removal !== null;
  const handleAddDevice = useCallback(() => onAddDevice?.(account), [account, onAddDevice]);
  const { avatar, roleBadge } = useAccountRowMarks(serverId, account);
  // `react-perf/jsx-no-jsx-as-prop` wants an element passed as a prop to be stable.
  const editButton = useMemo(
    () =>
      onEditProfile ? (
        <Button
          variant="outline"
          size="sm"
          disabled={disabled}
          onPress={onEditProfile}
          testID="devices-edit-profile"
        >
          {t("accounts.profile.edit")}
        </Button>
      ) : undefined,
    [disabled, onEditProfile, t],
  );
  return (
    <SettingsCollapsibleRow
      label={account.label}
      leading={avatar}
      labelAccessory={roleBadge}
      control={editButton}
      hint={isCompact ? summary : undefined}
      summary={isCompact ? undefined : summary}
      defaultExpanded={defaultExpanded}
      testID={`devices-account-${account.id}`}
    >
      {account.devices.map((device) => (
        <DeviceRow
          key={device.credentialId}
          device={device}
          nowMs={nowMs}
          disabled={disabled}
          onSignOut={actions.requestSignOut}
        />
      ))}
      {account.devices.length === 0 ? (
        <SettingsRow label={t("devices.access.deviceCountNone")} />
      ) : null}
      {showAddDevice ? (
        <SettingsAddRow
          label={t("devices.access.connectAnotherDevice")}
          onPress={handleAddDevice}
          disabled={disabled}
          testID={`devices-add-device-${account.id}`}
        />
      ) : null}
      {showRemove ? (
        <AccountActionsRow
          account={account}
          disabled={disabled}
          onRemove={actions.requestRemoval}
        />
      ) : null}
    </SettingsCollapsibleRow>
  );
}

function DeviceRow({
  device,
  nowMs,
  disabled,
  onSignOut,
}: {
  device: DeviceView;
  nowMs: number;
  disabled: boolean;
  onSignOut: AccountsSectionActions["requestSignOut"];
}) {
  const { t } = useTranslation();
  const handleSignOut = useCallback(() => onSignOut(device), [device, onSignOut]);

  let status: string | null;
  if (device.isThisDevice) {
    status = t("devices.connected.thisDevice");
  } else if (device.presence === "online") {
    status = t("devices.access.online");
  } else {
    status = formatDurationLabel(device.lastUsedAt, nowMs, t);
  }

  return (
    <SettingsRow
      label={device.label}
      leading={DEVICE_DOTS[device.presence]}
      testID={`devices-device-${device.credentialId}`}
    >
      <TrailingGroup>
        {status ? <Text style={styles.status}>{status}</Text> : null}
        {device.signOut ? (
          <Button
            variant="outline"
            disabled={disabled}
            onPress={handleSignOut}
            testID={`devices-sign-out-device-${device.credentialId}`}
          >
            {t("devices.access.signOut")}
          </Button>
        ) : null}
      </TrailingGroup>
    </SettingsRow>
  );
}

/**
 * A row for the destructive account button with no label, so a long name shortens its button on
 * the same line instead of wrapping under a label column.
 */
function AccountActionsRow({
  account,
  disabled,
  onRemove,
}: {
  account: AccountView;
  disabled: boolean;
  onRemove: AccountsSectionActions["requestRemoval"];
}) {
  const { t } = useTranslation();
  const layout = useSettingsRowLayout();
  const rowStyle = useMemo(() => [layout.row, styles.actionsRow], [layout]);
  const handleRemove = useCallback(() => onRemove(account), [account, onRemove]);
  return (
    <View style={rowStyle} testID={`devices-account-actions-${account.id}`}>
      <ControlSizeProvider size={layout.controlSize}>
        <Button
          variant="outline"
          numberOfLines={1}
          style={styles.nameButton}
          textStyle={styles.nameButtonText}
          disabled={disabled}
          onPress={handleRemove}
          testID={`devices-remove-account-${account.id}`}
        >
          {t("devices.access.removeTitle", { name: account.label })}
        </Button>
      </ControlSizeProvider>
    </View>
  );
}

/** A list rather than a component, so the card around it divides each row from the next. */
function invitationRows(
  invitations: readonly InvitationView[],
  actions: AccountsSectionActions,
  disabled: boolean,
) {
  return invitations.map((invitation) => (
    <InvitationRow
      key={invitation.id}
      invitation={invitation}
      disabled={disabled}
      onRevoke={actions.revokeInvitation}
    />
  ));
}

/** A pending invite offers Revoke only: the link is shown once, when it is created. */
function InvitationRow({
  invitation,
  disabled,
  onRevoke,
}: {
  invitation: InvitationView;
  disabled: boolean;
  onRevoke: AccountsSectionActions["revokeInvitation"];
}) {
  const { t } = useTranslation();
  const name = invitation.label ?? t("devices.access.inviteeUnnamed");
  const expiry = describeInviteExpiry(invitation.expiresInMs);
  const handleRevoke = useCallback(() => {
    void onRevoke(invitation, name);
  }, [invitation, name, onRevoke]);
  const roleBadge = useMemo(() => <RoleBadge role={invitation.role} />, [invitation.role]);
  return (
    <SettingsRow
      label={name}
      labelAccessory={roleBadge}
      hint={t(INVITE_EXPIRY_KEYS[expiry.unit], { count: expiry.count })}
      leading={INVITE_ICON}
      testID={`devices-invitation-${invitation.id}`}
    >
      {invitation.canRevoke ? (
        <Button
          variant="outline"
          disabled={disabled}
          onPress={handleRevoke}
          testID={`devices-revoke-invitation-${invitation.id}`}
        >
          {t("devices.access.revoke")}
        </Button>
      ) : null}
    </SettingsRow>
  );
}

function TrailingGroup({ children }: { children: ReactNode }) {
  return <View style={styles.trailingGroup}>{children}</View>;
}

const styles = StyleSheet.create((theme) => ({
  status: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  trailingGroup: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[3],
  },
  actionsRow: {
    justifyContent: "flex-end",
    gap: theme.spacing[3],
  },
  nameButton: {
    flexShrink: 1,
    minWidth: 0,
  },
  nameButtonText: {
    flexShrink: 1,
    minWidth: 0,
  },
  leadingSlot: {
    width: LEADING_SLOT_WIDTH,
    alignItems: "center",
    justifyContent: "center",
  },
}));

function LeadingSlot({ children }: { children?: ReactNode }) {
  return <View style={styles.leadingSlot}>{children}</View>;
}

function InviteIcon() {
  return (
    <LeadingSlot>
      <ThemedLink size={ICON_SIZE.lg} uniProps={mutedIconColorMapping} />
    </LeadingSlot>
  );
}
