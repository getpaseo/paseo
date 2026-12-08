import { useCallback, useMemo, useState } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { ExternalMcpStatus } from "@getpaseo/protocol/messages";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsDetailRow } from "@/components/settings";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { openExternalUrl } from "@/utils/open-external-url";
import { CONNECT_APPS, connectUrl, type ConnectApp, type ConnectAppId } from "./connect-apps";
import { TokenCreator } from "./grant-sheets";
import type { ExternalMcpModel } from "./model";
import { CopyBlock, Steps } from "./parts";

function useAppName(): (app: ConnectApp) => string {
  const { t } = useTranslation();
  return useCallback((app: ConnectApp) => app.name ?? t("externalMcp.connect.other"), [t]);
}

/** Steps for adding Paseo to a chosen app, with its URL and, when it needs one, a token. */
export function ConnectAppSheet({
  model,
  status,
  visible,
  onClose,
}: {
  model: ExternalMcpModel;
  status: ExternalMcpStatus;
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
        : { title: t("externalMcp.connect.title") },
    [app, appName, back, t],
  );
  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={close}
      desktopMaxWidth={520}
      testID="external-mcp-connect"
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
    <SettingsDetailRow label={name} onPress={choose} testID={`external-mcp-connect-${app.id}`} />
  );
}

function ConnectAppSteps({
  model,
  status,
  app,
}: {
  model: ExternalMcpModel;
  status: ExternalMcpStatus;
  app: ConnectApp;
}) {
  const { t } = useTranslation();
  const name = useAppName()(app);
  const url = connectUrl(status, app);
  const openLink = url && app.open ? app.open(url) : null;
  const open = useCallback(() => {
    if (openLink) void openExternalUrl(openLink);
  }, [openLink]);
  if (!url) {
    return (
      <InlineAlert
        size="sm"
        variant="warning"
        title={t("externalMcp.connect.needsPublic", { app: name })}
        testID="external-mcp-connect-needs-public"
      />
    );
  }
  return (
    <View style={styles.body}>
      <Steps text={t(`externalMcp.connect.steps.${app.id}`)} />
      {app.snippet ? (
        <CopyBlock
          label={t(`externalMcp.connect.snippet.${app.snippet.kind}`)}
          value={app.snippet.text(url)}
          testID="external-mcp-connect-snippet"
        />
      ) : (
        <CopyBlock
          label={t("externalMcp.connect.url")}
          value={url}
          testID="external-mcp-connect-url"
        />
      )}
      {openLink ? (
        <Button variant="default" onPress={open} testID="external-mcp-connect-open">
          {t("externalMcp.connect.open", { app: name })}
        </Button>
      ) : null}
      {app.offersToken ? <TokenCreator model={model} defaultName={name} /> : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { gap: theme.spacing[4] },
}));
