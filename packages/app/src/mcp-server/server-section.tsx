import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { McpServerStatus } from "@getpaseo/protocol/messages";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import {
  SettingsAction,
  SettingsCard,
  SettingsDetailRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@/components/settings";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";
import { useFetchQuery } from "@/data/query";
import { settingsStyles } from "@/styles/settings";
import type { McpServerConfigPatch, McpServerModel } from "./model";
import { useCopy } from "./parts";
import { mcpUrlKind, parsePort } from "./presentation";

const NO_TUNNEL = "none";

function listenerBadge(
  listener: McpServerStatus["listener"],
  t: TFunction,
): { label: string; variant: StatusBadgeVariant } {
  if (listener.state === "listening") {
    return { label: t("mcpServer.server.statusListening"), variant: "success" };
  }
  if (listener.state === "error") {
    return { label: t("mcpServer.server.statusError"), variant: "error" };
  }
  return { label: t("mcpServer.server.statusStopped"), variant: "muted" };
}

/** Enable toggle, live listener status, and active MCP URLs with Copy buttons. */
export function ServerSection({
  model,
  status,
}: {
  model: McpServerModel;
  status: McpServerStatus;
}) {
  const { t } = useTranslation();
  const configure = useMutation({
    mutationFn: (patch: McpServerConfigPatch) => model.configure(patch),
  });
  const { mutate } = configure;
  const setEnabled = useCallback((enabled: boolean) => mutate({ enabled }), [mutate]);
  const enabled =
    configure.isPending && configure.variables?.enabled !== undefined
      ? configure.variables.enabled
      : status.enabled;
  const { listener } = status;
  const badge = listenerBadge(listener, t);
  const statusBadge = useMemo(
    () => (
      <StatusBadge
        size="xs"
        label={badge.label}
        variant={badge.variant}
        testID="mcp-server-listener-status"
      />
    ),
    [badge.label, badge.variant],
  );
  const ephemeral = status.tunnel?.state === "ready" && status.tunnel.stability === "ephemeral";

  return (
    <SettingsSection title={t("mcpServer.server.section")}>
      <SettingsCard>
        <SettingsSwitch
          label={t("mcpServer.server.enable")}
          hint={t("mcpServer.server.enableHint")}
          labelAccessory={statusBadge}
          value={enabled}
          onValueChange={configure.isPending ? undefined : setEnabled}
          error={
            configure.error
              ? t("mcpServer.server.saveFailed", { message: configure.error.message })
              : undefined
          }
          testID="mcp-server-enabled"
        />
      </SettingsCard>
      {listener.state === "error" && listener.error ? (
        <InlineAlert
          size="sm"
          variant="error"
          title={t("mcpServer.server.listenerError", { message: listener.error })}
          testID="mcp-server-listener-error"
        />
      ) : null}
      {ephemeral ? (
        <InlineAlert
          size="sm"
          variant="warning"
          title={t("mcpServer.server.tunnelEphemeral")}
          testID="mcp-server-ephemeral"
        />
      ) : null}
      <SettingsCard testID="mcp-server-urls">
        {status.mcpUrls.length === 0 ? (
          <View style={settingsStyles.row}>
            <Text style={styles.emptyText}>{t("mcpServer.urls.none")}</Text>
          </View>
        ) : (
          status.mcpUrls.map((url) => <UrlRow key={url} status={status} url={url} />)
        )}
      </SettingsCard>
    </SettingsSection>
  );
}

function UrlRow({ status, url }: { status: McpServerStatus; url: string }) {
  const { t } = useTranslation();
  const copy = useCopy();
  const onCopy = useCallback(() => copy(url), [copy, url]);
  return (
    <SettingsAction
      label={url}
      hint={t(`mcpServer.urls.${mcpUrlKind(status, url)}`)}
      actionLabel={t("common.actions.copy")}
      onPress={onCopy}
      testID="mcp-server-url"
    />
  );
}

/** Listen host/port, optional tunnel, and optional reverse-proxy public URL. */
export function NetworkSection({
  serverId,
  model,
  status,
}: {
  serverId: string;
  model: McpServerModel;
  status: McpServerStatus;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState<"listener" | "publicUrl" | null>(null);
  const editListener = useCallback(() => setEditing("listener"), []);
  const editPublicUrl = useCallback(() => setEditing("publicUrl"), []);
  const stopEditing = useCallback(() => setEditing(null), []);
  const { listener } = status;
  const providers = useFetchQuery({
    queryKey: ["mcp-server-tunnel-providers", serverId],
    queryFn: () => model.listTunnelProviders(),
    staleTimeMs: 30_000,
    dataShape: "list",
  });
  const retryProviders = useCallback(() => {
    void providers.refetch();
  }, [providers]);

  return (
    <SettingsSection title={t("mcpServer.network.section")}>
      <SettingsCard>
        <SettingsDetailRow
          label={t("mcpServer.server.listener")}
          hint={
            listener.state === "error" && listener.error
              ? t("mcpServer.server.listenerError", { message: listener.error })
              : t("mcpServer.server.listenerHint")
          }
          hintStatus={listener.state === "error" ? "error" : undefined}
          summary={`${listener.host}:${listener.port}`}
          onPress={editListener}
          testID="mcp-server-listener"
        />
        <TunnelRow model={model} status={status} providers={providers} />
        <SettingsDetailRow
          label={t("mcpServer.server.publicUrl")}
          hint={t("mcpServer.server.publicUrlHint")}
          summary={status.publicUrl ?? t("mcpServer.server.publicUrlNone")}
          onPress={editPublicUrl}
          testID="mcp-server-public-url"
        />
      </SettingsCard>
      {providers.isError ? (
        <InlineAlert
          size="sm"
          variant="error"
          title={t("mcpServer.server.tunnelLoadFailed", { message: providers.error.message })}
          testID="mcp-server-tunnel-error"
        >
          <View style={styles.retryRow}>
            <Button
              variant="outline"
              size="sm"
              loading={providers.isFetching}
              onPress={retryProviders}
              testID="mcp-server-tunnel-retry"
            >
              {t("common.actions.retry")}
            </Button>
          </View>
        </InlineAlert>
      ) : null}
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

/** What the tunnel row says under its label: saved-while-stopped, live URL, or progress. */
function tunnelHint(status: McpServerStatus, t: TFunction): string {
  const { tunnel } = status;
  if (!tunnel || tunnel.state === "error") {
    return t("mcpServer.server.tunnelHint");
  }
  if (!status.enabled || tunnel.state === "closed") {
    return t("mcpServer.server.tunnelSavedStopped");
  }
  if (tunnel.state === "ready" && tunnel.url) return tunnel.url;
  return t("mcpServer.server.tunnelStarting");
}

function TunnelRow({
  model,
  status,
  providers,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  providers: ReturnType<
    typeof useFetchQuery<Awaited<ReturnType<McpServerModel["listTunnelProviders"]>>>
  >;
}) {
  const { t } = useTranslation();
  const choose = useMutation({
    mutationFn: (providerId: string) =>
      model.configure({ tunnelProviderId: providerId === NO_TUNNEL ? null : providerId }),
  });
  const current = status.tunnel?.providerId ?? NO_TUNNEL;
  const options = useMemo(() => {
    const list = [{ value: NO_TUNNEL, label: t("mcpServer.server.tunnelNone") }];
    for (const provider of providers.data ?? []) {
      list.push({ value: provider.id, label: provider.label });
    }
    // A provider that is saved while loading or from an unloaded plugin stays selectable so it
    // remains visible and can be cleared.
    if (!list.some((option) => option.value === current)) {
      list.push({ value: current, label: current });
    }
    return list;
  }, [current, providers.data, t]);
  const tunnelError =
    status.tunnel?.state === "error" && status.tunnel.error
      ? t("mcpServer.server.tunnelError", { message: status.tunnel.error })
      : undefined;
  return (
    <SettingsSelect
      label={t("mcpServer.server.tunnel")}
      hint={providers.isPending ? t("mcpServer.server.tunnelLoading") : tunnelHint(status, t)}
      value={choose.isPending && choose.variables ? choose.variables : current}
      options={options}
      onValueChange={choose.mutate}
      disabled={choose.isPending}
      error={
        choose.error
          ? t("mcpServer.server.saveFailed", { message: choose.error.message })
          : tunnelError
      }
      testID="mcp-server-tunnel"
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
  model: McpServerModel;
  status: McpServerStatus;
  visible: boolean;
  onClose(): void;
}) {
  const { t } = useTranslation();
  return (
    <EditSheet
      title={t("mcpServer.server.listener")}
      visible={visible}
      onClose={onClose}
      testID="mcp-server-listener-sheet"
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
  model: McpServerModel;
  status: McpServerStatus;
  onDone(): void;
}) {
  const { t } = useTranslation();
  const [host, setHost] = useState(status.listener.host);
  const [portText, setPortText] = useState(String(status.listener.port));
  const [invalidPort, setInvalidPort] = useState(false);
  const save = useMutation({
    mutationFn: (patch: McpServerConfigPatch) => model.configure(patch),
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
      <InlineAlert size="sm" variant="info" title={t("mcpServer.server.listenerHint")} />
      <Field label={t("mcpServer.server.host")}>
        <FormTextInput
          initialValue={status.listener.host}
          onChangeText={setHost}
          accessibilityLabel={t("mcpServer.server.host")}
          autoCapitalize="none"
          autoCorrect={false}
          testID="mcp-server-listener-host"
        />
      </Field>
      <Field
        label={t("mcpServer.server.port")}
        error={invalidPort ? t("mcpServer.server.invalidPort") : null}
      >
        <FormTextInput
          initialValue={String(status.listener.port)}
          onChangeText={setPortText}
          accessibilityLabel={t("mcpServer.server.port")}
          keyboardType="number-pad"
          invalid={invalidPort}
          testID="mcp-server-listener-port"
        />
      </Field>
      {save.error ? (
        <InlineAlert
          size="sm"
          variant="error"
          title={t("mcpServer.server.saveFailed", { message: save.error.message })}
        />
      ) : null}
      <Button
        variant="default"
        onPress={submit}
        loading={save.isPending}
        disabled={save.isPending}
        testID="mcp-server-listener-save"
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
  model: McpServerModel;
  status: McpServerStatus;
  visible: boolean;
  onClose(): void;
}) {
  const { t } = useTranslation();
  return (
    <EditSheet
      title={t("mcpServer.server.publicUrl")}
      visible={visible}
      onClose={onClose}
      testID="mcp-server-public-url-sheet"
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
  model: McpServerModel;
  status: McpServerStatus;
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
      <InlineAlert size="sm" variant="info" title={t("mcpServer.server.publicUrlHint")} />
      <Field label={t("mcpServer.server.publicUrl")}>
        <FormTextInput
          initialValue={status.publicUrl ?? ""}
          onChangeText={setUrl}
          placeholder={t("mcpServer.server.publicUrlPlaceholder")}
          accessibilityLabel={t("mcpServer.server.publicUrl")}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          testID="mcp-server-public-url-input"
        />
      </Field>
      {save.error ? (
        <InlineAlert
          size="sm"
          variant="error"
          title={t("mcpServer.server.saveFailed", { message: save.error.message })}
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
            {t("mcpServer.server.clear")}
          </Button>
        ) : null}
        <Button
          variant="default"
          style={styles.action}
          onPress={submit}
          loading={save.isPending}
          disabled={save.isPending}
          testID="mcp-server-public-url-save"
        >
          {t("common.actions.save")}
        </Button>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  stack: { gap: theme.spacing[4] },
  retryRow: { flexDirection: "row", marginTop: theme.spacing[2] },
  actions: { flexDirection: "row", gap: theme.spacing[3] },
  action: { flex: 1 },
  emptyText: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
