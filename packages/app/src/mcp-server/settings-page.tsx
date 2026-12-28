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
import { useMcpServer, useMcpServerModel } from "./host";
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
  if (model) {
    return <McpServerSettingsContent serverId={serverId} model={model} />;
  }
  return <McpServerSettingsForHost serverId={serverId} />;
}

function McpServerSettingsForHost({ serverId }: { serverId: string }) {
  const model = useMcpServerModel(serverId);
  return <McpServerSettingsContent serverId={serverId} model={model} />;
}

function McpServerSettingsContent({
  serverId,
  model,
}: {
  serverId: string;
  model: McpServerModel;
}) {
  const { t } = useTranslation();
  const state = useMcpServer(model);

  if (state.host === "unsupported" || (state.host === "offline" && !state.retained)) {
    return (
      <SettingsCard>
        <SettingsRow
          hint={t(state.host === "offline" ? "mcpServer.unavailable" : "mcpServer.unsupported")}
          testID="mcp-server-unavailable"
        />
      </SettingsCard>
    );
  }
  const offline = state.host !== "online";
  const view = state.host === "online" ? state : state.retained;
  if (!view) return null;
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
      {offline ? (
        <View style={styles.offlineBanner}>
          <InlineAlert
            size="sm"
            variant="warning"
            title={t("mcpServer.unavailable")}
            testID="mcp-server-offline"
          />
        </View>
      ) : null}
      <ServerSection model={model} status={status} />
      <UrlsSection serverId={serverId} model={model} status={status} />
      <AccessSection
        model={model}
        status={status}
        signInSupported={view.signIn}
        access={view.access}
      />
      <SetupGuidesSection model={model} status={status} signInSupported={view.signIn} />
    </View>
  );
}

function SetupGuidesSection({
  model,
  status,
  signInSupported,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  signInSupported: boolean;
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
  loading: {
    paddingVertical: theme.spacing[8],
    alignItems: "center",
  },
  offlineBanner: {
    marginBottom: theme.spacing[4],
  },
  spinnerColor: {
    color: theme.colors.foregroundMuted,
  },
}));
