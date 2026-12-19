import { useCallback, useMemo, useState } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { useHosts } from "@/runtime/host-runtime";
import {
  ConnectedClientsSection,
  DevicesAccessSection,
  HostsSectionIfAny,
  LegacyDevicesView,
  type DevicesData,
} from "@/devices/devices-sections";
import { TailscaleSection } from "@/devices/ways-to-connect";
import {
  OtherConnectionsSection,
  SharedAccessSection,
  YourAccountSection,
} from "./accounts-sections";
import { buildDevicesScreenModel, type AccountView, type DevicesScreenModel } from "./model";
import { ProtectionRows } from "./protection-rows";
import { TurnOnProtectionSheet } from "./turn-on-protection-sheet";
import { useAccessActions } from "./use-access-actions";
import { useDaemonAccess, type DaemonAccess } from "./use-daemon-access";

function AccountsLoadRow({
  state,
}: {
  state: { status: "loading" } | { status: "error"; message: string };
}) {
  const { t } = useTranslation();
  return (
    <SettingsSection title={t("devices.access.title")}>
      <SettingsCard testID="devices-access-card">
        {state.status === "loading" ? (
          <SettingsRow label={t("devices.access.loading")} />
        ) : (
          <SettingsRow label={t("devices.access.loadError")} error={state.message} />
        )}
      </SettingsCard>
    </SettingsSection>
  );
}

function useAccountsScreenModel(
  data: DevicesData,
  access: DaemonAccess,
): { model: DevicesScreenModel | null; nowMs: number } {
  const { serverInfo } = data;
  // A directory that just arrived is newer than the minute tick, so a fresh invite reads its full
  // time instead of a minute more.
  const readyAccess = access.state.status === "ready" ? access.state : null;
  const nowMs = Math.max(data.nowMs, readyAccess?.directoryReceivedAtMs ?? 0);
  const model = useMemo<DevicesScreenModel | null>(() => {
    if (!readyAccess) return null;
    return buildDevicesScreenModel({
      daemonAccounts: true,
      serverPermissions: serverInfo?.permissions,
      policy: readyAccess.policy,
      currentAccount: readyAccess.currentAccount,
      accounts: readyAccess.accounts,
      invitations: readyAccess.invitations,
      liveSessions: data.canViewClients ? data.sessions : null,
      currentDevicePublicKeyB64: access.currentDevicePublicKeyB64,
      nowMs,
    });
  }, [
    access.currentDevicePublicKeyB64,
    data.canViewClients,
    data.sessions,
    nowMs,
    readyAccess,
    serverInfo?.permissions,
  ]);
  return { model, nowMs };
}

export function AccountsDevicesView({
  data,
  onAddDeviceForAccount,
}: {
  data: DevicesData;
  onAddDeviceForAccount?: (account: AccountView) => void;
}) {
  const { t } = useTranslation();
  const { serverId, serverInfo, isOnline } = data;
  const access = useDaemonAccess(serverId, isOnline);
  const actions = useAccessActions(access);
  const hostLabel = useHosts().find((host) => host.serverId === serverId)?.label ?? null;
  const [turnOnProtectionOpen, setTurnOnProtectionOpen] = useState(false);
  const handleRequestTurnOn = useCallback(() => setTurnOnProtectionOpen(true), []);
  const handleCloseTurnOn = useCallback(() => setTurnOnProtectionOpen(false), []);
  const { turnOnProtection } = actions;
  const handleConfirmTurnOn = useCallback(async () => {
    await turnOnProtection();
    setTurnOnProtectionOpen(false);
  }, [turnOnProtection]);
  const passwordConfigured = serverInfo?.passwordConfigured === true;
  const canConfigureConnectivity =
    !serverInfo?.permissions || serverInfo.permissions.includes("daemon.manage");

  const { model, nowMs } = useAccountsScreenModel(data, access);

  if (!isOnline) {
    return <LegacyDevicesView data={data} />;
  }
  if (access.state.status !== "ready") {
    return (
      <View>
        <AccountsLoadRow state={access.state} />
      </View>
    );
  }
  if (!model) return null;

  const connectivity = canConfigureConnectivity ? <TailscaleSection serverId={serverId} /> : null;
  switch (model.mode) {
    case "legacy":
      return <LegacyDevicesView data={data} />;
    case "collaborator":
      return (
        <View>
          <YourAccountSection account={model.yourAccount} nowMs={nowMs} actions={actions} />
        </View>
      );
    case "owner_open":
      return (
        <View>
          <DevicesAccessSection serverId={serverId} isOnline={isOnline} serverInfo={serverInfo}>
            <ProtectionRows
              protectionOn={false}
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
            onAddDeviceForAccount={onAddDeviceForAccount}
          />
          {connectivity}
          <ConnectedClientsSection data={data} />
          <HostsSectionIfAny data={data} />
          <TurnOnProtectionSheet
            visible={turnOnProtectionOpen}
            hostName={hostLabel ?? serverInfo?.hostname ?? t("devices.hosts.unnamed")}
            impact={model.protectionImpact}
            clientsStatus={data.clientsState.status}
            passwordConfigured={passwordConfigured}
            onConfirm={handleConfirmTurnOn}
            onClose={handleCloseTurnOn}
          />
        </View>
      );
    case "owner_protected":
      return (
        <View>
          <DevicesAccessSection
            serverId={serverId}
            isOnline={isOnline}
            serverInfo={serverInfo}
            protectionOn
          >
            <ProtectionRows
              protectionOn
              relayRequiresAuth={model.relayRequiresAuth}
              passwordConfigured={passwordConfigured}
              actions={actions}
              onRequestTurnOn={handleRequestTurnOn}
            />
          </DevicesAccessSection>
          <YourAccountSection account={model.yourAccount} nowMs={nowMs} actions={actions} />
          <SharedAccessSection
            accounts={model.sharedAccounts}
            invitations={model.pendingInvitations}
            nowMs={nowMs}
            actions={actions}
            onAddDeviceForAccount={onAddDeviceForAccount}
          />
          <OtherConnectionsSection sessions={model.otherConnections} />
          {connectivity}
          <HostsSectionIfAny data={data} />
        </View>
      );
  }
}
