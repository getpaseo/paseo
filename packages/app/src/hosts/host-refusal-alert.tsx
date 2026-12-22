import { useCallback, useMemo } from "react";
import { useRouter, type Href } from "expo-router";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import Settings from "lucide-react-native/icons/settings";
import { StyleSheet } from "react-native-unistyles";
import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import { parseHelloRejectedAction } from "@getpaseo/protocol/access";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { getIsElectron, isWeb } from "@/constants/platform";
import { useOpenAddHost } from "@/hosts/add-host";
import { openHostRefusalSheet } from "@/hosts/host-refusal-sheet-state";
import {
  getHostRefusalActionLabel,
  resolveHostRefusal,
  type HostRefusalAction,
} from "@/hosts/host-refusal";
import {
  HostRefusalBody,
  HostRefusalFollowUps,
  HostRefusalInlineAlert,
} from "@/hosts/host-refusal-body";
import { getHostRuntimeStore, useHosts } from "@/runtime/host-runtime";
import { buildSettingsSectionRoute } from "@/utils/host-routes";
import { openExternalUrl } from "@/utils/open-external-url";

export { HostRefusalBody, HostRefusalInlineAlert };

export function useHostRefusalAction(serverId: string): (action: HostRefusalAction) => void {
  const router = useRouter();
  const openAddHost = useOpenAddHost();
  const hosts = useHosts();
  const hostLabel = hosts.find((entry) => entry.serverId === serverId)?.label?.trim() || serverId;
  // A link pasted or scanned from this host's refusal is meant to repair this host.
  const openPairing = useCallback(
    (method: "link" | "scan") => {
      const scope = serverId ? { expectedServerId: serverId, hostLabel } : undefined;
      openAddHost({ method, scope });
    },
    [hostLabel, openAddHost, serverId],
  );

  return useCallback(
    (action: HostRefusalAction) => {
      switch (action.kind) {
        case "enter_password":
          if (serverId) openHostRefusalSheet(serverId, { preferPassword: true });
          return;
        case "pair_link":
          openPairing("link");
          return;
        case "scan_qr":
          openPairing("scan");
          return;
        case "update_app":
          router.push(buildSettingsSectionRoute("about") as Href);
          return;
        case "open_url": {
          const safe = parseHelloRejectedAction({ type: "open_url", url: action.url });
          if (safe) {
            void openExternalUrl(safe.url);
          }
          return;
        }
        case "retry":
          if (serverId) {
            void getHostRuntimeStore().runProbeCycleNow(serverId, { clearRefusals: true });
          }
          return;
      }
    },
    [openPairing, router, serverId],
  );
}

function useHostRefusalBindings(
  serverId: string,
  hostName: string,
  rejection: DaemonHelloRejection,
) {
  const { t } = useTranslation();
  const runAction = useHostRefusalAction(serverId);
  const presentation = useMemo(
    () =>
      resolveHostRefusal({
        rejection,
        hostName,
        t,
        canUpdateApp: getIsElectron(),
        canScanQr: !isWeb,
      }),
    [hostName, rejection, t],
  );

  const handlePrimary = useCallback(() => {
    runAction(presentation.primaryAction);
  }, [presentation.primaryAction, runAction]);

  return { t, presentation, handlePrimary, runAction };
}

export function HostRefusalAlert({
  serverId,
  hostName,
  rejection,
  testID,
}: {
  serverId: string;
  hostName: string;
  rejection: DaemonHelloRejection;
  testID?: string;
}) {
  const { t, presentation, handlePrimary, runAction } = useHostRefusalBindings(
    serverId,
    hostName,
    rejection,
  );

  const description = useMemo(
    () =>
      presentation.description || presentation.hostMessage ? (
        <HostRefusalBody presentation={presentation} numberOfLines={3} testIDPrefix={testID} />
      ) : undefined,
    [presentation, testID],
  );

  return (
    <InlineAlert
      size="sm"
      variant="error"
      title={presentation.title}
      description={description}
      testID={testID}
    >
      <Button
        size="sm"
        variant="default"
        onPress={handlePrimary}
        testID={testID ? `${testID}-primary-action` : undefined}
      >
        {getHostRefusalActionLabel(presentation.primaryAction, t)}
      </Button>
      <HostRefusalFollowUps
        presentation={presentation}
        onAction={runAction}
        size="sm"
        testIDPrefix={testID}
      />
    </InlineAlert>
  );
}

/** Centered full-view refusal state shared by unreachable workspace and agent routes. */
export function HostRefusalEmptyState({
  serverId,
  hostName,
  rejection,
  onManageHost,
  testID,
  testIDPrefix,
}: {
  serverId: string;
  hostName: string;
  rejection: DaemonHelloRejection;
  onManageHost: () => void;
  testID?: string;
  testIDPrefix?: string;
}) {
  const { t, presentation, handlePrimary, runAction } = useHostRefusalBindings(
    serverId,
    hostName,
    rejection,
  );

  return (
    <View style={styles.emptyState} testID={testID}>
      <View style={styles.textStack}>
        <Text style={styles.title}>{presentation.title}</Text>
        <HostRefusalBody presentation={presentation} centered testIDPrefix={testIDPrefix} />
      </View>
      <View style={styles.actions}>
        <Button
          variant="default"
          onPress={handlePrimary}
          testID={testIDPrefix ? `${testIDPrefix}-primary-action` : undefined}
        >
          {getHostRefusalActionLabel(presentation.primaryAction, t)}
        </Button>
        <HostRefusalFollowUps
          presentation={presentation}
          onAction={runAction}
          testIDPrefix={testIDPrefix}
        />
        <Button variant="outline" leftIcon={Settings} onPress={onManageHost}>
          {t("workspace.route.manageHost")}
        </Button>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing[6],
    gap: theme.spacing[4],
  },
  textStack: {
    alignItems: "center",
    gap: theme.spacing[2],
    maxWidth: 420,
  },
  title: {
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
    textAlign: "center",
  },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[2],
  },
}));
