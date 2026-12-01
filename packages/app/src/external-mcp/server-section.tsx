import { useCallback, useMemo, useState, type ReactNode } from "react";
import { View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { ExternalMcpStatus } from "@getpaseo/protocol/messages";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import {
  SettingsCard,
  SettingsDetailRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@/components/settings";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { useFetchQuery } from "@/data/query";
import type { ExternalMcpConfigPatch, ExternalMcpModel } from "./model";
import { parsePort } from "./presentation";

const NO_TUNNEL = "none";

/** The switch, the listener's address, the optional tunnel, and the optional public URL. */
export function ServerSection({
  serverId,
  model,
  status,
}: {
  serverId: string;
  model: ExternalMcpModel;
  status: ExternalMcpStatus;
}) {
  const { t } = useTranslation();
  const configure = useMutation({
    mutationFn: (patch: ExternalMcpConfigPatch) => model.configure(patch),
  });
  const { mutate } = configure;
  const setEnabled = useCallback((enabled: boolean) => mutate({ enabled }), [mutate]);
  const [editing, setEditing] = useState<"listener" | "publicUrl" | null>(null);
  const editListener = useCallback(() => setEditing("listener"), []);
  const editPublicUrl = useCallback(() => setEditing("publicUrl"), []);
  const stopEditing = useCallback(() => setEditing(null), []);
  const enabled =
    configure.isPending && configure.variables?.enabled !== undefined
      ? configure.variables.enabled
      : status.enabled;
  const { listener } = status;

  return (
    <SettingsSection title={t("externalMcp.server.section")}>
      <View style={styles.stack}>
        {status.enabled && !status.toolsEnabled ? (
          <InlineAlert
            size="sm"
            variant="warning"
            title={t("externalMcp.server.toolsOff")}
            testID="external-mcp-tools-off"
          />
        ) : null}
        <SettingsCard>
          <SettingsSwitch
            label={t("externalMcp.server.enable")}
            hint={t("externalMcp.server.enableHint")}
            value={enabled}
            onValueChange={configure.isPending ? undefined : setEnabled}
            error={
              configure.error
                ? t("externalMcp.server.saveFailed", { message: configure.error.message })
                : undefined
            }
            testID="external-mcp-enabled"
          />
          <SettingsDetailRow
            label={t("externalMcp.server.listener")}
            hint={
              listener.state === "error" && listener.error
                ? t("externalMcp.server.listenerError", { message: listener.error })
                : t("externalMcp.server.listenerHint")
            }
            hintStatus={listener.state === "error" ? "error" : undefined}
            summary={`${listener.host}:${listener.port}`}
            onPress={editListener}
            testID="external-mcp-listener"
          />
          <TunnelRow serverId={serverId} model={model} status={status} />
          <SettingsDetailRow
            label={t("externalMcp.server.publicUrl")}
            hint={t("externalMcp.server.publicUrlHint")}
            summary={status.publicUrl ?? t("externalMcp.server.publicUrlNone")}
            onPress={editPublicUrl}
            testID="external-mcp-public-url"
          />
        </SettingsCard>
      </View>
      <ListenerSheet
        model={model}
        status={status}
        visible={editing === "listener"}
        onClose={stopEditing}
      />
      <PublicUrlSheet
        model={model}
        status={status}
        visible={editing === "publicUrl"}
        onClose={stopEditing}
      />
    </SettingsSection>
  );
}

/** What the tunnel row says under its label: what a tunnel is for, its URL, or its progress. */
function tunnelHint(status: ExternalMcpStatus, t: TFunction): string {
  const { tunnel } = status;
  if (!tunnel || !status.enabled || tunnel.state === "error") {
    return t("externalMcp.server.tunnelHint");
  }
  if (tunnel.state === "ready" && tunnel.url) return tunnel.url;
  return t("externalMcp.server.tunnelStarting");
}

function TunnelRow({
  serverId,
  model,
  status,
}: {
  serverId: string;
  model: ExternalMcpModel;
  status: ExternalMcpStatus;
}) {
  const { t } = useTranslation();
  const providers = useFetchQuery({
    queryKey: ["external-mcp-tunnel-providers", serverId],
    queryFn: () => model.listTunnelProviders(),
    staleTimeMs: 30_000,
    dataShape: "list",
  });
  const choose = useMutation({
    mutationFn: (providerId: string) =>
      model.configure({ tunnelProviderId: providerId === NO_TUNNEL ? null : providerId }),
  });
  const current = status.tunnel?.providerId ?? NO_TUNNEL;
  const options = useMemo(() => {
    const list = [{ value: NO_TUNNEL, label: t("externalMcp.server.tunnelNone") }];
    for (const provider of providers.data ?? []) {
      list.push({ value: provider.id, label: provider.label });
    }
    // A provider from a plugin that is not loaded still shows, so the owner can turn it off.
    if (!list.some((option) => option.value === current)) {
      list.push({ value: current, label: current });
    }
    return list;
  }, [current, providers.data, t]);
  const tunnelError =
    status.tunnel?.state === "error" && status.tunnel.error
      ? t("externalMcp.server.tunnelError", { message: status.tunnel.error })
      : undefined;
  return (
    <SettingsSelect
      label={t("externalMcp.server.tunnel")}
      hint={tunnelHint(status, t)}
      value={choose.isPending && choose.variables ? choose.variables : current}
      options={options}
      onValueChange={choose.mutate}
      disabled={choose.isPending}
      error={
        choose.error
          ? t("externalMcp.server.saveFailed", { message: choose.error.message })
          : tunnelError
      }
      testID="external-mcp-tunnel"
    />
  );
}

function EditSheet({
  title,
  visible,
  onClose,
  children,
  testID,
}: {
  title: string;
  visible: boolean;
  onClose(): void;
  children: ReactNode;
  testID: string;
}) {
  const header = useMemo<SheetHeader>(() => ({ title }), [title]);
  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      desktopMaxWidth={440}
      testID={testID}
    >
      {visible ? children : null}
    </AdaptiveModalSheet>
  );
}

function ListenerSheet({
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
  return (
    <EditSheet
      title={t("externalMcp.server.listener")}
      visible={visible}
      onClose={onClose}
      testID="external-mcp-listener-sheet"
    >
      <ListenerForm model={model} status={status} onDone={onClose} />
    </EditSheet>
  );
}

function ListenerForm({
  model,
  status,
  onDone,
}: {
  model: ExternalMcpModel;
  status: ExternalMcpStatus;
  onDone(): void;
}) {
  const { t } = useTranslation();
  const [host, setHost] = useState(status.listener.host);
  const [portText, setPortText] = useState(String(status.listener.port));
  const [invalidPort, setInvalidPort] = useState(false);
  const save = useMutation({
    mutationFn: (patch: ExternalMcpConfigPatch) => model.configure(patch),
    onSuccess: onDone,
  });
  const { mutate } = save;
  const submit = useCallback(() => {
    const port = parsePort(portText);
    setInvalidPort(port === null);
    if (port !== null) mutate({ listenHost: host.trim(), port });
  }, [host, mutate, portText]);
  return (
    <View style={styles.stack}>
      <InlineAlert size="sm" variant="info" title={t("externalMcp.server.listenerHint")} />
      <Field label={t("externalMcp.server.host")}>
        <FormTextInput
          initialValue={status.listener.host}
          onChangeText={setHost}
          accessibilityLabel={t("externalMcp.server.host")}
          autoCapitalize="none"
          autoCorrect={false}
          testID="external-mcp-listener-host"
        />
      </Field>
      <Field
        label={t("externalMcp.server.port")}
        error={invalidPort ? t("externalMcp.server.invalidPort") : null}
      >
        <FormTextInput
          initialValue={String(status.listener.port)}
          onChangeText={setPortText}
          accessibilityLabel={t("externalMcp.server.port")}
          keyboardType="number-pad"
          invalid={invalidPort}
          testID="external-mcp-listener-port"
        />
      </Field>
      {save.error ? (
        <InlineAlert
          size="sm"
          variant="error"
          title={t("externalMcp.server.saveFailed", { message: save.error.message })}
        />
      ) : null}
      <Button
        variant="default"
        onPress={submit}
        loading={save.isPending}
        disabled={save.isPending}
        testID="external-mcp-listener-save"
      >
        {t("common.actions.save")}
      </Button>
    </View>
  );
}

function PublicUrlSheet({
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
  return (
    <EditSheet
      title={t("externalMcp.server.publicUrl")}
      visible={visible}
      onClose={onClose}
      testID="external-mcp-public-url-sheet"
    >
      <PublicUrlForm model={model} status={status} onDone={onClose} />
    </EditSheet>
  );
}

function PublicUrlForm({
  model,
  status,
  onDone,
}: {
  model: ExternalMcpModel;
  status: ExternalMcpStatus;
  onDone(): void;
}) {
  const { t } = useTranslation();
  const [url, setUrl] = useState(status.publicUrl ?? "");
  const save = useMutation({
    mutationFn: (publicUrl: string | null) => model.configure({ publicUrl }),
    onSuccess: onDone,
  });
  const { mutate } = save;
  const submit = useCallback(() => mutate(url.trim() || null), [mutate, url]);
  const clear = useCallback(() => mutate(null), [mutate]);
  return (
    <View style={styles.stack}>
      <InlineAlert size="sm" variant="info" title={t("externalMcp.server.publicUrlHint")} />
      <Field label={t("externalMcp.server.publicUrl")}>
        <FormTextInput
          initialValue={status.publicUrl ?? ""}
          onChangeText={setUrl}
          placeholder={t("externalMcp.server.publicUrlPlaceholder")}
          accessibilityLabel={t("externalMcp.server.publicUrl")}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          testID="external-mcp-public-url-input"
        />
      </Field>
      {save.error ? (
        <InlineAlert
          size="sm"
          variant="error"
          title={t("externalMcp.server.saveFailed", { message: save.error.message })}
        />
      ) : null}
      <View style={styles.actions}>
        {status.publicUrl ? (
          <Button
            variant="secondary"
            style={styles.action}
            onPress={clear}
            disabled={save.isPending}
          >
            {t("externalMcp.server.clear")}
          </Button>
        ) : null}
        <Button
          variant="default"
          style={styles.action}
          onPress={submit}
          loading={save.isPending}
          disabled={save.isPending}
          testID="external-mcp-public-url-save"
        >
          {t("common.actions.save")}
        </Button>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  stack: { gap: theme.spacing[4] },
  actions: { flexDirection: "row", gap: theme.spacing[3] },
  action: { flex: 1 },
}));
