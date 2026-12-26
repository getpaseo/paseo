import { useCallback, useMemo, useState } from "react";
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
import { SignInStatusAlert } from "@/devices/access/sign-in-status-alert";
import { TailscaleSection } from "@/devices/ways-to-connect";
import { useRetainedValue } from "@/hooks/use-retained-value";
import { useHostName } from "@/devices/use-host-name";
import { settingsStyles } from "@/styles/settings";
import {
  OtherConnectionsSection,
  SharedAccessSection,
  YourAccountSection,
  type AccountsSectionActions,
} from "./accounts-sections";
import type { InviteTargetAccount } from "./invite-form-model";
import { buildDevicesScreenModel, type DevicesScreenModel } from "./model";
import { PairOrInviteModal } from "./pair-or-invite-modal";
import { AccessControlSwitchRow, RelayInvitesCallout } from "./access-control-rows";
import type { AccessControlChange, AccessControlEffects } from "./access-control-effects";
import { AccessControlSheet } from "./access-control-sheet";
import type { SheetOutcome } from "./change-lock";
import type { SignOutEffects } from "./sign-out-effects";
import { SignOutSheet } from "./sign-out-sheet";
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
    connections: data.connections,
    deviceKey,
    currentCredentialId: data.serverInfo?.currentCredentialId,
    isLocalCredential: data.serverInfo?.localCredentialAuth === true,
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

/** What a change does on this host, or null while the host does not offer it. */
function effectsOf(
  change: AccessControlChange,
  model: DevicesScreenModel | null,
): AccessControlEffects | null {
  switch (change) {
    case "turn_on":
      return model?.mode === "owner_open" ? model.turnOn : null;
    case "turn_off":
      return model?.mode === "owner_protected" ? model.turnOff : null;
    case "require_relay_invites":
      return model?.mode === "owner_open" ? model.requireRelayInvites : null;
  }
}

/** The controls that change who may connect, and the sheet that confirms each change. */
function useAccessControl(input: {
  serverId: string;
  model: DevicesScreenModel | null;
  actions: AccessActions;
}) {
  const { serverId, model, actions } = input;
  const hostName = useHostName(serverId);
  const [confirming, setConfirming] = useState<AccessControlChange | null>(null);
  const close = useCallback(() => setConfirming(null), []);
  const requestTurnOn = useCallback(() => setConfirming("turn_on"), []);
  const requestTurnOff = useCallback(() => setConfirming("turn_off"), []);
  const requestRelayInvites = useCallback(() => setConfirming("require_relay_invites"), []);

  const switchRow = (owner: OwnerModel) => (
    <AccessControlSwitchRow
      setting={owner.hostAccess.accessControl}
      onRequestEnable={requestTurnOn}
      onRequestDisable={requestTurnOff}
    />
  );
  const relayCallout = (owner: OwnerModel) =>
    effectsOf("require_relay_invites", owner) ? (
      <RelayInvitesCallout onRequest={requestRelayInvites} />
    ) : null;

  const effects = confirming && effectsOf(confirming, model);
  // A change made elsewhere can withdraw what a confirmation offers. That closes it for good, so
  // it does not reopen by itself when the host offers the same change again.
  if (confirming && !effects) {
    setConfirming(null);
  }
  const confirm: Record<AccessControlChange, () => Promise<SheetOutcome>> = {
    turn_on: actions.enableAccessControl,
    turn_off: actions.disableAccessControl,
    require_relay_invites: actions.requireRelayInvites,
  };
  const sheet =
    confirming && effects ? (
      <AccessControlSheet
        key={confirming}
        change={confirming}
        hostName={hostName}
        effects={effects}
        onConfirm={confirm[confirming]}
        onClose={close}
      />
    ) : null;
  return { switchRow, relayCallout, sheet };
}

/** Whom a sheet signs out: one device, or a person with all their devices. */
interface SignOutTarget {
  kind: "device" | "person";
  id: string;
}

/** The name and effects of a target, or null while signing it out is not offered. */
function findSignOut(
  { kind, id }: SignOutTarget,
  model: DevicesScreenModel | null,
): { name: string; effects: SignOutEffects } | null {
  if (model === null || model.mode === "legacy") return null;
  const shared = model.mode === "collaborator" ? [] : model.sharedAccounts;
  if (kind === "person") {
    const account = shared.find((entry) => entry.id === id);
    return account?.removal ? { name: account.label, effects: account.removal } : null;
  }
  const device = [...(model.yourAccount ? [model.yourAccount] : []), ...shared]
    .flatMap((account) => account.devices)
    .find((entry) => entry.credentialId === id);
  return device?.signOut ? { name: device.label, effects: device.signOut } : null;
}

