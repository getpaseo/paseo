import { useCallback, useMemo } from "react";
import { View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import {
  SettingsAction,
  SettingsRow,
  SettingsRowChildren,
  SettingsSwitch,
} from "@/components/settings";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/contexts/toast-context";
import { useHostRuntimeClient, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { confirmDialog } from "@/utils/confirm-dialog";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import { RefreshButton } from "./refresh-button";
import { describeTailscale } from "./tailscale-hint";
import { resolveTailscaleControlState } from "./tailscale-state";
import { UPDATES_DOCS_URL } from "./updates-docs";
import { useChangeHostStatus, useLiveHostStatus, type HostStatus } from "./use-host-status";

const TAILSCALE_DOWNLOAD_URL = "https://tailscale.com/download";
// A product name, the same in every language.
export const TAILSCALE_NAME = "Tailscale";

function selectTailscale({ tailscale }: HostStatus) {
  if (!tailscale) throw new Error("Host did not report Tailscale status");
  return tailscale;
}

/**
 * Turns Tailscale on or off for a host and shows the address a phone on the tailnet adds. Renders
 * as a row inside a `SettingsCard`; when Tailscale is on, the address is a nested row under it.
 */
export function TailscaleRow({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const connection = useHostRuntimeSnapshot(serverId)?.connectionStatus;
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo);
  const updateLinks = useMemo(
    () => [{ href: UPDATES_DOCS_URL, label: t("devices.updateDocs") }],
    [t],
  );
  // COMPAT(tailscale): added in v0.16.0, remove after 2027-05-25 once daemon floor >= v0.16.0.
  if (serverInfo && serverInfo.features?.tailscale !== true) {
    return (
      <SettingsSwitch
        label={TAILSCALE_NAME}
        hint={t("devices.tailscale.update")}
        links={updateLinks}
        value={false}
        disabled
      />
    );
  }
  if (serverInfo) {
    return (
      <TailscaleControl serverId={serverId} isOnline={Boolean(client && connection === "online")} />
    );
  }
  // Without the host the row shows no value: the switch's space stays empty.
  const lost = connection === "offline" || connection === "error";
  return (
    <SettingsSwitch
      label={TAILSCALE_NAME}
      hint={t(lost ? "workspace.terminal.hostDisconnected" : "devices.tailscale.hint")}
      value={null}
    />
  );
}

function TailscaleControl({ serverId, isOnline }: { serverId: string; isOnline: boolean }) {
  const { t } = useTranslation();
  const tailscale = useTailscale(serverId, isOnline);
  const { status } = tailscale;
  const installLinks = useMemo(
    () => [{ href: TAILSCALE_DOWNLOAD_URL, label: t("devices.tailscale.install") }],
    [t],
  );
  const refreshButton = tailscale.showRefresh ? (
    <RefreshButton
      onPress={tailscale.refresh}
      refreshing={tailscale.refreshing}
      disabled={tailscale.refreshDisabled}
      testID="devices-tailscale-refresh"
    />
  ) : null;
  const switchControl = tailscale.showSwitch ? (
    <Switch
      value={tailscale.value}
      onValueChange={tailscale.setEnabled}
      disabled={tailscale.switchDisabled}
      accessibilityLabel={TAILSCALE_NAME}
    />
  ) : null;

  return (
    <>
      <SettingsRow
        label={TAILSCALE_NAME}
        hint={status ? describeTailscale(status, t) : t("devices.tailscale.hint")}
        links={tailscale.showInstallLink ? installLinks : undefined}
        error={tailscale.error}
      >
        {refreshButton && switchControl ? (
          <View style={styles.controls}>
            {refreshButton}
            {switchControl}
          </View>
        ) : (
          (refreshButton ?? switchControl)
        )}
      </SettingsRow>
      {tailscale.address ? <TailscaleAddress address={tailscale.address} /> : null}
    </>
  );
}

function TailscaleAddress({ address }: { address: string }) {
  const { t } = useTranslation();
  const toast = useToast();
  const copy = useCallback(() => {
    void copyToClipboard(address)
      .then(() => toast.copied())
      .catch(() => toast.error(t("common.errors.error")));
  }, [address, t, toast]);
  return (
    <SettingsRowChildren>
      <SettingsAction
        label={address}
        hint={t("devices.tailscale.address")}
        actionLabel={t("common.actions.copy")}
        onPress={copy}
        testID="devices-tailscale-address"
      />
    </SettingsRowChildren>
  );
}

interface TailscaleChange {
  enabled: boolean;
  confirmed: boolean;
}

/**
 * The host's Tailscale state and the one way to change it. While a change is in flight the switch
 * already shows where it is going, so a tap answers at once; the host's answer then settles it.
 * Turning Tailscale off over the connection it would cut asks first, and nothing changes on screen
 * until the user confirms.
 */
function useTailscale(serverId: string, isOnline: boolean) {
  const { t } = useTranslation();
  const changeHostStatus = useChangeHostStatus(serverId);
  const { query, refresh: refreshMutation } = useLiveHostStatus({
    serverId,
    select: selectTailscale,
  });

  const change = useMutation({
    mutationFn: ({ enabled, confirmed }: TailscaleChange) =>
      changeHostStatus(
        (client) => client.setTailscaleEnabled(enabled, confirmed),
        ({ tailscale }) => ({ tailscale }),
      ),
  });

  const status = query.data;
  const control = resolveTailscaleControlState({
    status,
    statusUpdatedAt: query.dataUpdatedAt,
    statusError: query.isError,
    changePending: change.isPending,
    changePendingEnabled: change.variables?.enabled,
    changeError: change.isError,
    changeErrorEnabled: change.variables?.enabled,
    refreshPending: refreshMutation.isPending,
    refreshError: refreshMutation.isError,
    refreshSubmittedAt: refreshMutation.submittedAt,
  });

  const { mutate, reset: resetChange } = change;
  const { mutate: runRefresh, reset: resetRefresh } = refreshMutation;
  const confirmTurnOff = useCallback(
    () =>
      confirmDialog({
        title: t("devices.tailscale.confirmTitle"),
        message: t("devices.tailscale.confirmMessage"),
        confirmLabel: t("devices.tailscale.confirmAction"),
        cancelLabel: t("common.actions.cancel"),
        destructive: true,
      }),
    [t],
  );
  const turnOffConfirmed = useCallback(async () => {
    if (await confirmTurnOff()) {
      resetRefresh();
      mutate({ enabled: false, confirmed: true });
    }
  }, [confirmTurnOff, mutate, resetRefresh]);
  const disconnects = status?.disconnectsCurrentConnection === true;
  const setEnabled = useCallback(
    (enabled: boolean) => {
      if (!enabled && disconnects) {
        void turnOffConfirmed();
        return;
      }
      resetRefresh();
      mutate(
        { enabled, confirmed: false },
        {
          // The status was stale: the host would cut this connection after all. Its answer has
          // already put the row back to on, so the question is asked over what is true.
          onSuccess: (result) => {
            if (result.confirmationRequired) void turnOffConfirmed();
          },
        },
      );
    },
    [disconnects, mutate, resetRefresh, turnOffConfirmed],
  );
  const refresh = useCallback(() => {
    resetChange();
    runRefresh();
  }, [resetChange, runRefresh]);

  const switchDisabled = !isOnline || control.switchDisabled;
  const refreshDisabled = !isOnline || control.refreshDisabled;

  return {
    status,
    value: control.value,
    showSwitch: control.showSwitch,
    switchDisabled,
    showRefresh: control.showRefresh,
    refreshing: control.refreshing,
    refreshDisabled,
    showInstallLink: control.showInstallLink,
    error: control.errorKey ? t(control.errorKey) : undefined,
    // A tap is ignored until the host answers the one before it.
    setEnabled: switchDisabled ? undefined : setEnabled,
    refresh: refreshDisabled ? undefined : refresh,
    address: control.address,
  };
}

const styles = StyleSheet.create((theme) => ({
  controls: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
}));
