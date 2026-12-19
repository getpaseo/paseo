import { useCallback, useMemo, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import Link from "lucide-react-native/icons/link";
import Plus from "lucide-react-native/icons/plus";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { AccountAvatar } from "@/components/account-avatar";
import {
  SettingsCard,
  SettingsCollapsibleRow,
  SettingsRow,
  SettingsSection,
} from "@/components/settings";
import { Button } from "@/components/ui/button";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { StatusBadge } from "@/components/ui/status-badge";
import { useIsCompactFormFactor } from "@/constants/layout";
import {
  formatDurationLabel,
  formatSessionHint,
  formatSessionTitle,
} from "@/devices/device-display";
import { StatusDot } from "@/devices/status-dot";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import { ICON_SIZE } from "@/styles/theme";
import { inviteExpiryLabel } from "./expiry-label";
import {
  describeInviteExpiry,
  type AccountRole,
  type AccountView,
  type DeviceView,
  type InvitationView,
} from "./model";
import type { AccessActions } from "./use-access-actions";

/** Wide enough for the avatar, so device names and invitee names sit on the account name's rail. */
const LEADING_SLOT_WIDTH = 20;

const ThemedLink = withUnistyles(Link);

const DEVICE_DOT_ONLINE = <StatusDot tone="online" slotWidth={LEADING_SLOT_WIDTH} />;
const DEVICE_DOT_OFFLINE = <StatusDot tone="offline" slotWidth={LEADING_SLOT_WIDTH} />;
// The state is not known, so the slot keeps the row on its rail without drawing one.
const DEVICE_DOT_UNKNOWN = <View style={{ width: LEADING_SLOT_WIDTH }} />;
const DEVICE_DOT_RECONNECTING = <StatusDot tone="warning" slotWidth={LEADING_SLOT_WIDTH} />;
const DEVICE_DOTS: Record<DeviceView["presence"], ReactNode> = {
  online: DEVICE_DOT_ONLINE,
  offline: DEVICE_DOT_OFFLINE,
  unknown: DEVICE_DOT_UNKNOWN,
};
const INVITE_ICON = <InviteIcon />;

function roleLabel(role: AccountRole, t: TFunction): string {
  return role === "owner" ? t("devices.access.roleOwner") : t("devices.access.roleCollaborator");
}

function accountSummary(account: AccountView, t: TFunction): string {
  let count: string;
  if (account.devices.length === 0) {
    count = t("devices.access.deviceCountNone");
  } else if (account.devices.length === 1) {
    count = t("devices.access.deviceCountOne");
  } else {
    count = t("devices.access.deviceCountOther", { count: account.devices.length });
  }
  return account.onlineCount > 0 ? `${count} · ${t("devices.access.online")}` : count;
}

export interface AccountsSectionActions {
  revokeDevice: AccessActions["revokeDevice"];
  revokeAccount: AccessActions["revokeAccount"];
  revokeInvitation: AccessActions["revokeInvitation"];
}

export function YourAccountSection({
  account,
  nowMs,
  actions,
}: {
  account: AccountView;
  nowMs: number;
  actions: AccountsSectionActions;
}) {
  const { t } = useTranslation();
  return (
    <SettingsSection title={t("devices.access.yourAccountTitle")}>
      <SettingsCard testID="devices-your-account-card">
        <AccountRow account={account} nowMs={nowMs} actions={actions} defaultExpanded />
      </SettingsCard>
    </SettingsSection>
  );
}

export function SharedAccessSection({
  accounts,
  invitations,
  nowMs,
  actions,
  onAddDeviceForAccount,
}: {
  accounts: readonly AccountView[];
  invitations: readonly InvitationView[];
  nowMs: number;
  actions: AccountsSectionActions;
  /** Offers "Add device" on each shared account when the surface that handles it exists. */
  onAddDeviceForAccount?: (account: AccountView) => void;
}) {
  const { t } = useTranslation();
  if (accounts.length === 0 && invitations.length === 0) return null;
  return (
    <SettingsSection title={t("devices.access.sharedTitle")}>
      <SettingsCard testID="devices-shared-access-card">
        {accounts.map((account) => (
          <AccountRow
            key={account.id}
            account={account}
            nowMs={nowMs}
            actions={actions}
            manageable
            onAddDevice={onAddDeviceForAccount}
          />
        ))}
        {invitations.map((invitation) => (
          <InvitationRow
            key={invitation.id}
            invitation={invitation}
            onRevoke={actions.revokeInvitation}
          />
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}

/** Live sessions admitted without a device credential: local, hub, password or legacy. */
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
          const isReconnecting = session.socketCount === 0;
          return (
            <SettingsRow
              key={session.sessionId}
              label={formatSessionTitle(session, t)}
              hint={formatSessionHint(session, null, t)}
              leading={isReconnecting ? DEVICE_DOT_RECONNECTING : DEVICE_DOT_ONLINE}
              testID={`devices-other-connection-${session.sessionId}`}
            >
              {isReconnecting ? (
                <Text style={styles.status}>{t("devices.status.reconnecting")}</Text>
              ) : null}
            </SettingsRow>
          );
        })}
      </SettingsCard>
    </SettingsSection>
  );
}

