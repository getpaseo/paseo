import { useCallback, useMemo, useState } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { McpServerStatus } from "@getpaseo/protocol/messages";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsDetailRow } from "@/components/settings";
import { Alert as InlineAlert } from "@/components/ui/alert";
import {
  CONNECT_APPS,
  connectUrl,
  resolveGuideMode,
  type ConnectApp,
  type ConnectAppId,
  type ConnectGuideMode,
} from "./connect-apps";
import { TokenCreator } from "./grant-sheets";
import type { McpServerModel } from "./model";
import { CopyBlock, Steps } from "./parts";

function useAppName(): (app: ConnectApp) => string {
  const { t } = useTranslation();
  return useCallback((app: ConnectApp) => app.name ?? t("mcpServer.connect.other"), [t]);
}

function guideStepsKey(
  mode: Exclude<ConnectGuideMode, "oauth-required">,
  appId: ConnectAppId,
): string {
  if (mode === "token") return `mcpServer.connect.tokenSteps.${appId}`;
  if (mode === "none") return `mcpServer.connect.noAuthSteps.${appId}`;
  return `mcpServer.connect.steps.${appId}`;
}

/** Setup guides for adding Paseo to an MCP client, adapted to the active auth mode. */
export function ConnectAppSheet({
  model,
  status,
  visible,
  onClose,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  visible: boolean;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const appName = useAppName();
  const [chosen, setChosen] = useState<ConnectAppId | null>(null);
  const app = CONNECT_APPS.find((entry) => entry.id === chosen) ?? null;
  const back = useCallback(() => setChosen(null), []);
  const close = useCallback(() => {
    setChosen(null);
    onClose();
  }, [onClose]);
  const header = useMemo<SheetHeader>(
    () =>
      app
        ? {
            title: appName(app),
            back: { onPress: back, accessibilityLabel: t("common.actions.back") },
          }
        : { title: t("mcpServer.connect.title") },
    [app, appName, back, t],
  );
  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={close}
      desktopMaxWidth={520}
      testID="mcp-server-connect"
    >
      {app ? (
        <ConnectAppSteps key={app.id} model={model} status={status} app={app} />
      ) : (
        <SettingsCard>
          {CONNECT_APPS.map((entry) => (
            <AppRow key={entry.id} app={entry} name={appName(entry)} onChoose={setChosen} />
          ))}
        </SettingsCard>
      )}
    </AdaptiveModalSheet>
  );
}

function AppRow({
  app,
  name,
  onChoose,
}: {
  app: ConnectApp;
  name: string;
  onChoose(id: ConnectAppId): void;
}) {
  const choose = useCallback(() => onChoose(app.id), [app.id, onChoose]);
  return (
    <SettingsDetailRow label={name} onPress={choose} testID={`mcp-server-connect-${app.id}`} />
  );
}

export function ConnectAppSteps({
  model,
  status,
  app,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  app: ConnectApp;
}) {
  const { t } = useTranslation();
  const name = useAppName()(app);
  const [token, setToken] = useState<string | null>(null);
  const url = connectUrl(status, app);
  if (!url) {
    return (
      <InlineAlert
        size="sm"
        variant="warning"
        title={t("mcpServer.connect.needsPublic", { app: name })}
        testID="mcp-server-connect-needs-public"
      />
    );
  }
  const mode = resolveGuideMode(status.auth, app);
  if (mode === "oauth-required") {
    return (
      <InlineAlert
        size="sm"
        variant="warning"
        title={t("mcpServer.connect.oauthRequired", { app: name })}
        testID="mcp-server-connect-oauth-required"
      />
    );
  }
  const showTokenCreator =
    mode === "token" || (app.id === "other" && mode === "oauth" && status.auth.bearerTokens);

  return (
    <View style={styles.body}>
      {mode === "none" ? (
        <InlineAlert
          size="sm"
          variant="warning"
          title={t("mcpServer.connect.noAuthNotice")}
          testID="mcp-server-connect-no-auth"
        />
      ) : null}
      <Steps text={t(guideStepsKey(mode, app.id))} />
      <CopyBlock label={t("mcpServer.connect.url")} value={url} testID="mcp-server-connect-url" />
      {app.snippet ? (
        <CopyBlock
          label={t("mcpServer.connect.config")}
          value={app.snippet({ url, token, mode })}
          testID="mcp-server-connect-snippet"
        />
      ) : null}
      {showTokenCreator ? (
        <TokenCreator model={model} defaultName={name} onCreated={setToken} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { gap: theme.spacing[4] },
}));
