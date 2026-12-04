import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { McpServerStatus } from "@getpaseo/protocol/messages";
import { SettingsCard, SettingsDetailRow, SettingsSection } from "@/components/settings";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { settingsStyles } from "@/styles/settings";
import { AccessSection } from "./access-section";
import { ConnectAppSheet } from "./connect-app-sheet";
import { mcpServerModelFor, useMcpServer } from "./host";
import type { McpServerModel } from "./model";
import { NetworkSection, ServerSection } from "./server-section";

/** Settings → MCP Server for one host. */
export function McpServerSettings({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const model = mcpServerModelFor(serverId);
  const state = useMcpServer(model);

  if (state.host === "offline" || state.host === "unsupported") {
    return (
      <View style={[settingsStyles.card, styles.emptyCard]}>
        <Text style={styles.emptyText} testID="mcp-server-unavailable">
          {t(state.host === "offline" ? "mcpServer.unavailable" : "mcpServer.unsupported")}
        </Text>
      </View>
    );
  }
  if (state.status.kind === "error") {
    return (
      <InlineAlert
        size="sm"
        variant="error"
        title={t("mcpServer.loadFailed", { message: state.status.message })}
      />
    );
  }
  if (state.status.kind === "loading") return null;
  const status = state.status.value;
  return (
    <View>
      <ServerSection model={model} status={status} />
      <NetworkSection serverId={serverId} model={model} status={status} />
      <AccessSection model={model} status={status} access={state.access} />
      <SetupGuidesSection model={model} status={status} />
    </View>
  );
}

function SetupGuidesSection({ model, status }: { model: McpServerModel; status: McpServerStatus }) {
  const { t } = useTranslation();
  const [connecting, setConnecting] = useState(false);
  const openConnect = useCallback(() => setConnecting(true), []);
  const closeConnect = useCallback(() => setConnecting(false), []);

  return (
    <SettingsSection title={t("mcpServer.guides.section")}>
      <SettingsCard>
        {status.mcpUrls.length === 0 ? (
          <View style={settingsStyles.row}>
            <Text style={styles.emptyText}>{t("mcpServer.guides.none")}</Text>
          </View>
        ) : (
          <SettingsDetailRow
            label={t("mcpServer.urls.connect")}
            hint={t("mcpServer.urls.connectHint")}
            onPress={openConnect}
            testID="mcp-server-connect-app"
          />
        )}
      </SettingsCard>
      <ConnectAppSheet model={model} status={status} visible={connecting} onClose={closeConnect} />
    </SettingsSection>
  );
}

const styles = StyleSheet.create((theme) => ({
  emptyCard: { padding: theme.spacing[4] },
  emptyText: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