/** What the rows of people and devices can do, and the sheet that confirms signing one out. */
function useSignOut(input: {
  serverId: string;
  model: DevicesScreenModel | null;
  actions: AccessActions;
  nowMs: number;
}) {
  const { serverId, model, actions, nowMs } = input;
  const hostName = useHostName(serverId);
  const [target, setTarget] = useState<SignOutTarget | null>(null);
  const close = useCallback(() => setTarget(null), []);
  const { revokeInvitation, signOutDevice, removeAccount } = actions;
  const rowActions = useMemo<AccountsSectionActions>(
    () => ({
      requestSignOut: (device) => setTarget({ kind: "device", id: device.credentialId }),
      requestRemoval: (account) => setTarget({ kind: "person", id: account.id }),
      revokeInvitation,
    }),
    [revokeInvitation],
  );
  const confirm = useCallback(async (): Promise<SheetOutcome> => {
    if (!target) return { status: "done" };
    return target.kind === "device" ? signOutDevice(target.id) : removeAccount(target.id);
  }, [removeAccount, signOutDevice, target]);

  const found = target && findSignOut(target, model);
  // The device or person can go while the sheet is open, which leaves nothing to confirm.
  if (target && !found) {
    setTarget(null);
  }
  const sheet =
    target && found ? (
      <SignOutSheet
        key={target.id}
        target={target.kind}
        name={found.name}
        hostName={hostName}
        effects={found.effects}
        nowMs={nowMs}
        onConfirm={confirm}
        onClose={close}
      />
    ) : null;
  return { rowActions, sheet };
}

/**
 * The Devices screen of a host with accounts: who may connect, which accounts and devices exist,
 * and the switches that change it. A host without accounts keeps the screen it always had.
 */
export function AccountsDevicesView({ data }: { data: DevicesData }) {
  const { serverId } = data;
  const access = useDaemonAccess(serverId, data.isOnline && data.daemonAccounts);
  const actions = useAccessActions(access);
  // A directory that just arrived is newer than the minute tick, so a fresh invite reads its full
  // time instead of a minute less.
  const nowMs = freshestNowMs(data.nowMs, access.state);
  const model = buildModel(data, access, nowMs);
  // A host that stops answering withdraws nothing. An open sheet goes by what the host last said,
  // and sits beside the page, which changes with the connection, to say how its change ended.
  const confirmable = useRetainedValue(model, data.isOnline && model !== null);
  const accessControl = useAccessControl({ serverId, model: confirmable, actions });
  const signOut = useSignOut({ serverId, model: confirmable, actions, nowMs });
  return (
    <>
      <DevicesPage
        data={data}
        accessState={access.state}
        model={model}
        nowMs={nowMs}
        accessControl={accessControl}
        rowActions={signOut.rowActions}
      />
      {accessControl.sheet}
      {signOut.sheet}
    </>
  );
}

function DevicesPage({
  data,
  accessState,
  model,
  nowMs,
  accessControl,
  rowActions,
}: {
  data: DevicesData;
  accessState: DaemonAccess["state"];
  model: DevicesScreenModel | null;
  nowMs: number;
  accessControl: Pick<ReturnType<typeof useAccessControl>, "switchRow" | "relayCallout">;
  rowActions: AccountsSectionActions;
}) {
  const { serverId, serverInfo } = data;
  const [inviteFor, setInviteFor] = useState<InviteTargetAccount | null>(null);
  const handleCloseInvite = useCallback(() => setInviteFor(null), []);
  const { editProfile, editProfileSheet } = useEditProfile(serverId, model);

  if (!data.isOnline || model?.mode === "legacy") {
    return <LegacyDevicesView data={data} />;
  }
  if (model === null) {
    return (
      <View>
        <AccessLoadRow state={accessState} />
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
          actions={rowActions}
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
        connections={data.connections}
        accessControl={accessControl.switchRow(model)}
        callout={accessControl.relayCallout(model)}
      />
      {model.yourAccount ? (
        <YourAccountSection
          serverId={serverId}
          account={model.yourAccount}
          nowMs={nowMs}
          actions={rowActions}
          onEditProfile={editProfile}
        />
      ) : null}
      <SharedAccessSection
        serverId={serverId}
        accounts={model.sharedAccounts}
        invitations={model.sharedInvitations}
        nowMs={nowMs}
        actions={rowActions}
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
    </View>
  );
}
