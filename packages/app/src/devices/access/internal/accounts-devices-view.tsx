import { useCallback, useState } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import type { AccessPolicy } from "@getpaseo/protocol/access";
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
import { RelayLatchWarning } from "@/devices/access/relay-latch-warning";
import { SignInStatusAlert } from "@/devices/access/sign-in-status-alert";
import { TailscaleSection } from "@/devices/ways-to-connect";
import { useHostName } from "@/devices/use-host-name";
import { settingsStyles } from "@/styles/settings";
import {
  OtherConnectionsSection,
  SharedAccessSection,
  YourAccountSection,
} from "./accounts-sections";
import type { InviteTargetAccount } from "./invite-form-model";
import { buildDevicesScreenModel, type DevicesScreenModel } from "./model";
import { PairOrInviteModal } from "./pair-or-invite-modal";
import { AccessControlSwitchRow, RelayInvitesCallout } from "./access-control-rows";
import { AccessImpactSheet } from "./access-impact-sheet";
import { useAccessActions, type AccessActions } from "./use-access-actions";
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
    currentCredentialId: data.serverInfo?.currentCredentialId,
    passwordConfigured: data.serverInfo?.passwordConfigured === true,
    // COMPAT(independentHostPassword): added in v0.23.0, remove gate after 2027-06-25.
    independentHostPassword: data.serverInfo?.features?.independentHostPassword === true,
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
  const editProfileSheet = account ? (
    <EditAccountSheet visible={editing} onClose={close} serverId={serverId} account={account} />
  ) : null;
  return { editProfile, editProfileSheet };
}

type OwnerModel = Extract<DevicesScreenModel, { mode: "owner_open" | "owner_protected" }>;

const RELAY_LATCH_WARNING = <RelayLatchWarning />;

/** The surface that confirms the change the owner asked for. */
type Confirming = "enable" | "relayInvites";

/** The controls that change who may connect, and what confirms each change. */
function useAccessControl(input: {
  serverId: string;
  policy: Pick<AccessPolicy, "relayRequiresAuth"> | null;
  model: DevicesScreenModel | null;
  actions: AccessActions;
}) {
  const { serverId, policy, model, actions } = input;
  const hostName = useHostName(serverId);
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  const close = useCallback(() => setConfirming(null), []);
  const requestEnable = useCallback(() => setConfirming("enable"), []);
  const requestRelayInvites = useCallback(() => setConfirming("relayInvites"), []);
  const relayRequiresAuth = model?.mode === "owner_protected" && model.relayRequiresAuth;
  const { disableAccessControl } = actions;
  const requestDisable = useCallback(() => {
    void disableAccessControl({ relayRequiresAuth });
  }, [disableAccessControl, relayRequiresAuth]);

  const switchRow = (owner: OwnerModel) => (
    <AccessControlSwitchRow
      setting={owner.hostAccess.accessControl}
      onRequestEnable={requestEnable}
      onRequestDisable={requestDisable}
    />
  );
  const relayCallout = (owner: OwnerModel) =>
    owner.mode === "owner_open" && owner.relayUpgradeImpact ? (
      <RelayInvitesCallout onRequest={requestRelayInvites} />
    ) : null;

  const openModel = model?.mode === "owner_open" ? model : null;
  // A change made elsewhere can withdraw what a confirmation offers. That closes it for good, so
  // it does not reopen by itself when the host offers the same change again.
  const withdrawn =
    (confirming === "enable" && !openModel) ||
    (confirming === "relayInvites" && !openModel?.relayUpgradeImpact);
  if (withdrawn) {
    setConfirming(null);
  }
  const sheets = (
    <>
      {openModel ? (
        <AccessImpactSheet
          change="enable"
          visible={confirming === "enable"}
          hostName={hostName}
          impact={openModel.enableImpact}
          warning={policy?.relayRequiresAuth === false ? RELAY_LATCH_WARNING : undefined}
          onConfirm={actions.enableAccessControl}
          onClose={close}
        />
      ) : null}
      {openModel?.relayUpgradeImpact ? (
        <AccessImpactSheet
          change="relayInvites"
          visible={confirming === "relayInvites"}
          hostName={hostName}
          impact={openModel.relayUpgradeImpact}
          onConfirm={actions.requireRelayInvites}
          onClose={close}
        />
      ) : null}
    </>
  );
  return { switchRow, relayCallout, sheets };
}

/**
 * The Devices screen of a host with accounts: who may connect, which accounts and devices exist,
 * and the switches that change it. A host without accounts keeps the screen it always had.
 */
export function AccountsDevicesView({ data }: { data: DevicesData }) {
  const { serverId, serverInfo } = data;
  const access = useDaemonAccess(serverId, data.isOnline && data.daemonAccounts);
  const passwordConfigured = serverInfo?.passwordConfigured === true;
  const actions = useAccessActions(access, { passwordConfigured });
  const [inviteFor, setInviteFor] = useState<InviteTargetAccount | null>(null);
  const handleCloseInvite = useCallback(() => setInviteFor(null), []);
  // A directory that just arrived is newer than the minute tick, so a fresh invite reads its full
  // time instead of a minute less.
  const nowMs = freshestNowMs(data.nowMs, access.state);
  const model = buildModel(data, access, nowMs);
  const { editProfile, editProfileSheet } = useEditProfile(serverId, model);
  const accessControl = useAccessControl({
    serverId,
    policy: access.state.status === "ready" ? access.state.policy : null,
    model,
    actions,
  });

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
  return (
    <View>
      <View style={settingsStyles.section}>
        <SignInStatusAlert status={model.hostAccess.signIn} />
      </View>
      <DevicesAccessSection
        serverId={serverId}
        isOnline
        serverInfo={serverInfo}
        clients={data.clients}
        accessControl={accessControl.switchRow(model)}
        callout={accessControl.relayCallout(model)}
      />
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
        invitations={model.sharedInvitations}
        nowMs={nowMs}
        actions={actions}
        onAddDeviceForAccount={setInviteFor}
      />
      {model.otherConnections ? (
        <OtherConnectionsSection sessions={model.otherConnections} />
      ) : null}
      {connectivity}
      {model.otherConnections ? null : <ConnectedClientsSection data={data} />}
      <HostsSectionIfAny data={data} />
      {editProfileSheet}
      <PairOrInviteModal
        serverId={serverId}
        visible={inviteFor !== null}
        targetAccount={inviteFor}
        onClose={handleCloseInvite}
      />
      {accessControl.sheets}
    </View>
  );
}
