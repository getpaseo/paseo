import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { startDesktopDaemon, stopDesktopDaemon } from "@/desktop/daemon/desktop-daemon";
import { useDaemonStatus } from "@/desktop/hooks/use-daemon-status";
import { useDesktopSettings } from "@/desktop/settings/desktop-settings";
import { useIsLocalDaemon } from "@/hooks/use-is-local-daemon";
import { useHostMutations, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { HostProfile } from "@/types/host-connection";

const FLEX_1_STYLE = { flex: 1 };

interface HostRemoval {
  isLocalDaemon: boolean;
  /** It also tries to revoke the credential this device is signed in with. */
  revokesAccess: boolean;
  stopsOwnedDaemon: boolean;
  /** The user reads it as leaving someone else's host. */
  leaves: boolean;
}

/**
 * What removing a host does, and whether the user is being asked about it. From the moment they are
 * asked the answer holds still: removing drops the connection it is read from.
 */
export function useHostRemoval(serverId: string) {
  const isLocalDaemon = useIsLocalDaemon(serverId);
  const { data: daemonStatusData } = useDaemonStatus();
  const isOnline = useHostRuntimeSnapshot(serverId)?.connectionStatus === "online";
  const credentialId = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.currentCredentialId ?? null,
  );
  const revokesAccess = isOnline && credentialId !== null;
  const stopsOwnedDaemon = isLocalDaemon && daemonStatusData?.status?.ownedByDesktop === true;
  const current = useMemo<HostRemoval>(
    () => ({
      isLocalDaemon,
      revokesAccess,
      stopsOwnedDaemon,
      leaves: revokesAccess && !isLocalDaemon,
    }),
    [isLocalDaemon, revokesAccess, stopsOwnedDaemon],
  );
  const [asked, setAsked] = useState<HostRemoval | null>(null);
  const ask = useCallback(() => setAsked(current), [current]);
  const dismiss = useCallback(() => setAsked(null), []);
  return { removal: asked ?? current, isAsking: asked !== null, ask, dismiss };
}

/**
 * Confirms and performs removing a host from this device. Removing the desktop's own host also
 * stops the daemon it manages.
 */
export function RemoveHostSheet({
  host,
  removal,
  onClose,
  onRemoved,
}: {
  host: HostProfile;
  removal: HostRemoval;
  onClose: () => void;
  onRemoved?: () => void;
}) {
  const { t } = useTranslation();
  const { removeHost } = useHostMutations();
  const { updateSettings } = useDesktopSettings();
  const { data: daemonStatusData, setStatus } = useDaemonStatus();
  const [isRemoving, setIsRemoving] = useState(false);
  const { isLocalDaemon, revokesAccess, stopsOwnedDaemon, leaves } = removal;
  const daemonStatus = daemonStatusData?.status ?? null;

  const actionLabel = leaves
    ? t("settings.host.daemon.remove.leaveAction")
    : t("settings.host.connections.removeAction");

  const header = useMemo<SheetHeader>(() => {
    if (stopsOwnedDaemon) return { title: t("settings.host.daemon.remove.localConfirmTitle") };
    return {
      title: leaves
        ? t("settings.host.daemon.remove.leaveTitle")
        : t("settings.host.daemon.remove.title"),
    };
  }, [leaves, stopsOwnedDaemon, t]);

  let message = t("settings.host.daemon.remove.confirmMessage", { name: host.label });
  if (revokesAccess) {
    message = t("settings.host.daemon.remove.confirmRevokeMessage", { name: host.label });
  }
  if (stopsOwnedDaemon) message = t("settings.host.daemon.remove.localConfirmMessage");

  const handleClose = useCallback(() => {
    if (isRemoving) return;
    onClose();
  }, [isRemoving, onClose]);

  const rollbackLocalhostRemoval = useCallback(
    async (shouldRestartDaemon: boolean) => {
      await updateSettings({ daemon: { manageBuiltInDaemon: true } });
      if (!shouldRestartDaemon) return;
      setStatus(await startDesktopDaemon());
    },
    [setStatus, updateSettings],
  );

  const handleConfirmRemove = useCallback(() => {
    setIsRemoving(true);
    const remove = async () => {
      let didDisableDaemonManagement = false;
      let didStopDaemon = false;
      if (isLocalDaemon) {
        try {
          await updateSettings({ daemon: { manageBuiltInDaemon: false } });
          didDisableDaemonManagement = true;
          if (daemonStatus?.status === "running" && daemonStatus.ownedByDesktop) {
            setStatus(await stopDesktopDaemon("host_remove"));
            didStopDaemon = true;
          }
          await removeHost(host.serverId);
        } catch (error) {
          if (didDisableDaemonManagement) {
            try {
              await rollbackLocalhostRemoval(didStopDaemon);
            } catch (rollbackError) {
              console.error("[RemoveHost] Failed to roll back localhost removal", rollbackError);
            }
          }
          throw error;
        }
        return;
      }
      await removeHost(host.serverId);
    };
    void remove()
      .then(() => {
        onClose();
        onRemoved?.();
        return;
      })
      .catch((error) => {
        console.error("[RemoveHost] Failed to remove host", error);
        Alert.alert(
          t("settings.host.daemon.remove.errorTitle"),
          isLocalDaemon
            ? t("settings.host.daemon.remove.localErrorMessage")
            : t("settings.host.daemon.remove.errorMessage"),
        );
      })
      .finally(() => setIsRemoving(false));
  }, [
    daemonStatus,
    host.serverId,
    isLocalDaemon,
    onClose,
    onRemoved,
    removeHost,
    rollbackLocalhostRemoval,
    setStatus,
    t,
    updateSettings,
  ]);

  return (
    <AdaptiveModalSheet
      header={header}
      visible
      presentation="push"
      onClose={handleClose}
      testID="remove-host-confirm-modal"
    >
      <Text style={styles.message}>{message}</Text>
      <View style={styles.actions}>
        <Button variant="secondary" style={FLEX_1_STYLE} onPress={onClose} disabled={isRemoving}>
          {t("common.actions.cancel")}
        </Button>
        <Button
          variant="destructive"
          style={FLEX_1_STYLE}
          onPress={handleConfirmRemove}
          disabled={isRemoving}
          testID="remove-host-confirm"
        >
          {actionLabel}
        </Button>
      </View>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  message: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginTop: theme.spacing[4],
  },
}));
