import { useCallback, useMemo, useState, type ReactNode } from "react";
import { View } from "react-native";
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
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@/components/settings";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";
import { useFetchQuery } from "@/data/query";
import type { McpServerConfigPatch, McpServerModel } from "./model";
import { useCopy } from "./parts";
import { mcpUrlKind } from "./presentation";

const NO_TUNNEL = "none";

function serverBadge(
  enabled: boolean,
  t: TFunction,
): { label: string; variant: StatusBadgeVariant } {
  if (enabled) {
    return { label: t("mcpServer.server.statusListening"), variant: "success" };
  }
  return { label: t("mcpServer.server.statusStopped"), variant: "muted" };
}

/** Enable toggle, live status badge, and active MCP URLs with Copy buttons. */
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
  const badge = serverBadge(status.enabled, t);
  const statusBadge = useMemo(
    () => (
      <StatusBadge
        size="xs"
        label={badge.label}
        variant={badge.variant}
        testID="mcp-server-status"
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
          <SettingsRow hint={t("mcpServer.urls.none")} />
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

/** Optional tunnel and optional reverse-proxy public URL. */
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
  const [editingPublicUrl, setEditingPublicUrl] = useState(false);
  const openPublicUrl = useCallback(() => setEditingPublicUrl(true), []);
  const closePublicUrl = useCallback(() => setEditingPublicUrl(false), []);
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
        <TunnelRow model={model} status={status} providers={providers} />
        <SettingsDetailRow
          label={t("mcpServer.server.publicUrl")}
          hint={t("mcpServer.server.publicUrlHint")}
          summary={status.publicUrl ?? t("mcpServer.server.publicUrlNone")}
          onPress={openPublicUrl}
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
      <PublicUrlSheet
        model={model}
        status={status}
        visible={editingPublicUrl}
        onClose={closePublicUrl}
      />
    </SettingsSection>
  );
}

/** Whether tokens or sign-in is on. A tunnel needs one of them. */
function isAuthenticated(status: McpServerStatus): boolean {
  return status.auth.bearerTokens || status.auth.oauth === true;
}

/** What the tunnel row says under its label: auth-required notice, saved-while-stopped, live URL, or progress. */
function tunnelHint(status: McpServerStatus, t: TFunction): string {
  if (!isAuthenticated(status)) {
    return t("mcpServer.server.tunnelRequiresAuth");
  }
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
  const open = !isAuthenticated(status);
  const blockedByNoAuth = open && current === NO_TUNNEL;
  const options = useMemo(() => {
    const list = [{ value: NO_TUNNEL, label: t("mcpServer.server.tunnelNone") }];
    if (!open) {
      for (const provider of providers.data ?? []) {
        list.push({ value: provider.id, label: provider.label });
      }
    }
    // A provider that is saved while loading, while auth is off, or from an unloaded plugin
    // stays selectable so it remains visible and can be cleared.
    if (!list.some((option) => option.value === current)) {
      list.push({ value: current, label: current });
    }
    return list;
  }, [current, open, providers.data, t]);
  const tunnelError =
    status.tunnel?.state === "error" && status.tunnel.error
      ? t("mcpServer.server.tunnelError", { message: status.tunnel.error })
      : undefined;
  return (
    <SettingsSelect
      label={t("mcpServer.server.tunnel")}
      hint={
        !blockedByNoAuth && providers.isPending
          ? t("mcpServer.server.tunnelLoading")
          : tunnelHint(status, t)
      }
      value={choose.isPending && choose.variables ? choose.variables : current}
      options={options}
      onValueChange={choose.mutate}
      disabled={choose.isPending || blockedByNoAuth}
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
}));
