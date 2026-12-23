import { useCallback, useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { useTranslation } from "react-i18next";
import { Alert, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useStore } from "zustand";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { useIsCompactFormFactor } from "@/constants/layout";
import { recordDesktopDaemonStatus } from "@/desktop/daemon/daemon-status-query";
import { startDesktopDaemon, stopDesktopDaemon } from "@/desktop/daemon/desktop-daemon";
import { useDesktopSettings } from "@/desktop/settings/desktop-settings";
import { useLocalDaemonServerIdState } from "@/hooks/use-is-local-daemon";
import {
  askHostRemoval,
  createHostRemovalPrompt,
  decideHostRemoval,
  type HostRemovalDecision,
} from "@/hosts/remove-host";
import { useHostMutations, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { buildSettingsSectionRoute } from "@/utils/host-routes";

const FLEX_1_STYLE = { flex: 1 };

interface HostRemoval extends Omit<HostRemovalDecision, "plan"> {
  /** The host's name, as it was when the user was asked. */
  hostLabel: string;
  /** False while the desktop cannot say what removing this host would do. */
  canAsk: boolean;
  isAsking: boolean;
  isRemoving: boolean;
  ask(): void;
  dismiss(): void;
  confirm(): void;
}

interface UseHostRemovalOptions {
  onRemoved?: () => void;
  /** Read the desktop's daemon again first, for a surface that can remove the desktop's own host. */
  readAgain?: boolean;
}

/**
 * Removing one host: what it does, whether the user is being asked, and doing it. From the moment
 * they are asked the facts hold still, because removing drops the connection they are read from.
 */
export function useHostRemoval(
  host: { serverId: string; label: string },
  { onRemoved, readAgain }: UseHostRemovalOptions = {},
): HostRemoval {
  const { t } = useTranslation();
  const { removeHost } = useHostMutations();
  const { updateSettings } = useDesktopSettings();
  const queryClient = useQueryClient();
  const serverId = host.serverId.trim();
  const localDaemon = useLocalDaemonServerIdState({ readAgain });
  const isOnline = useHostRuntimeSnapshot(serverId)?.connectionStatus === "online";
  const credentialId = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.currentCredentialId ?? null,
  );
  const decision = decideHostRemoval({ serverId, localDaemon, isOnline, credentialId });
  const [prompt] = useState(createHostRemovalPrompt);
  const { asked, isRemoving } = useStore(prompt.store);
  // A question about another host is not this one's, and is withdrawn unless it is being done.
  const question = asked?.plan.serverId === serverId ? asked : null;
  useEffect(() => () => prompt.dismiss(), [prompt, serverId]);

  const ask = () => prompt.ask(askHostRemoval(decision, host.label));
  const confirm = useCallback(() => {
    if (!question) return;
    void prompt
      .confirm({
        removeHost,
        setDaemonManagement: (enabled) =>
          updateSettings({ daemon: { manageBuiltInDaemon: enabled } }),
        startDaemon: async () => recordDesktopDaemonStatus(queryClient, await startDesktopDaemon()),
        stopDaemon: async () =>
          recordDesktopDaemonStatus(queryClient, await stopDesktopDaemon("host_remove")),
      })
      .then((removed) => {
        if (removed) onRemoved?.();
        return;
      })
      .catch((error) => {
        console.error("[RemoveHost] Failed to remove host", error);
        Alert.alert(
          t("settings.host.daemon.remove.errorTitle"),
          question.plan.isLocalDaemon
            ? t("settings.host.daemon.remove.localErrorMessage")
            : t("settings.host.daemon.remove.errorMessage"),
        );
      });
  }, [onRemoved, prompt, queryClient, question, removeHost, t, updateSettings]);

  return {
    hostLabel: question?.hostLabel ?? host.label,
    isLocalDaemon: question?.plan.isLocalDaemon ?? decision.isLocalDaemon,
    stopsOwnedDaemon: question?.plan.stopsOwnedDaemon ?? decision.stopsOwnedDaemon,
    revokesAccess: question?.revokesAccess ?? decision.revokesAccess,
    leaves: question?.leaves ?? decision.leaves,
    // An open question stays on screen whatever the desktop reads next.
    canOfferInRefusal: question !== null || decision.canOfferInRefusal,
    canAsk: decision.plan !== null,
    isAsking: question !== null,
    isRemoving,
    ask,
    dismiss: prompt.dismiss,
    confirm,
  };
}

/** Leaves the settings pages of a removed host, which have nothing left to show. */
export function useShowHostsAfterRemoval(): () => void {
  const router = useRouter();
  const isCompact = useIsCompactFormFactor();
  return useCallback(() => {
    const hosts = buildSettingsSectionRoute("hosts");
    if (isCompact) router.dismissTo(hosts);
    else router.replace(hosts);
  }, [isCompact, router]);
}

/** Asks the user to confirm a removal, once they have asked for it. */
export function RemoveHostSheet({ removal }: { removal: HostRemoval }) {
  const { t } = useTranslation();
  const { hostLabel, isAsking, isRemoving, revokesAccess, stopsOwnedDaemon, leaves } = removal;
  const { dismiss, confirm } = removal;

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

  let message = t("settings.host.daemon.remove.confirmMessage", { name: hostLabel });
  if (revokesAccess) {
    message = t("settings.host.daemon.remove.confirmRevokeMessage", { name: hostLabel });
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
