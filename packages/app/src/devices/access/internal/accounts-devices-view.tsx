import { useCallback, useState } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { EditAccountSheet } from "@/accounts";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import {
  ConnectedClientsSection,
  DevicesAccessSection,
  HostsSectionIfAny,
  LegacyDevicesView,
  type DevicesData,
} from "@/devices/connected-devices-view";
import { canManageDaemon } from "@/devices/can-manage-access";
import { TailscaleSection } from "@/devices/ways-to-connect";
import { useHosts } from "@/runtime/host-runtime";
import {
  OtherConnectionsSection,
  SharedAccessSection,
  YourAccountSection,
} from "./accounts-sections";
import type { InviteTargetAccount } from "./invite-form-model";
import { buildDevicesScreenModel, type DevicesScreenModel } from "./model";
import { PairOrInviteModal } from "./pair-or-invite-modal";
import { ProtectionRows } from "./protection-rows";
import { TurnOnProtectionSheet } from "./turn-on-protection-sheet";
import { useAccessActions } from "./use-access-actions";
import { useDaemonAccess, type DaemonAccess } from "./use-daemon-access";

function buildModel(data: DevicesData, access: DaemonAccess, nowMs: number) {
  const { state, deviceKey } = access;
  return buildDevicesScreenModel({
    daemonAccounts: data.daemonAccounts,
    serverPermissions: data.serverInfo?.permissions,
    access:
      state.status === "ready"
        ? {
            policy: state.policy,
            currentAccount: state.currentAccount,
            accounts: state.accounts,
            invitations: state.invitations,
          }
        : null,
    clients: data.clients,
    deviceKey,
    nowMs,
  });
}

function freshestNowMs(minuteTickMs: number, state: DaemonAccess["state"]): number {
  return Math.max(minuteTickMs, state.status === "ready" ? state.directoryReceivedAtMs : 0);
}

function AccessLoadRow({ state }: { state: DaemonAccess["state"] }) {
  const { t } = useTranslation();
  return (
    <SettingsSection title={t("devices.access.title")}>
      <SettingsCard testID="devices-access-card">
        {state.status === "error" ? (
          <SettingsRow label={t("devices.access.loadError")} error={state.message} />
        ) : (
          <SettingsRow label={t("devices.access.loading")} />
        )}
      </SettingsCard>
    </SettingsSection>
  );
}

/** The sheet is mounted fresh for each open, so one edit never carries into the next. */
function useEditProfile(serverId: string, model: DevicesScreenModel | null) {
  const account = model !== null && model.mode !== "legacy" ? model.yourAccount : null;
  const [editing, setEditing] = useState(false);
  const editProfile = useCallback(() => setEditing(true), []);
  const close = useCallback(() => setEditing(false), []);
  const editProfileSheet =
    editing && account ? (
      <EditAccountSheet visible onClose={close} serverId={serverId} account={account} />
    ) : null;
  return { editProfile, editProfileSheet };
}

/**
 * The Devices screen of a host with accounts: who may connect, which accounts and devices exist,
 * and the switches that change it. A host without accounts keeps the screen it always had.
 */
export function AccountsDevicesView({ data }: { data: DevicesData }) {
  const { t } = useTranslation();
  const { serverId, serverInfo } = data;
  const access = useDaemonAccess(serverId, data.isOnline && data.daemonAccounts);
  const passwordConfigured = serverInfo?.passwordConfigured === true;
  const actions = useAccessActions(access, { passwordConfigured });
  const hostLabel = useHosts().find((host) => host.serverId === serverId)?.label ?? null;
  const [turnOnOpen, setTurnOnOpen] = useState(false);
  const handleRequestTurnOn = useCallback(() => setTurnOnOpen(true), []);
  const handleCloseTurnOn = useCallback(() => setTurnOnOpen(false), []);
  const [inviteFor, setInviteFor] = useState<InviteTargetAccount | null>(null);
  const handleCloseInvite = useCallback(() => setInviteFor(null), []);
  // A directory that just arrived is newer than the minute tick, so a fresh invite reads its full
  // time instead of a minute less.
  const nowMs = freshestNowMs(data.nowMs, access.state);
  const model = buildModel(data, access, nowMs);
  const { editProfile, editProfileSheet } = useEditProfile(serverId, model);

  if (!data.isOnline || model?.mode === "legacy") {
    return <LegacyDevicesView data={data} />;
  }
  if (model === null) {
    return (
      <View>
        <AccessLoadRow state={access.state} />
      </View>
    );
  }
  const connectivity = canManageDaemon(serverInfo?.permissions) ? (
    <TailscaleSection serverId={serverId} />
  ) : null;
  if (model.mode === "collaborator") {
    return (
      <View>
        <YourAccountSection
          serverId={serverId}
          account={model.yourAccount}
          nowMs={nowMs}
          actions={actions}
          onEditProfile={editProfile}
        />
        {connectivity}
        {editProfileSheet}
      </View>
    );
  }
  const protectionOn = model.mode === "owner_protected";
  return (
    <View>
      <DevicesAccessSection
        serverId={serverId}
        isOnline
        serverInfo={serverInfo}
        protectionOn={protectionOn}
      >
        <ProtectionRows
          protectionOn={protectionOn}
          relayRequiresAuth={model.relayRequiresAuth}
          passwordConfigured={passwordConfigured}
          actions={actions}
          onRequestTurnOn={handleRequestTurnOn}
        />
      </DevicesAccessSection>
      {model.yourAccount ? (
        <YourAccountSection
          serverId={serverId}
          account={model.yourAccount}
          nowMs={nowMs}
          actions={actions}
          onEditProfile={editProfile}
        />
      ) : null}
      <SharedAccessSection
        serverId={serverId}
        accounts={model.sharedAccounts}
        invitations={model.pendingInvitations}
        nowMs={nowMs}
        actions={actions}
        onAddDeviceForAccount={setInviteFor}
      />
      {model.mode === "owner_protected" ? (
        <OtherConnectionsSection sessions={model.otherConnections} />
      ) : null}
      {connectivity}
      {model.mode === "owner_open" ? <ConnectedClientsSection data={data} /> : null}
      <HostsSectionIfAny data={data} />
      {editProfileSheet}
      <PairOrInviteModal
        serverId={serverId}
        visible={inviteFor !== null}
        targetAccount={inviteFor}
        onClose={handleCloseInvite}
      />
      {model.mode === "owner_open" ? (
        <TurnOnProtectionSheet
          visible={turnOnOpen}
          hostName={hostLabel ?? serverInfo?.hostname ?? t("devices.hosts.unnamed")}
          impact={model.protectionImpact}
          passwordConfigured={passwordConfigured}
          onConfirm={actions.turnOnProtection}
          onClose={handleCloseTurnOn}
        />
      ) : null}
    </View>
  );
}