function AccountRow({
  account,
  nowMs,
  actions,
  defaultExpanded = false,
  manageable = false,
  onAddDevice,
}: {
  account: AccountView;
  nowMs: number;
  actions: AccountsSectionActions;
  defaultExpanded?: boolean;
  /** Shared accounts can be revoked as a whole; your own account cannot. */
  manageable?: boolean;
  onAddDevice?: (account: AccountView) => void;
}) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const summary = accountSummary(account, t);
  const showActions = manageable && (account.canAddDevice || account.canRevokeAccount);
  // `react-perf/jsx-no-jsx-as-prop` wants an element passed as a prop to be stable.
  const avatar = useMemo(
    () => <AccountAvatar accountId={account.id} label={account.label} />,
    [account.id, account.label],
  );
  const roleBadge = useMemo(
    () => <StatusBadge label={roleLabel(account.role, t)} variant="muted" size="xs" />,
    [account.role, t],
  );
  return (
    <SettingsCollapsibleRow
      label={account.label}
      leading={avatar}
      labelAccessory={roleBadge}
      hint={isCompact ? summary : undefined}
      summary={isCompact ? undefined : summary}
      defaultExpanded={defaultExpanded}
      testID={`devices-account-${account.id}`}
    >
      {account.devices.map((device) => (
        <DeviceRow
          key={device.credentialId}
          account={account}
          device={device}
          nowMs={nowMs}
          onRevoke={actions.revokeDevice}
        />
      ))}
      {account.devices.length === 0 && !showActions ? (
        <SettingsRow label={t("devices.access.deviceCountNone")} />
      ) : null}
      {showActions ? (
        <AccountActionsRow
          account={account}
          onAddDevice={onAddDevice}
          onRevokeAccess={actions.revokeAccount}
        />
      ) : null}
    </SettingsCollapsibleRow>
  );
}

function DeviceRow({
  account,
  device,
  nowMs,
  onRevoke,
}: {
  account: AccountView;
  device: DeviceView;
  nowMs: number;
  onRevoke: AccountsSectionActions["revokeDevice"];
}) {
  const { t } = useTranslation();
  const handleRevoke = useCallback(() => {
    void onRevoke(account, device);
  }, [account, device, onRevoke]);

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
        {device.canRevoke ? (
          <Button
            variant="outline"
            onPress={handleRevoke}
            testID={`devices-revoke-device-${device.credentialId}`}
          >
            {t("devices.access.revoke")}
          </Button>
        ) : null}
      </TrailingGroup>
    </SettingsRow>
  );
}

function AccountActionsRow({
  account,
  onAddDevice,
  onRevokeAccess,
}: {
  account: AccountView;
  onAddDevice?: (account: AccountView) => void;
  onRevokeAccess: AccountsSectionActions["revokeAccount"];
}) {
  const { t } = useTranslation();
  const handleAddDevice = useCallback(() => onAddDevice?.(account), [account, onAddDevice]);
  const handleRevokeAccess = useCallback(() => {
    void onRevokeAccess(account);
  }, [account, onRevokeAccess]);
  return (
    <SettingsRow testID={`devices-account-actions-${account.id}`}>
      <TrailingGroup>
        {onAddDevice && account.canAddDevice ? (
          <Button
            variant="outline"
            leftIcon={Plus}
            onPress={handleAddDevice}
            testID={`devices-add-device-${account.id}`}
          >
            {t("devices.access.addDevice")}
          </Button>
        ) : null}
        {account.canRevokeAccount ? (
          <Button
            variant="outline"
            onPress={handleRevokeAccess}
            testID={`devices-revoke-account-${account.id}`}
          >
            {t("devices.access.revokeAccess")}
          </Button>
        ) : null}
      </TrailingGroup>
    </SettingsRow>
  );
}

function InvitationRow({
  invitation,
  onRevoke,
}: {
  invitation: InvitationView;
  onRevoke: AccountsSectionActions["revokeInvitation"];
}) {
  const { t } = useTranslation();
  const name = invitation.label ?? t("devices.access.inviteeUnnamed");
  const handleRevoke = useCallback(() => {
    void onRevoke(invitation, name);
  }, [invitation, name, onRevoke]);
  const roleBadge = useMemo(
    () => <StatusBadge label={roleLabel(invitation.role, t)} variant="muted" size="xs" />,
    [invitation.role, t],
  );
  return (
    <SettingsRow
      label={name}
      labelAccessory={roleBadge}
      hint={inviteExpiryLabel(describeInviteExpiry(invitation.expiresInMs), "list", t)}
      leading={INVITE_ICON}
      testID={`devices-invitation-${invitation.id}`}
    >
      {invitation.canRevoke ? (
        <Button
          variant="outline"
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
  inviteIconSlot: {
    width: LEADING_SLOT_WIDTH,
    alignItems: "center",
    justifyContent: "center",
  },
}));

function InviteIcon() {
  return (
    <View style={styles.inviteIconSlot}>
      <ThemedLink size={ICON_SIZE.lg} uniProps={mutedIconColorMapping} />
    </View>
  );
}
