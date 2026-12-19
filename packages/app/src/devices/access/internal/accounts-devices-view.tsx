import { useCallback, useState } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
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
import { buildDevicesScreenModel } from "./model";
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
  const nowMs = Math.max(
    data.nowMs,
    access.state.status === "ready" ? access.state.directoryReceivedAtMs : 0,
  );
  const model = buildModel(data, access, nowMs);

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
        <YourAccountSection account={model.yourAccount} nowMs={nowMs} actions={actions} />
        {connectivity}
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
        <YourAccountSection account={model.yourAccount} nowMs={nowMs} actions={actions} />
      ) : null}
      <SharedAccessSection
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
