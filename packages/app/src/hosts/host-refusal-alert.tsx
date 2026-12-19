import { useCallback, useMemo } from "react";
import { useRouter, type Href } from "expo-router";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import Settings from "lucide-react-native/icons/settings";
import { StyleSheet } from "react-native-unistyles";
import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { getIsElectron, isWeb } from "@/constants/platform";
import { useAddHost } from "@/hosts/add-host";
import { openHostRefusalSheet } from "@/hosts/host-refusal-sheet-state";
import {
  getHostRefusalActionLabel,
  resolveHostRefusal,
  type HostRefusalAction,
} from "@/hosts/host-refusal";
import { HostRefusalBody, HostRefusalInlineAlert } from "@/hosts/host-refusal-body";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { buildSettingsSectionRoute } from "@/utils/host-routes";

export { HostRefusalBody, HostRefusalInlineAlert };

export function useHostRefusalAction(serverId: string): (action: HostRefusalAction) => void {
  const router = useRouter();
  const openPairLink = useAddHost({ method: "link" });
  const openScanQr = useAddHost({ method: "scan" });

  return useCallback(
    (action: HostRefusalAction) => {
      switch (action.kind) {
        case "enter_password":
          if (serverId) openHostRefusalSheet(serverId, { preferPassword: true });
          return;
        case "pair_link":
          openPairLink();
          return;
        case "scan_qr":
          openScanQr();
          return;
        case "update_app":
          router.push(buildSettingsSectionRoute("about") as Href);
          return;
        case "retry":
          if (serverId) {
            void getHostRuntimeStore().runProbeCycleNow(serverId, { clearRefusals: true });
          }
          return;
      }
    },
    [openPairLink, openScanQr, router, serverId],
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

  const handleSecondary = useCallback(() => {
    if (presentation.secondaryAction) {
      runAction(presentation.secondaryAction);
    }
  }, [presentation.secondaryAction, runAction]);

  const handleTertiary = useCallback(() => {
    if (presentation.tertiaryAction) {
      runAction(presentation.tertiaryAction);
    }
  }, [presentation.tertiaryAction, runAction]);

  return { t, presentation, handlePrimary, handleSecondary, handleTertiary };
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
  const { t, presentation, handlePrimary, handleSecondary, handleTertiary } =
    useHostRefusalBindings(serverId, hostName, rejection);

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
      {presentation.secondaryAction ? (
        <Button
          size="sm"
          variant="outline"
          onPress={handleSecondary}
          testID={testID ? `${testID}-secondary-action` : undefined}
        >
          {getHostRefusalActionLabel(presentation.secondaryAction, t)}
        </Button>
      ) : null}
      {presentation.tertiaryAction ? (
        <Button
          size="sm"
          variant="outline"
          onPress={handleTertiary}
          testID={testID ? `${testID}-tertiary-action` : undefined}
        >
          {getHostRefusalActionLabel(presentation.tertiaryAction, t)}
        </Button>
      ) : null}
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
  const { t, presentation, handlePrimary, handleSecondary, handleTertiary } =
    useHostRefusalBindings(serverId, hostName, rejection);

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
        {presentation.secondaryAction ? (
          <Button
            variant="outline"
            onPress={handleSecondary}
            testID={testIDPrefix ? `${testIDPrefix}-secondary-action` : undefined}
          >
            {getHostRefusalActionLabel(presentation.secondaryAction, t)}
          </Button>
        ) : null}
        {presentation.tertiaryAction ? (
          <Button
            variant="outline"
            onPress={handleTertiary}
            testID={testIDPrefix ? `${testIDPrefix}-tertiary-action` : undefined}
          >
            {getHostRefusalActionLabel(presentation.tertiaryAction, t)}
          </Button>
        ) : null}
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
