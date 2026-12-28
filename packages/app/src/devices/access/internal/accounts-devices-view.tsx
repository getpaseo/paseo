import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { EditAccountSheet } from "@/accounts";
import { SettingsAddRow, SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { Alert } from "@/components/ui/alert";
import {
  ConnectedClientsSection,
  DevicesAccessSection,
  HostsSectionIfAny,
  LegacyDevicesView,
  type DevicesData,
} from "@/devices/connected-devices-view";
import { canManageDaemon } from "@/devices/can-manage-access";
import { SignInStatusAlert } from "@/devices/access/sign-in-status-alert";
import { ConnectivitySection } from "@/devices/ways-to-connect";
import { useRetainedValue } from "@/hooks/use-retained-value";
import { useHostName } from "@/devices/use-host-name";
import type { HostRuntimeConnectionStatus } from "@/runtime/host-runtime";
import { settingsStyles } from "@/styles/settings";
import {
  OtherConnectionsSection,
  SharedAccessSection,
  YourAccountSection,
  type AccountsSectionActions,
} from "./accounts-sections";
import type { InviteFlow, InviteTargetAccount } from "./invite-form-model";
import { buildDevicesScreenModel, type DevicesScreenModel } from "./model";
import { PairOrInviteModal } from "./pair-or-invite-modal";
import { AccessControlSwitchRow, RelayInvitesCallout } from "./access-control-rows";
import type { AccessControlChange, AccessControlEffects } from "./access-control-effects";
import { AccessControlSheet } from "./access-control-sheet";
import type { SheetOutcome } from "./change-lock";
import { useRelayServer } from "./relay-server-sheet";
import { useRelayTurnOff } from "./relay-turn-off-sheet";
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

function DevicesOfflineNotice() {
  const { t } = useTranslation();
  return (
    <View style={[settingsStyles.card, styles.emptyCard]} testID="devices-offline-notice">
      <Text style={styles.emptyText}>{t("devices.offline.unavailable")}</Text>
    </View>
  );
}

function OfflineConnectionBanner({
  connectionStatus,
}: {
  connectionStatus: HostRuntimeConnectionStatus;
}) {
  const { t } = useTranslation();
  const title =
    connectionStatus === "connecting"
      ? t("devices.offline.reconnecting")
      : t("devices.offline.hostOffline");
  return <Alert size="sm" variant="warning" title={title} testID="devices-offline-banner" />;
}

/** The sheet is mounted fresh for each open, so one edit never carries into the next. */
function useEditProfile(input: {
  serverId: string;
  model: DevicesScreenModel | null;
  liveModel: DevicesScreenModel | null;
  isOnline: boolean;
}) {
  const { serverId, model, liveModel, isOnline } = input;
  const account = model !== null && model.mode !== "legacy" ? model.yourAccount : null;
  const liveAccountId =
    liveModel !== null && liveModel.mode !== "legacy" ? (liveModel.yourAccount?.id ?? null) : null;
  const [editingAccountId, setEditingAccountId] = useState<string | null>(null);
  const editProfile = useCallback(() => {
    if (account) setEditingAccountId(account.id);
  }, [account]);
  const close = useCallback(() => setEditingAccountId(null), []);

  // Once the live connection answers, close if the signed-in account changed or disappeared so an
  // open draft never morphs into another account or reopens by itself later.
  const accountChanged =
    editingAccountId !== null &&
    liveModel !== null &&
    (liveModel.mode === "legacy" || liveAccountId !== editingAccountId);
  if (accountChanged) {
    setEditingAccountId(null);
  }

  const editingAccount =
    editingAccountId !== null && account?.id === editingAccountId ? account : null;
  const accountConfirmed =
    isOnline &&
    editingAccount !== null &&
    liveModel !== null &&
    liveAccountId === editingAccount.id;
  const editProfileSheet = editingAccount ? (
    <EditAccountSheet
      visible
      onClose={close}
      serverId={serverId}
      account={editingAccount}
      accountConfirmed={accountConfirmed}
    />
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
  /** Nobody connects over a relay that is off, so its callout has nothing to warn about. */
  relayIsOff: boolean;
}) {
  const { serverId, model, actions, relayIsOff } = input;
  const hostName = useHostName(serverId);
  const [confirming, setConfirming] = useState<AccessControlChange | null>(null);
  const close = useCallback(() => setConfirming(null), []);
  const requestTurnOn = useCallback(() => setConfirming("turn_on"), []);
  const requestTurnOff = useCallback(() => setConfirming("turn_off"), []);
  const requestRelayInvites = useCallback(() => setConfirming("require_relay_invites"), []);

  const switchRow = (owner: OwnerModel, disabled: boolean) => (
    <AccessControlSwitchRow
      setting={owner.hostAccess.accessControl}
      disabled={disabled}
      onRequestEnable={requestTurnOn}
      onRequestDisable={requestTurnOff}
    />
  );
  const relayCallout = (owner: OwnerModel, disabled: boolean) =>
    !relayIsOff && effectsOf("require_relay_invites", owner) ? (
      <RelayInvitesCallout disabled={disabled} onRequest={requestRelayInvites} />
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

function OwnerDevicesBody({
  data,
  model,
  nowMs,
  controlsDisabled,
  accessControl,
  signOutActions,
  showConnectivity,
  onConfirmRelayTurnOff,
  onOpenRelayServer,
  onEditProfile,
  onConnectAnotherDevice,
  onInviteSomeone,
  onConnectDeviceForAccount,
}: {
  data: DevicesData;
  model: OwnerModel;
  nowMs: number;
  controlsDisabled: boolean;
  accessControl: ReturnType<typeof useAccessControl>;
  signOutActions: AccountsSectionActions;
  showConnectivity: boolean;
  onConfirmRelayTurnOff: () => void;
  onOpenRelayServer: () => void;
  onEditProfile: () => void;
  onConnectAnotherDevice: () => void;
  onInviteSomeone: () => void;
  onConnectDeviceForAccount: (account: InviteTargetAccount) => void;
}) {
  const { t } = useTranslation();
  const { serverId, serverInfo } = data;
  return (
    <>
      <View style={settingsStyles.section}>
        <SignInStatusAlert status={model.hostAccess.signIn} />
      </View>
      <DevicesAccessSection
        serverId={serverId}
        disabled={controlsDisabled}
        serverInfo={serverInfo}
        connections={data.connections}
        accessControl={accessControl.switchRow(model, controlsDisabled)}
        callout={accessControl.relayCallout(model, controlsDisabled)}
      />
      {model.yourAccount ? (
        <YourAccountSection
          serverId={serverId}
          account={model.yourAccount}
          nowMs={nowMs}
          actions={signOutActions}
          disabled={controlsDisabled}
          onEditProfile={onEditProfile}
          onConnectAnotherDevice={onConnectAnotherDevice}
        />
      ) : null}
      <SharedAccessSection
        serverId={serverId}
        accounts={model.sharedAccounts}
        invitations={model.sharedInvitations}
        nowMs={nowMs}
        actions={signOutActions}
        disabled={controlsDisabled}
        onInviteSomeone={model.canInvitePeople ? onInviteSomeone : undefined}
        onAddDeviceForAccount={onConnectDeviceForAccount}
      />
      {model.otherConnections ? (
        <OtherConnectionsSection sessions={model.otherConnections} />
      ) : (
        <ConnectedClientsSection data={data}>
          {model.yourAccount ? null : (
            <SettingsAddRow
              label={t("devices.access.connectAnotherDevice")}
              onPress={onConnectAnotherDevice}
              disabled={controlsDisabled}
              testID="devices-connect-another-device"
            />
          )}
        </ConnectedClientsSection>
      )}
      {showConnectivity ? (
        <ConnectivitySection
          serverId={serverId}
          connections={data.connections}
          onConfirmTurnOff={onConfirmRelayTurnOff}
          onOpenServer={onOpenRelayServer}
        />
      ) : null}
      <HostsSectionIfAny data={data} />
    </>
  );
}

/**
 * The Devices screen of a host with accounts: who may connect, which accounts and devices exist,
 * and the switches that change it. A host without accounts keeps the screen it always had.
 * Once loaded, the screen stays mounted across disconnects and reconnects so no open sheet
 * disappears mid-action.
 */
export function AccountsDevicesView({
  data,
  renderConnectionAlert,
}: {
  data: DevicesData;
  renderConnectionAlert: (fallback?: ReactNode) => ReactNode;
}) {
  const { t } = useTranslation();
  const { serverId, serverInfo, isOnline, connectionStatus } = data;
  const access = useDaemonAccess(serverId, isOnline && data.daemonAccounts);
  const actions = useAccessActions(access);
  // A directory that just arrived is newer than the minute tick, so a fresh invite reads its full
  // time instead of a minute less.
  const nowMs = freshestNowMs(data.nowMs, access.state);
  const mayManageDaemon = canManageDaemon(serverInfo?.permissions);
  const relayTurnOff = useRelayTurnOff({
    serverId,
    connections: data.connections,
    enabled: mayManageDaemon,
  });
  const relayServer = useRelayServer({
    serverId,
    connections: data.connections,
    enabled: mayManageDaemon,
  });
  // Never treat an offline host with no handshake as a legacy host: wait until `serverInfo` arrives.
  // Also wait on accounts hosts for the first reads of the connected clients and of Relay, whose
  // callout goes away when it is off, so the page settles in one paint instead of shifting rows.
  const settled =
    !data.daemonAccounts || (data.clients.status !== "loading" && relayTurnOff.isSettled);
  const liveModel =
    isOnline && serverInfo !== null && settled ? buildModel(data, access, nowMs) : null;
  // Keep the last settled screen while the host is away or re-reading after a reconnect so every
  // sheet on this page stays mounted in one structure.
  const model = useRetainedValue(liveModel, liveModel !== null);

  const [inviteFlow, setInviteFlow] = useState<InviteFlow | null>(null);
  const handleCloseInvite = useCallback(() => setInviteFlow(null), []);
  const handleConnectAnotherDevice = useCallback(
    () => setInviteFlow({ kind: "connect_device", targetAccount: null }),
    [],
  );
  const handleConnectDeviceForAccount = useCallback(
    (account: InviteTargetAccount) =>
      setInviteFlow({ kind: "connect_device", targetAccount: account }),
    [],
  );
  const handleInviteSomeone = useCallback(() => setInviteFlow({ kind: "invite_someone" }), []);
  const { editProfile, editProfileSheet } = useEditProfile({
    serverId,
    model,
    liveModel,
    isOnline,
  });
  const accessControl = useAccessControl({
    serverId,
    model,
    actions,
    relayIsOff: relayTurnOff.relayIsOff,
  });
  const signOut = useSignOut({ serverId, model, actions, nowMs });

  if (model === null) {
    return (
      <View>
        {renderConnectionAlert()}
        {isOnline ? <AccessLoadRow state={access.state} /> : <DevicesOfflineNotice />}
      </View>
    );
  }

  const controlsDisabled = !isOnline || liveModel === null;

  const offlineFallback = !isOnline ? (
    <OfflineConnectionBanner connectionStatus={connectionStatus} />
  ) : undefined;
  const connectionAlert = renderConnectionAlert(offlineFallback);
  const accessErrorBanner =
    isOnline && access.state.status === "error" ? (
      <View style={settingsStyles.section}>
        <Alert
          size="sm"
          variant="error"
          title={t("devices.access.loadError")}
          description={access.state.message}
          testID="devices-access-error-banner"
        />
      </View>
    ) : null;

  let body: ReactNode;
  if (model.mode === "legacy") {
    body = <LegacyDevicesView data={data} disabled={controlsDisabled} />;
  } else if (model.mode === "collaborator") {
    body = (
      <>
        <YourAccountSection
          serverId={serverId}
          account={model.yourAccount}
          nowMs={nowMs}
          actions={signOut.rowActions}
          disabled={controlsDisabled}
          onEditProfile={editProfile}
        />
        {mayManageDaemon ? (
          <ConnectivitySection
            serverId={serverId}
            connections={data.connections}
            onConfirmTurnOff={relayTurnOff.request}
            onOpenServer={relayServer.open}
          />
        ) : null}
      </>
    );
  } else {
    body = (
      <OwnerDevicesBody
        data={data}
        model={model}
        nowMs={nowMs}
        controlsDisabled={controlsDisabled}
        accessControl={accessControl}
        signOutActions={signOut.rowActions}
        showConnectivity={mayManageDaemon}
        onConfirmRelayTurnOff={relayTurnOff.request}
        onOpenRelayServer={relayServer.open}
        onEditProfile={editProfile}
        onConnectAnotherDevice={handleConnectAnotherDevice}
        onInviteSomeone={handleInviteSomeone}
        onConnectDeviceForAccount={handleConnectDeviceForAccount}
      />
    );
  }

  return (
    <View>
      {connectionAlert}
      {accessErrorBanner}
      {body}
      {editProfileSheet}
      <PairOrInviteModal serverId={serverId} flow={inviteFlow} onClose={handleCloseInvite} />
      {accessControl.sheet}
      {signOut.sheet}
      {relayTurnOff.sheet}
      {relayServer.sheet}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  emptyCard: {
    padding: theme.spacing[4],
    alignItems: "center",
  },
  emptyText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));
