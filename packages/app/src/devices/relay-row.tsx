import { useCallback, useMemo } from "react";
import Settings from "lucide-react-native/icons/settings";
import { View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { SettingsIconButton, SettingsRow } from "@/components/settings";
import { Switch } from "@/components/ui/switch";
import { useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { LiveClients } from "./live-clients";
import { RefreshButton } from "./refresh-button";
import { describeRelay } from "./relay-hint";
import { resolveRelayControlState, type RelayControlError } from "./relay-state";
import { disconnectsAnyone, relayDisconnects } from "./relay-disconnects";
import { UPDATES_DOCS_URL } from "./updates-docs";
import { useLiveRelayStatus, useRelayStatus, useSetRelayConfig } from "./use-relay-status";

export interface RelayRowProps {
  serverId: string;
  /** Every connection, for telling whether turning Relay off cuts anyone off. */
  connections: LiveClients;
  /** Turning Relay off would disconnect someone, so the owner of the page asks first. */
  onConfirmTurnOff: () => void;
  /** Shows which relay the host uses and lets the user change it. */
  onOpenServer: () => void;
}

/** Turns Relay on or off for a host and shows how its connection is doing. A row in a `SettingsCard`. */
export function RelayRow(props: RelayRowProps) {
  const { t } = useTranslation();
  const { serverId } = props;
  const connection = useHostRuntimeSnapshot(serverId)?.connectionStatus;
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo);
  if (!serverInfo) {
    // Without the host the row shows no value: the switch's space stays empty.
    const lost = connection === "offline" || connection === "error";
    return (
      <SettingsRow
        label={t("devices.relay.title")}
        hint={lost ? t("workspace.terminal.hostDisconnected") : undefined}
        hintStatus={lost ? undefined : "pending"}
      >
        <UnavailableRelayControls value={null} />
      </SettingsRow>
    );
  }
  // COMPAT(relayControls): added in v0.23.0, remove gate after 2027-06-27.
  if (serverInfo.features?.relayControls !== true) {
    return <RelayUpdateRequired serverId={serverId} />;
  }
  return <RelayControl {...props} isOnline={connection === "online"} />;
}

/** An older host says whether Relay is on, and cannot change it while it runs. */
function RelayUpdateRequired({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const { data: status } = useRelayStatus(serverId, true);
  const links = useMemo(() => [{ href: UPDATES_DOCS_URL, label: t("devices.updateDocs") }], [t]);
  return (
    <SettingsRow label={t("devices.relay.title")} hint={t("devices.relay.update")} links={links}>
      <UnavailableRelayControls value={status?.enabled ?? null} />
    </SettingsRow>
  );
}

/** The row's controls while the host cannot be changed from here. */
function UnavailableRelayControls({ value }: { value: boolean | null }) {
  const { t } = useTranslation();
  return (
    <View style={styles.controls}>
      <RelayServerButton onPress={null} />
      <Switch value={value} disabled accessibilityLabel={t("devices.relay.title")} />
    </View>
  );
}

/** `onPress` is null while there is no relay to show. */
function RelayServerButton({ onPress }: { onPress: (() => void) | null }) {
  const { t } = useTranslation();
  return (
    <SettingsIconButton
      icon={Settings}
      label={t("devices.relay.server.title")}
      placement="beforeControl"
      {...(onPress ? { onPress } : { disabled: true })}
      testID="devices-relay-server"
    />
  );
}

function RelayControl({
  serverId,
  connections,
  onConfirmTurnOff,
  onOpenServer,
  isOnline,
}: RelayRowProps & { isOnline: boolean }) {
  const { t } = useTranslation();
  const { control, setEnabled, refresh } = useRelayControl({
    serverId,
    connections,
    onConfirmTurnOff,
  });
  const { shown } = control;
  const hint = shown ? describeRelay(shown, t) : null;
  // A failed first read has its own line, so nothing is still loading.
  const missingHintStatus = control.error ? undefined : "pending";
  const switchDisabled = !isOnline || control.switchDisabled;
  const refreshDisabled = !isOnline || control.refreshDisabled;

  return (
    <SettingsRow
      label={t("devices.relay.title")}
      hint={hint?.text}
      hintStatus={hint ? hint.status : missingHintStatus}
      error={control.error ? relayErrorText(control.error, t) : undefined}
      errorTestID="devices-relay-error"
      testID="devices-relay-row"
    >
      <View style={styles.controls}>
        {control.showRefresh ? (
          <RefreshButton
            onPress={refreshDisabled ? undefined : refresh}
            refreshing={control.refreshing}
            disabled={refreshDisabled}
            testID="devices-relay-refresh"
          />
        ) : null}
        <RelayServerButton onPress={isOnline && shown ? onOpenServer : null} />
        {control.showSwitch ? (
          <Switch
            value={control.value}
            onValueChange={switchDisabled ? undefined : setEnabled}
            disabled={switchDisabled}
            accessibilityLabel={t("devices.relay.title")}
          />
        ) : null}
      </View>
    </SettingsRow>
  );
}

function relayErrorText(
  error: RelayControlError,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (error.kind === "relay") return error.reason;
  return error.reason ? `${t(error.key)}: ${error.reason}` : t(error.key);
}

/**
 * The host's Relay state and the way to change it. While a change is in flight the row already
 * shows where it is going, so a tap answers at once; the host's answer then settles it. Turning
 * Relay off changes nothing here when it would cut someone off: `onConfirmTurnOff` asks.
 */
function useRelayControl({
  serverId,
  connections,
  onConfirmTurnOff,
}: Omit<RelayRowProps, "onOpenServer">) {
  const { query, refresh: refreshStatus } = useLiveRelayStatus(serverId);
  const change = useMutation({ mutationFn: useSetRelayConfig(serverId) });
  const status = query.data;
  const control = resolveRelayControlState({
    status,
    statusUpdatedAt: query.dataUpdatedAt,
    statusError: query.isError,
    changePending: change.isPending,
    changeEnabled: change.variables?.enabled,
    changeError: change.error,
    refreshPending: refreshStatus.isPending,
    refreshError: refreshStatus.isError,
    refreshSubmittedAt: refreshStatus.submittedAt,
  });

  const { mutate, reset: resetChange } = change;
  const { mutate: runRefresh, reset: resetRefresh } = refreshStatus;
  const setEnabled = useCallback(
    (enabled: boolean) => {
      resetRefresh();
      if (!enabled && status && disconnectsAnyone(relayDisconnects(status, connections))) {
        resetChange();
        onConfirmTurnOff();
        return;
      }
      mutate(
        { enabled, confirmed: false },
        {
          // Someone connected over Relay since the last status. Nothing changed, and the host's
          // answer has already put the row back to on.
          onSuccess: (result) => {
            if (result.confirmationRequired) onConfirmTurnOff();
          },
        },
      );
    },
    [connections, mutate, onConfirmTurnOff, resetChange, resetRefresh, status],
  );
  const refresh = useCallback(() => {
    resetChange();
    runRefresh();
  }, [resetChange, runRefresh]);

  return { control, setEnabled, refresh };
}

const styles = StyleSheet.create((theme) => ({
  controls: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
}));
