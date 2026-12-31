import type { AgentMcpServerStatus } from "@getpaseo/protocol/messages";
import { useCallback, useMemo } from "react";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  AdaptiveModalSheet,
  SheetHeaderIconButton,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";
import { useHostQuery } from "@/data/host-query";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { Theme } from "@/styles/theme";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const spinnerColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const SNAP_POINTS = ["50%", "85%"];

const STATUS_LABELS = {
  connected: { key: "agentMcp.connected", variant: "success" },
  failed: { key: "agentMcp.failed", variant: "error" },
  "needs-auth": { key: "agentMcp.needsAuth", variant: "warning" },
  pending: { key: "agentMcp.pending", variant: "warning" },
  disabled: { key: "agentMcp.disabled", variant: "muted" },
} as const satisfies Record<string, { key: string; variant: StatusBadgeVariant }>;

export function AgentMcpServersSheet({
  serverId,
  agentId,
  visible,
  onClose,
}: {
  serverId: string;
  agentId: string;
  visible: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const client = useHostRuntimeClient(serverId);
  const online = useHostRuntimeIsConnected(serverId);
  const canReconnect = useSessionStore((state) => {
    const permissions = state.sessions[serverId]?.serverInfo?.permissions;
    return permissions === undefined || permissions.includes("workspace.write");
  });
  const queryKey = ["agentMcpServers", serverId, agentId] as const;
  const servers = useHostQuery({
    serverId,
    queryKey,
    read: (hostClient) => hostClient.listAgentMcpServers(agentId),
    enabled: visible,
    dataShape: "value",
    staleTimeMs: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const reconnect = useMutation({
    mutationFn: (serverName: string) => {
      if (!client || !online) throw new Error(t("workspace.terminal.hostDisconnected"));
      return client.reconnectAgentMcpServer(agentId, serverName);
    },
    onSuccess: async (result) => {
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, result);
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  const { isFetching, refetch } = servers;
  const { isPending } = reconnect;
  const refresh = useCallback(() => void refetch(), [refetch]);
  const header = useMemo<SheetHeader>(
    () => ({
      title: t("agentMcp.title"),
      actions: (
        <SheetHeaderIconButton
          icon={RotateCw}
          label={t("agentMcp.refresh")}
          onPress={refresh}
          busy={isFetching}
          disabled={!online || isPending || isFetching}
        />
      ),
    }),
    [isFetching, isPending, online, refresh, t],
  );

  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      snapPoints={SNAP_POINTS}
      desktopMaxWidth={480}
      testID="agent-mcp-servers-sheet"
    >
      {!online && <Text style={styles.muted}>{t("workspace.terminal.hostDisconnected")}</Text>}
      {servers.isLoading && <ThemedLoadingSpinner uniProps={spinnerColor} />}
      {servers.error && (
        <Text accessibilityLiveRegion="polite" style={styles.error}>
          {t("agentMcp.loadFailed")}
          {"\n"}
          {servers.error.message}
        </Text>
      )}
      {servers.data?.length === 0 && !servers.isFetching && !servers.isError && (
        <Text style={styles.muted}>{t("agentMcp.empty")}</Text>
      )}
      {servers.data?.map((server, index) => (
        <McpServerRow
          key={server.name}
          server={server}
          hasDivider={index > 0}
          onReconnect={canReconnect ? reconnect.mutate : undefined}
          reconnecting={isPending && reconnect.variables === server.name}
          disabled={!online || isPending || isFetching}
          error={reconnect.variables === server.name ? reconnect.error : null}
        />
      ))}
    </AdaptiveModalSheet>
  );
}

function McpServerRow({
  server: { name, status },
  hasDivider,
  onReconnect,
  reconnecting,
  disabled,
  error,
}: {
  server: AgentMcpServerStatus;
  hasDivider: boolean;
  onReconnect?: (serverName: string) => void;
  reconnecting: boolean;
  disabled: boolean;
  error: Error | null;
}) {
  const { t } = useTranslation();
  const reconnect = useCallback(() => onReconnect?.(name), [onReconnect, name]);
  const display = Object.hasOwn(STATUS_LABELS, status)
    ? STATUS_LABELS[status as keyof typeof STATUS_LABELS]
    : undefined;
  return (
    <View style={[styles.row, hasDivider && styles.rowBorder]}>
      <View style={styles.controls}>
        <View style={styles.details}>
          <Text style={styles.name}>{name}</Text>
          <StatusBadge
            label={display ? t(display.key) : status}
            variant={display?.variant}
            size="xs"
          />
        </View>
        {onReconnect && (
          <Button
            variant="outline"
            accessibilityLabel={t("agentMcp.reconnectServer", { name })}
            loading={reconnecting}
            disabled={disabled}
            onPress={reconnect}
          >
            {t("agentMcp.reconnect")}
          </Button>
        )}
      </View>
      {error && (
        <Text accessibilityLiveRegion="polite" style={styles.error}>
          {t("agentMcp.reconnectFailed")}
          {"\n"}
          {error.message}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  controls: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  details: {
    flex: 1,
    minWidth: 0,
    alignItems: "flex-start",
    gap: theme.spacing[1],
  },
  row: {
    paddingVertical: theme.spacing[3],
    gap: theme.spacing[2],
  },
  rowBorder: {
    borderTopWidth: 1,
    borderColor: theme.colors.border,
  },
  name: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  muted: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  error: {
    color: theme.colors.statusDanger,
    fontSize: theme.fontSize.base,
  },
}));
