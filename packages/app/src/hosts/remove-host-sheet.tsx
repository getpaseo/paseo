import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { startDesktopDaemon, stopDesktopDaemon } from "@/desktop/daemon/desktop-daemon";
import { useDaemonStatus } from "@/desktop/hooks/use-daemon-status";
import { useDesktopSettings } from "@/desktop/settings/desktop-settings";
import { useLocalDaemonServerIdState } from "@/hooks/use-is-local-daemon";
import { removeHostFromDevice } from "@/hosts/remove-host";
import { useHostMutations, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { HostProfile } from "@/types/host-connection";

const FLEX_1_STYLE = { flex: 1 };

interface HostRemovalFacts {
  isLocalDaemon: boolean;
  /** It also tries to revoke the credential this device is signed in with. */
  revokesAccess: boolean;
  stopsOwnedDaemon: boolean;
  /** The user reads it as leaving someone else's host. */
  leaves: boolean;
}

interface HostRemoval extends HostRemovalFacts {
  /** False while the desktop cannot say which host is its own, as removing that one does more. */
  canAsk: boolean;
  isAsking: boolean;
  isRemoving: boolean;
  ask(): void;
  dismiss(): void;
  confirm(): void;
}

/**
 * Removing one host: what it does, whether the user is being asked, and doing it. From the moment
 * they are asked the facts hold still, because removing drops the connection they are read from.
 */
export function useHostRemoval(serverId: string, onRemoved?: () => void): HostRemoval {
  const { t } = useTranslation();
  const { removeHost } = useHostMutations();
  const { updateSettings } = useDesktopSettings();
  const { data: daemonStatusData, setStatus } = useDaemonStatus();
  const daemonStatus = daemonStatusData?.status ?? null;
  const localDaemon = useLocalDaemonServerIdState();
  const canAsk = localDaemon.status === "resolved";
  const isLocalDaemon =
    localDaemon.status === "resolved" && localDaemon.serverId === serverId.trim();
  const isOnline = useHostRuntimeSnapshot(serverId)?.connectionStatus === "online";
  const credentialId = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.currentCredentialId ?? null,
  );
  const revokesAccess = isOnline && credentialId !== null;
  const stopsOwnedDaemon = isLocalDaemon && daemonStatus?.ownedByDesktop === true;
  const current = useMemo<HostRemovalFacts>(
    () => ({
      isLocalDaemon,
      revokesAccess,
      stopsOwnedDaemon,
      leaves: revokesAccess && !isLocalDaemon,
    }),
    [isLocalDaemon, revokesAccess, stopsOwnedDaemon],
  );
  const [asked, setAsked] = useState<HostRemovalFacts | null>(null);
  const [isRemoving, setIsRemoving] = useState(false);
  // A second tap can land before the disabled button has rendered.
  const removingRef = useRef(false);
  const facts = asked ?? current;

  const ask = useCallback(() => {
    if (canAsk) setAsked(current);
  }, [canAsk, current]);
  const dismiss = useCallback(() => {
    if (isRemoving) return;
    setAsked(null);
  }, [isRemoving]);

  const confirm = useCallback(() => {
    if (removingRef.current) return;
    removingRef.current = true;
    setIsRemoving(true);
    const host = {
      serverId,
      isLocalDaemon: facts.isLocalDaemon,
      runsOwnedDaemon: daemonStatus?.status === "running" && daemonStatus.ownedByDesktop,
    };
    void removeHostFromDevice(host, {
      removeHost,
      setDaemonManagement: (enabled) =>
        updateSettings({ daemon: { manageBuiltInDaemon: enabled } }),
      startDaemon: async () => setStatus(await startDesktopDaemon()),
      stopDaemon: async () => setStatus(await stopDesktopDaemon("host_remove")),
    })
      .then(() => {
        setAsked(null);
        onRemoved?.();
        return;
      })
      .catch((error) => {
        console.error("[RemoveHost] Failed to remove host", error);
        Alert.alert(
          t("settings.host.daemon.remove.errorTitle"),
          facts.isLocalDaemon
            ? t("settings.host.daemon.remove.localErrorMessage")
            : t("settings.host.daemon.remove.errorMessage"),
        );
      })
      .finally(() => {
        removingRef.current = false;
        setIsRemoving(false);
      });
  }, [
    daemonStatus,
    facts.isLocalDaemon,
    onRemoved,
    removeHost,
    serverId,
    setStatus,
    t,
    updateSettings,
  ]);

  return { ...facts, canAsk, isAsking: asked !== null, isRemoving, ask, dismiss, confirm };
}

/** Asks the user to confirm a removal, once they have asked for it. */
export function RemoveHostSheet({ host, removal }: { host: HostProfile; removal: HostRemoval }) {
  const { t } = useTranslation();
  const { isAsking, isRemoving, revokesAccess, stopsOwnedDaemon, leaves, dismiss, confirm } =
    removal;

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

  if (!isAsking) return null;

  let message = t("settings.host.daemon.remove.confirmMessage", { name: host.label });
  if (revokesAccess) {
    message = t("settings.host.daemon.remove.confirmRevokeMessage", { name: host.label });
  }
  if (stopsOwnedDaemon) message = t("settings.host.daemon.remove.localConfirmMessage");

  return (
    <AdaptiveModalSheet
      header={header}
      visible
      presentation="push"
      onClose={dismiss}
      testID="remove-host-confirm-modal"
    >
      <Text style={styles.message}>{message}</Text>
      <View style={styles.actions}>
        <Button variant="secondary" style={FLEX_1_STYLE} onPress={dismiss} disabled={isRemoving}>
          {t("common.actions.cancel")}
        </Button>
        <Button
          variant="destructive"
          style={FLEX_1_STYLE}
          onPress={confirm}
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
