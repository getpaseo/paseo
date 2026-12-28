import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import { Text, View } from "react-native";
import ArrowLeftToLine from "lucide-react-native/icons/arrow-left-to-line";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import Settings from "lucide-react-native/icons/settings";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { HostRefusalEmptyState } from "@/hosts/host-refusal-alert";
import type { AgentRouteResolution } from "@/navigation/agent-route-resolution";
import { formatConnectionStatus } from "@/utils/daemons";
import type { Theme } from "@/styles/theme";

type VisibleAgentRouteResolution = Extract<
  AgentRouteResolution,
  { kind: "waitingForHost" | "fetchingAgent" | "lookupError" }
>;

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const foregroundMutedColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

export function AgentRouteResolutionView({
  serverId,
  resolution,
  hostName,
  lastHostError,
  helloRejection,
  onRetry,
  onManageHost,
  onBack,
}: {
  serverId: string;
  resolution: VisibleAgentRouteResolution;
  hostName: string;
  lastHostError: string | null;
  helloRejection?: DaemonHelloRejection | null;
  onRetry: () => void;
  onManageHost: () => void;
  onBack: () => void;
}) {
  const { t } = useTranslation();

  if (resolution.kind === "fetchingAgent") {
    return (
      <View style={styles.emptyState} testID="agent-route-fetching">
        <ThemedLoadingSpinner size="small" uniProps={foregroundMutedColorMapping} />
        <View style={styles.textStack}>
          <Text style={styles.title}>
            {t("agentPanel.unavailable.preparingSession", { serverLabel: hostName })}
          </Text>
          <Text style={styles.description}>{t("agentPanel.unavailable.showSoon")}</Text>
        </View>
      </View>
    );
  }

  if (resolution.kind === "lookupError") {
    return (
      <View style={styles.emptyState} testID="agent-route-lookup-error">
        <View style={styles.textStack}>
          <Text style={styles.title}>{t("agentPanel.states.failedToLoad")}</Text>
          <Text style={styles.error}>{resolution.error}</Text>
        </View>
        <View style={styles.actions}>
          <Button variant="default" leftIcon={RotateCw} onPress={onRetry}>
            {t("common.actions.retry")}
          </Button>
          <Button variant="outline" leftIcon={ArrowLeftToLine} onPress={onBack}>
            {t("common.actions.back")}
          </Button>
        </View>
      </View>
    );
  }

  const isConnecting =
    resolution.connectionStatus === "connecting" || resolution.connectionStatus === "idle";

  if (!isConnecting && helloRejection) {
    return (
      <HostRefusalEmptyState
        serverId={serverId}
        hostName={hostName}
        rejection={helloRejection}
        onManageHost={onManageHost}
        testID="agent-route-refusal"
        testIDPrefix="agent-route-refusal"
      />
    );
  }

  let title = t("workspace.route.cannotReachHost", { hostName });
  if (isConnecting) {
    title = t("agentPanel.unavailable.connecting", { serverLabel: hostName });
  } else if (resolution.connectionStatus === "offline") {
    title = t("workspace.route.hostOffline", { hostName });
  }

  return (
    <View style={styles.emptyState} testID="agent-route-waiting-for-host">
      {isConnecting ? (
        <ThemedLoadingSpinner size="small" uniProps={foregroundMutedColorMapping} />
      ) : null}
      <View style={styles.textStack}>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.description}>
          {isConnecting
            ? t("agentPanel.unavailable.showWhenOnline", { serverLabel: hostName })
            : t("workspace.route.hostStatus", {
                status: formatConnectionStatus(resolution.connectionStatus),
              })}
        </Text>
        {lastHostError ? <Text style={styles.error}>{lastHostError}</Text> : null}
      </View>
      {!isConnecting ? (
        <View style={styles.actions}>
          <Button variant="default" leftIcon={RotateCw} onPress={onRetry}>
            {t("common.actions.retry")}
          </Button>
          <Button variant="outline" leftIcon={Settings} onPress={onManageHost}>
            {t("workspace.route.manageHost")}
          </Button>
        </View>
      ) : null}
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
  description: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
  error: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.destructive,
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
