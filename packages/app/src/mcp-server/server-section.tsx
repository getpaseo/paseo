import { useCallback, useMemo, useState, type ReactNode } from "react";
import { View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { McpServerStatus } from "@getpaseo/protocol/messages";
import type { TunnelProviderInfo } from "@getpaseo/protocol/tunnels";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import {
  SettingsAction,
  SettingsAddRow,
  SettingsCard,
  SettingsRow,
  SettingsRowMenu,
  SettingsSection,
  SettingsSwitch,
  type SettingsRowHintStatus,
} from "@/components/settings";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { DropdownTrigger } from "@/components/ui/dropdown-trigger";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";
import { useHostQuery } from "@/data/host-query";
import { TunnelProviderMenuItems, type TunnelProvidersLoad } from "@/tunnels/provider-picker";
import { useMcpServer } from "./host";
import type { McpServerConfigPatch, McpServerModel } from "./model";
import { useCopy } from "./parts";
import { customMcpUrl, hostMcpUrls, mcpUrlKind, tunnelView, type TunnelView } from "./presentation";

function serverBadge(
  enabled: boolean,
  t: TFunction,
): { label: string; variant: StatusBadgeVariant } {
  if (enabled) {
    return { label: t("mcpServer.server.statusListening"), variant: "success" };
  }
  return { label: t("mcpServer.server.statusStopped"), variant: "muted" };
}

/** The enable toggle and the live status badge. */
export function ServerSection({
  model,
  status,
}: {
  model: McpServerModel;
  status: McpServerStatus;
}) {
  const { t } = useTranslation();
  const offline = useMcpServer(model).host !== "online";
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

  return (
    <SettingsSection title={t("mcpServer.server.section")}>
      <SettingsCard>
        <SettingsSwitch
          label={t("mcpServer.server.enable")}
          hint={t("mcpServer.server.enableHint")}
          labelAccessory={statusBadge}
          value={enabled}
          onValueChange={offline || configure.isPending ? undefined : setEnabled}
          disabled={offline || configure.isPending}
          error={
            configure.error
              ? t("mcpServer.server.saveFailed", { message: configure.error.message })
              : undefined
          }
          testID="mcp-server-enabled"
        />
      </SettingsCard>
    </SettingsSection>
  );
}

/** Every address a client can use: this host's own URLs, the tunnel, and the custom URL. */
export function UrlsSection({
  serverId,
  model,
  status,
}: {
  serverId: string;
  model: McpServerModel;
  status: McpServerStatus;
}) {
  const { t } = useTranslation();
  const [editingCustomUrl, setEditingCustomUrl] = useState(false);
  const openCustomUrl = useCallback(() => setEditingCustomUrl(true), []);
  const closeCustomUrl = useCallback(() => setEditingCustomUrl(false), []);
  const hostUrls = hostMcpUrls(status);

  return (
    <SettingsSection title={t("mcpServer.urls.section")}>
      <SettingsCard testID="mcp-server-urls">
        {hostUrls.length === 0 ? (
          <SettingsRow hint={t("mcpServer.urls.none")} />
        ) : (
          hostUrls.map((url) => <HostUrlRow key={url} status={status} url={url} />)
        )}
        <TunnelRow serverId={serverId} model={model} status={status} />
        <CustomUrlRow model={model} status={status} onEdit={openCustomUrl} />
      </SettingsCard>
      <CustomUrlSheet
        model={model}
        status={status}
        visible={editingCustomUrl}
        onClose={closeCustomUrl}
      />
    </SettingsSection>
  );
}

function HostUrlRow({ status, url }: { status: McpServerStatus; url: string }) {
  const { t } = useTranslation();
  const copy = useCopy();
  const onCopy = useCallback(() => copy(url), [copy, url]);
  return (
    <SettingsAction
      label={url}
      hint={t(
        mcpUrlKind(status, url) === "local" ? "mcpServer.urls.local" : "mcpServer.urls.network",
      )}
      actionLabel={t("common.actions.copy")}
      onPress={onCopy}
      testID="mcp-server-url"
    />
  );
}

function useTunnelProviders(serverId: string) {
  const providers = useHostQuery({
    serverId,
    queryKey: ["mcp-server-tunnel-providers", serverId],
    read: async (hostClient) => (await hostClient.listTunnelProviders()).providers,
    staleTimeMs: 30_000,
    dataShape: "list",
  });
  const load = useMemo<TunnelProvidersLoad>(() => {
    if (providers.isError) return { status: "error", message: providers.error.message };
    if (!providers.data) return { status: "loading" };
    return { status: "ready", providers: providers.data };
  }, [providers.data, providers.error, providers.isError]);
  const { refetch } = providers;
  const retry = useCallback(() => {
    void refetch();
  }, [refetch]);
  return { load, retry, list: providers.data };
}

function providerLabel(
  providers: readonly TunnelProviderInfo[] | undefined,
  providerId: string,
): string {
  return providers?.find((provider) => provider.id === providerId)?.label ?? providerId;
}

interface TunnelRowContent {
  label: string;
  hint: string;
  hintStatus?: SettingsRowHintStatus;
  error?: string;
}

function tunnelRowContent(view: TunnelView, provider: string, t: TFunction): TunnelRowContent {
  const label = t("mcpServer.urls.tunnel");
  switch (view.kind) {
    case "none":
      return {
        label,
        hint: t(
          view.requiresAuth ? "mcpServer.urls.tunnelRequiresAuth" : "mcpServer.urls.tunnelHint",
        ),
      };
    case "waiting":
      return { label, hint: t("mcpServer.urls.tunnelOpensWhenOn", { provider }) };
    case "connecting":
      return {
        label: view.url ?? label,
        hint: t(
          view.reconnecting
            ? "mcpServer.urls.tunnelReconnecting"
            : "mcpServer.urls.tunnelConnecting",
        ),
        hintStatus: "busy",
      };
    case "ready":
      return {
        label: view.url,
        hint: view.ephemeral ? t("mcpServer.urls.tunnelEphemeral", { provider }) : provider,
      };
    case "failed":
      return {
        label,
        hint: t("mcpServer.urls.tunnelFailed"),
        error: view.error ?? undefined,
      };
  }
}

/**
 * The tunnel in every state: a provider picker when none is set, then connecting, the HTTPS URL,
 * or the provider's error with Retry. The menu stops a tunnel in any state.
 */
function TunnelRow({
  serverId,
  model,
  status,
}: {
  serverId: string;
  model: McpServerModel;
  status: McpServerStatus;
}) {
  const { t } = useTranslation();
  const offline = useMcpServer(model).host !== "online";
  const copy = useCopy();
  const providers = useTunnelProviders(serverId);
  const choose = useMutation({
    mutationFn: (tunnelProviderId: string | null) => model.configure({ tunnelProviderId }),
  });
  const { mutate } = choose;
  const selectProvider = useCallback(
    (tunnelProviderId: string) => {
      if (!offline) mutate(tunnelProviderId);
    },
    [mutate, offline],
  );
  const stop = useCallback(() => {
    if (!offline) mutate(null);
  }, [mutate, offline]);

  const saved = tunnelView(status);
  // From the moment a provider is chosen or retried, the row shows the tunnel connecting.
  const openingProviderId = choose.isPending ? (choose.variables ?? null) : null;
  const view: TunnelView =
    openingProviderId && (saved.kind === "none" || saved.kind === "failed")
      ? { kind: "connecting", providerId: openingProviderId, url: null, reconnecting: false }
      : saved;
  const failedProviderId = view.kind === "failed" ? view.providerId : null;
  const readyUrl = view.kind === "ready" ? view.url : null;
  const retry = useCallback(() => {
    if (failedProviderId) mutate(failedProviderId);
  }, [failedProviderId, mutate]);
  const copyUrl = useCallback(() => {
    if (readyUrl) copy(readyUrl);
  }, [copy, readyUrl]);

  const content = tunnelRowContent(
    view,
    view.kind === "none" ? "" : providerLabel(providers.list, view.providerId),
    t,
  );
  const error = choose.error
    ? t("mcpServer.server.saveFailed", { message: choose.error.message })
    : content.error;

  return (
    <SettingsRow
      label={content.label}
      hint={content.hint}
      hintStatus={content.hintStatus}
      error={error}
      errorTestID="mcp-server-tunnel-error"
      testID="mcp-server-tunnel"
    >
      {view.kind === "none" ? (
        <DropdownMenu key={offline ? "offline" : "online"}>
          <DropdownTrigger
            disabled={offline || view.requiresAuth}
            accessibilityRole="button"
            accessibilityLabel={t("mcpServer.urls.tunnelAdd")}
            testID="mcp-server-tunnel-add"
          >
            {t("mcpServer.urls.tunnelAdd")}
          </DropdownTrigger>
          <DropdownMenuContent side="bottom" align="end" width={280}>
            <TunnelProviderMenuItems
              load={providers.load}
              disabled={offline || choose.isPending}
              onRetry={providers.retry}
              onSelect={selectProvider}
              testID="mcp-server-tunnel"
            />
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <View style={styles.trailing}>
          {view.kind === "ready" ? (
            <Button variant="outline" onPress={copyUrl} testID="mcp-server-tunnel-copy">
              {t("common.actions.copy")}
            </Button>
          ) : null}
          {view.kind === "failed" ? (
            <Button
              variant="outline"
              onPress={retry}
              disabled={offline || choose.isPending}
              testID="mcp-server-tunnel-retry"
            >
              {t("common.actions.retry")}
            </Button>
          ) : null}
          <SettingsRowMenu
            key={offline ? "offline" : "online"}
            label={t("mcpServer.urls.tunnelActions")}
            disabled={offline || choose.isPending}
            testID="mcp-server-tunnel-menu"
          >
            <DropdownMenuItem disabled={offline} onSelect={stop} testID="mcp-server-tunnel-stop">
              {t("mcpServer.urls.tunnelStop")}
            </DropdownMenuItem>
          </SettingsRowMenu>
        </View>
      )}
    </SettingsRow>
  );
}

/** The owner's own address in front of this host: an add row until set, then the URL. */
function CustomUrlRow({
  model,
  status,
  onEdit,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  onEdit(): void;
}) {
  const { t } = useTranslation();
  const offline = useMcpServer(model).host !== "online";
  const copy = useCopy();
  const remove = useMutation({
    mutationFn: () => model.configure({ publicUrl: null }),
  });
  const { mutate } = remove;
  const removeUrl = useCallback(() => mutate(), [mutate]);
  // While the server is off there is no MCP URL yet, so the row shows the address the owner saved.
  const mcpUrl = customMcpUrl(status);
  const copyUrl = useCallback(() => {
    if (mcpUrl) copy(mcpUrl);
  }, [copy, mcpUrl]);

  if (!status.publicUrl) {
    return (
      <SettingsAddRow
        label={t("mcpServer.urls.customUrlAdd")}
        onPress={onEdit}
        disabled={offline}
        testID="mcp-server-public-url-add"
      />
    );
  }
  return (
    <SettingsRow
      label={mcpUrl ?? status.publicUrl}
      hint={t("mcpServer.urls.customUrl")}
      error={
        remove.error
          ? t("mcpServer.server.saveFailed", { message: remove.error.message })
          : undefined
      }
      testID="mcp-server-public-url"
    >
      <View style={styles.trailing}>
        {mcpUrl ? (
          <Button variant="outline" onPress={copyUrl} testID="mcp-server-public-url-copy">
            {t("common.actions.copy")}
          </Button>
        ) : null}
        <SettingsRowMenu
          key={offline ? "offline" : "online"}
          label={t("mcpServer.urls.customUrlActions")}
          disabled={offline || remove.isPending}
          testID="mcp-server-public-url-menu"
        >
          <DropdownMenuItem
            disabled={offline}
            onSelect={onEdit}
            testID="mcp-server-public-url-edit"
          >
            {t("mcpServer.urls.customUrlEdit")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={offline}
            onSelect={removeUrl}
            testID="mcp-server-public-url-remove"
          >
            {t("mcpServer.urls.customUrlRemove")}
          </DropdownMenuItem>
        </SettingsRowMenu>
      </View>
    </SettingsRow>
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

function CustomUrlSheet({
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
      title={t("mcpServer.urls.customUrl")}
      visible={visible}
      onClose={onClose}
      testID="mcp-server-public-url-sheet"
    >
      <CustomUrlForm model={model} status={status} onDone={onClose} />
    </EditSheet>
  );
}

function CustomUrlForm({
  model,
  status,
  onDone,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  onDone(): void;
}) {
  const { t } = useTranslation();
  const offline = useMcpServer(model).host !== "online";
  const [url, setUrl] = useState(status.publicUrl ?? "");
  const save = useMutation({
    mutationFn: (publicUrl: string | null) => model.configure({ publicUrl }),
    onSuccess: onDone,
  });
  const { mutate } = save;
  const submit = useCallback(() => mutate(url.trim() || null), [mutate, url]);
  return (
    <View style={styles.stack}>
      {offline ? (
        <InlineAlert
          size="sm"
          variant="warning"
          title={t("mcpServer.unavailable")}
          testID="mcp-server-public-url-offline"
        />
      ) : null}
      <Field label={t("mcpServer.urls.customUrl")} hint={t("mcpServer.urls.customUrlHint")}>
        <FormTextInput
          initialValue={status.publicUrl ?? ""}
          onChangeText={setUrl}
          placeholder={t("mcpServer.urls.customUrlPlaceholder")}
          accessibilityLabel={t("mcpServer.urls.customUrl")}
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
      <Button
        variant="default"
        onPress={submit}
        loading={save.isPending}
        disabled={offline || save.isPending}
        testID="mcp-server-public-url-save"
      >
        {t("common.actions.save")}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  stack: { gap: theme.spacing[4] },
  trailing: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
}));
