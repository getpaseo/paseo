import { useCallback, useState } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { McpServerStatus } from "@getpaseo/protocol/messages";
import {
  SettingsCard,
  SettingsDetailRow,
  SettingsRow,
  SettingsSection,
} from "@/components/settings";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { AccessSection } from "./access-section";
import { ConnectAppSheet } from "./connect-app-sheet";
import { mcpServerModelFor, useMcpServer } from "./host";
import type { McpServerModel } from "./model";
import { ServerSection, UrlsSection } from "./server-section";

/** Settings → MCP Server for one host. */
export function McpServerSettings({
  serverId,
  model,
}: {
  serverId: string;
  model?: McpServerModel;
}) {
  const { t } = useTranslation();
  const resolvedModel = model ?? mcpServerModelFor(serverId);
  const state = useMcpServer(resolvedModel);

  if (state.host === "unsupported") {
    return (
      <SettingsCard>
        <SettingsRow hint={t("mcpServer.unsupported")} testID="mcp-server-unavailable" />
      </SettingsCard>
    );
  }
  const isOffline = state.host === "offline";
  const view = state.host === "online" ? state : state.last;
  if (!view || (isOffline && view.status.kind !== "ready")) {
    return (
      <SettingsCard>
        <SettingsRow hint={t("mcpServer.unavailable")} testID="mcp-server-unavailable" />
      </SettingsCard>
    );
  }
  if (view.status.kind === "error") {
    return (
      <InlineAlert
        size="sm"
        variant="error"
        title={t("mcpServer.loadFailed", { message: view.status.message })}
      />
    );
  }
  if (view.status.kind === "loading") {
    return (
      <View style={styles.loading} testID="mcp-server-loading">
        <LoadingSpinner size="large" color={styles.spinnerColor.color} />
      </View>
    );
  }
  const status = view.status.value;
  return (
    <View>
      {isOffline ? (
        <View style={styles.offlineAlert}>
          <InlineAlert
            size="sm"
            variant="warning"
            title={t("workspace.terminal.hostDisconnected")}
            testID="mcp-server-offline-alert"
          />
        </View>
      ) : null}
      <ServerSection model={resolvedModel} status={status} disabled={isOffline} />
      <UrlsSection serverId={serverId} model={resolvedModel} status={status} disabled={isOffline} />
      <AccessSection
        model={resolvedModel}
        status={status}
        signInSupported={view.signIn}
        access={view.access}
        disabled={isOffline}
      />
      <SetupGuidesSection
        model={resolvedModel}
        status={status}
        signInSupported={view.signIn}
        disabled={isOffline}
      />
    </View>
  );
}

function SetupGuidesSection({
  model,
  status,
  signInSupported,
  disabled = false,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  signInSupported: boolean;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const [connecting, setConnecting] = useState(false);
  const openConnect = useCallback(() => setConnecting(true), []);
  const closeConnect = useCallback(() => setConnecting(false), []);

  return (
    <SettingsSection title={t("mcpServer.guides.section")}>
      <SettingsCard>
        {status.mcpUrls.length === 0 ? (
          <SettingsRow hint={t("mcpServer.guides.none")} />
        ) : (
          <SettingsDetailRow
            label={t("mcpServer.guides.connect")}
            hint={t("mcpServer.guides.connectHint")}
            disabled={disabled}
            onPress={openConnect}
            testID="mcp-server-connect-app"
          />
        )}
      </SettingsCard>
      <ConnectAppSheet
        model={model}
        status={status}
        signInSupported={signInSupported}
        visible={connecting}
        onClose={closeConnect}
      />
    </SettingsSection>
  );
}

const styles = StyleSheet.create((theme) => ({
  offlineAlert: {
    marginBottom: theme.spacing[4],
  },
  loading: {
    paddingVertical: theme.spacing[8],
    alignItems: "center",
  },
  spinnerColor: {
    color: theme.colors.foregroundMuted,
  },
}));
