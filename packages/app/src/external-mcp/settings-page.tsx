import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { ExternalMcpStatus } from "@getpaseo/protocol/messages";
import {
  SettingsAction,
  SettingsCard,
  SettingsDetailRow,
  SettingsSection,
} from "@/components/settings";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { settingsStyles } from "@/styles/settings";
import { AccessSection } from "./access-section";
import { ConnectAppSheet } from "./connect-app-sheet";
import { externalMcpModelFor, useExternalMcp } from "./host";
import type { ExternalMcpModel } from "./model";
import { useCopy } from "./parts";
import { mcpUrlKind } from "./presentation";
import { ServerSection } from "./server-section";

/** Settings → External MCP for one host. */
export function ExternalMcpSettings({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const model = externalMcpModelFor(serverId);
  const state = useExternalMcp(model);

  if (state.host === "offline" || state.host === "unsupported") {
    return (
      <View style={[settingsStyles.card, styles.emptyCard]}>
        <Text style={styles.emptyText} testID="external-mcp-unavailable">
          {t(state.host === "offline" ? "externalMcp.unavailable" : "externalMcp.unsupported")}
        </Text>
      </View>
    );
  }
  if (state.status.kind === "error") {
    return (
      <InlineAlert
        size="sm"
        variant="error"
        title={t("externalMcp.loadFailed", { message: state.status.message })}
      />
    );
  }
  if (state.status.kind === "loading") return null;
  const status = state.status.value;
  return (
    <View>
      <ServerSection serverId={serverId} model={model} status={status} />
      <UrlsSection model={model} status={status} />
      <AccessSection model={model} access={state.access} />
    </View>
  );
}

function UrlsSection({ model, status }: { model: ExternalMcpModel; status: ExternalMcpStatus }) {
  const { t } = useTranslation();
  const [connecting, setConnecting] = useState(false);
  const openConnect = useCallback(() => setConnecting(true), []);
  const closeConnect = useCallback(() => setConnecting(false), []);
  const ephemeral = status.tunnel?.state === "ready" && status.tunnel.stability === "ephemeral";

  return (
    <SettingsSection title={t("externalMcp.urls.section")}>
      <View style={styles.stack}>
        {ephemeral ? (
          <InlineAlert
            size="sm"
            variant="warning"
            title={t("externalMcp.server.tunnelEphemeral")}
            testID="external-mcp-ephemeral"
          />
        ) : null}
        <SettingsCard testID="external-mcp-urls">
          {status.mcpUrls.length === 0 ? (
            <View style={settingsStyles.row}>
              <Text style={styles.emptyText}>{t("externalMcp.urls.none")}</Text>
            </View>
          ) : (
            status.mcpUrls.map((url) => <UrlRow key={url} status={status} url={url} />)
          )}
          {status.mcpUrls.length > 0 ? (
            <SettingsDetailRow
              label={t("externalMcp.urls.connect")}
              hint={t("externalMcp.urls.connectHint")}
              onPress={openConnect}
              testID="external-mcp-connect-app"
            />
          ) : null}
        </SettingsCard>
      </View>
      <ConnectAppSheet model={model} status={status} visible={connecting} onClose={closeConnect} />
    </SettingsSection>
  );
}

function UrlRow({ status, url }: { status: ExternalMcpStatus; url: string }) {
  const { t } = useTranslation();
  const copy = useCopy();
  const onCopy = useCallback(() => copy(url), [copy, url]);
  return (
    <SettingsAction
      label={url}
      hint={t(`externalMcp.urls.${mcpUrlKind(status, url)}`)}
      actionLabel={t("common.actions.copy")}
      onPress={onCopy}
      testID="external-mcp-url"
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  stack: { gap: theme.spacing[3] },
  emptyCard: { padding: theme.spacing[4] },
  emptyText: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
