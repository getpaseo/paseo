import { useCallback, useMemo, useState } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { McpServerStatus } from "@getpaseo/protocol/messages";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsDetailRow } from "@/components/settings";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ExternalLink } from "@/components/ui/external-link";
import { openExternalUrl } from "@/utils/open-external-url";
import {
  CONNECT_APPS,
  connectGuide,
  snippetText,
  type ConnectApp,
  type ConnectAppId,
  type ConnectGuideMode,
} from "./connect-apps";
import { ConnectAppIcon } from "./connect-app-icon";
import { TokenCreator } from "./grant-sheets";
import type { McpServerModel } from "./model";
import { CopyBlock, Steps } from "./parts";

function useAppName(): (app: ConnectApp) => string {
  const { t } = useTranslation();
  return useCallback((app: ConnectApp) => app.name ?? t("mcpServer.connect.other"), [t]);
}

/** Setup guides for adding Paseo to an MCP client, for tokens, sign-in, or neither. */
export function ConnectAppSheet({
  model,
  status,
  signInSupported,
  visible,
  onClose,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  signInSupported: boolean;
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
            leading: <ConnectAppIcon id={app.id} />,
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
        <ConnectAppSteps
          key={app.id}
          model={model}
          status={status}
          signInSupported={signInSupported}
          app={app}
        />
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
  const leading = useMemo(() => <ConnectAppIcon id={app.id} />, [app.id]);
  return (
    <SettingsDetailRow
      label={name}
      leading={leading}
      onPress={choose}
      testID={`mcp-server-connect-${app.id}`}
    />
  );
}

export function ConnectAppSteps({
  model,
  status,
  signInSupported,
  app,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  signInSupported: boolean;
  app: ConnectApp;
}) {
  const { t } = useTranslation();
  const name = useAppName()(app);
  const guide = connectGuide(status, app, signInSupported);
  if (guide.kind === "ready") {
    return <ReadySteps model={model} app={app} name={name} url={guide.url} mode={guide.mode} />;
  }
  const notice = {
    "no-url": t("mcpServer.urls.none"),
    "needs-public": t("mcpServer.connect.needsPublic", { app: name }),
    "needs-sign-in": t("mcpServer.connect.needsSignIn", { app: name }),
    "needs-host-update": t("mcpServer.connect.needsHostUpdate", { app: name }),
  }[guide.kind];
  return (
    <InlineAlert
      size="sm"
      variant="warning"
      title={notice}
      testID={`mcp-server-connect-${guide.kind}`}
    />
  );
}

const STEPS_KEY = {
  token: "tokenSteps",
  signIn: "signInSteps",
  none: "noAuthSteps",
} as const satisfies Record<ConnectGuideMode, string>;

function ReadySteps({
  model,
  app,
  name,
  url,
  mode,
}: {
  model: McpServerModel;
  app: ConnectApp;
  name: string;
  url: string;
  mode: ConnectGuideMode;
}) {
  const { t } = useTranslation();
  const [token, setToken] = useState<string | null>(null);
  const snippet = snippetText(app, { url, mode, token });
  const openLink = app.open ? app.open(url) : null;
  const open = useCallback(() => {
    if (openLink) void openExternalUrl(openLink);
  }, [openLink]);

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
      <Steps text={t(`mcpServer.connect.${STEPS_KEY[mode]}.${app.id}`)} />
      {mode === "token" ? (
        <TokenCreator model={model} defaultName={name} onCreated={setToken} />
      ) : null}
      <CopyBlock label={t("mcpServer.connect.url")} value={url} testID="mcp-server-connect-url" />
      {snippet && app.snippet ? (
        <CopyBlock
          label={t(
            app.snippet.kind === "message"
              ? "mcpServer.connect.message"
              : "mcpServer.connect.config",
          )}
          value={snippet}
          testID="mcp-server-connect-snippet"
        />
      ) : null}
      {openLink ? (
        <Button variant="default" onPress={open} testID="mcp-server-connect-open">
          {t("mcpServer.connect.open", { app: name })}
        </Button>
      ) : null}
      {app.docsUrl ? (
        <View style={styles.docs}>
          <ExternalLink
            href={app.docsUrl}
            label={t("mcpServer.connect.docs", { app: name })}
            testID="mcp-server-connect-docs"
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { gap: theme.spacing[4] },
  // The link hugs its label, so it does not stretch across the sheet like the steps above it.
  docs: { alignSelf: "flex-start" },
}));
