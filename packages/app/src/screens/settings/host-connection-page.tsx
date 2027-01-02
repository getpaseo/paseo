import Plus from "lucide-react-native/icons/plus";
import Trash2 from "lucide-react-native/icons/trash";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { DropdownTrigger } from "@/components/ui/dropdown-trigger";
import { StatusBadge } from "@/components/ui/status-badge";
import { startDesktopDaemon, stopDesktopDaemon } from "@/desktop/daemon/desktop-daemon";
import { useDaemonStatus } from "@/desktop/hooks/use-daemon-status";
import { useDesktopSettings } from "@/desktop/settings/desktop-settings";
import { useIsConfirmedNotLocalDaemon, useIsLocalDaemon } from "@/hooks/use-is-local-daemon";
import { describeHostConnection } from "@/hosts/connection-display";
import {
  useHostMutations,
  useHostRemovalRevokesAccess,
  useHostRuntimeSnapshot,
  useHosts,
} from "@/runtime/host-runtime";
import { HostAppearanceSection } from "@/screens/settings/host-appearance-section";
import { HostConnectionError } from "@/screens/settings/host-page";
import { HOST_REMOVAL_COPY, useHostRemovalConfirmation } from "@/screens/settings/host-removal";
import { settingsStyles } from "@/styles/settings";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import type { HostConnection, HostProfile } from "@/types/host-connection";
import { formatLatency } from "@/utils/latency";

const ThemedPlus = withUnistyles(Plus);
const ThemedTrash2 = withUnistyles(Trash2);

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const destructiveColorMapping = (theme: Theme) => ({ color: theme.colors.destructive });

const addRouteIcon = <ThemedPlus size={ICON_SIZE.sm} uniProps={mutedColorMapping} />;
const removeHostIcon = <ThemedTrash2 size={ICON_SIZE.sm} uniProps={destructiveColorMapping} />;

function HostRouteRow({
  connection,
  isActive,
  isLocalHost,
  hosts,
  latencyMs,
  latencyLoading,
  latencyError,
  removeDisabled,
  onRemove,
}: {
  connection: HostConnection;
  isActive: boolean;
  isLocalHost: boolean;
  hosts: readonly HostProfile[];
  latencyMs: number | null | undefined;
  latencyLoading: boolean;
  latencyError: boolean;
  removeDisabled: boolean;
  onRemove: (connection: HostConnection) => void;
}) {
  const { t } = useTranslation();
  const { kind, endpoint } = describeHostConnection(connection, { isLocalHost, hosts }).detail;
  const title = t(`settings.host.connectionKinds.${kind}`);

  const latencyText = (() => {
    if (latencyLoading) return "...";
    if (latencyError) return t("settings.host.connections.timeout");
    if (latencyMs != null) return formatLatency(latencyMs);
    return "—";
  })();

  const handlePressRemove = useCallback(() => {
    onRemove(connection);
  }, [onRemove, connection]);

  const activeBadge = useMemo(
    () =>
      isActive ? (
        <StatusBadge label={t("settings.clientHosts.activeRoute")} variant="success" />
      ) : null,
    [isActive, t],
  );

  return (
    <SettingsRow
      label={title}
      labelAccessory={activeBadge}
      hint={endpoint}
      testID="client-host-route-row"
    >
      <View style={styles.routeTrailing}>
        <Text style={latencyError ? styles.latencyError : styles.latencyText}>{latencyText}</Text>
        <Button
          variant="outline"
          textStyle={styles.destructiveText}
          onPress={handlePressRemove}
          disabled={removeDisabled}
        >
          {t("settings.host.connections.removeAction")}
        </Button>
      </View>
    </SettingsRow>
  );
}

function ConnectionMenuItem({
  id,
  title,
  endpoint,
  selected,
  onSelect,
}: {
  id: string | null;
  title: string;
  endpoint?: string;
  selected: boolean;
  onSelect: (connectionId: string | null) => void;
}) {
  const select = useCallback(() => onSelect(id), [id, onSelect]);
  return (
    <DropdownMenuItem description={endpoint} selected={selected} onSelect={select}>
      {title}
    </DropdownMenuItem>
  );
}

function HostRoutesSection({
  host,
  isLocalHost,
  onAddHost,
}: {
  host: HostProfile;
  isLocalHost: boolean;
  onAddHost: () => void;
}) {
  const { t } = useTranslation();
  const hosts = useHosts();
  const { removeConnection, setHostConnectionSelection } = useHostMutations();
  const snapshot = useHostRuntimeSnapshot(host.serverId);
  const probeByConnectionId = snapshot?.probeByConnectionId ?? new Map();
  const activeConnectionId = snapshot?.activeConnectionId ?? null;
  const [isSelecting, setIsSelecting] = useState(false);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [pendingRemoveConnection, setPendingRemoveConnection] = useState<{
    connectionId: string;
    title: string;
  } | null>(null);
  const [isRemovingConnection, setIsRemovingConnection] = useState(false);
  const routeOptions = host.connections.map((connection) => {
    const { kind, endpoint } = describeHostConnection(connection, { isLocalHost, hosts }).detail;
    return { id: connection.id, title: t(`settings.host.connectionKinds.${kind}`), endpoint };
  });
  const selected = routeOptions.find((option) => option.id === host.manualConnectionId);
  const automaticLabel = t("settings.clientHosts.automaticRoute");
  const pickerLabel = selected?.endpoint ?? selected?.title ?? automaticLabel;

  const handleSelect = useCallback(
    (connectionId: string | null) => {
      if (connectionId === (host.manualConnectionId ?? null)) return;
      setSelectionError(null);
      setIsSelecting(true);
      void setHostConnectionSelection(host.serverId, connectionId)
        .catch((error: unknown) =>
          setSelectionError(error instanceof Error ? error.message : String(error)),
        )
        .finally(() => setIsSelecting(false));
    },
    [host.manualConnectionId, host.serverId, setHostConnectionSelection],
  );

  const removeConnectionHeader = useMemo<SheetHeader>(
    () => ({ title: t("settings.host.connections.removeTitle") }),
    [t],
  );

  const handleRequestRemove = useCallback(
    (connection: HostConnection) => {
      const { kind, endpoint } = describeHostConnection(connection, { isLocalHost, hosts }).detail;
      const kindLabel = t(`settings.host.connectionKinds.${kind}`);
      setPendingRemoveConnection({
        connectionId: connection.id,
        title: `${kindLabel} (${endpoint})`,
      });
    },
    [hosts, isLocalHost, t],
  );

  const handleCloseConfirm = useCallback(() => {
    if (isRemovingConnection) return;
    setPendingRemoveConnection(null);
  }, [isRemovingConnection]);

  const handleCancelConfirm = useCallback(() => {
    setPendingRemoveConnection(null);
  }, []);

  const handleConfirmRemove = useCallback(() => {
    if (!pendingRemoveConnection) return;
    const { connectionId } = pendingRemoveConnection;
    setIsRemovingConnection(true);
    void removeConnection(host.serverId, connectionId)
      .then(() => setPendingRemoveConnection(null))
      .catch((error) => {
        console.error("[HostConnection] Failed to remove connection", error);
        Alert.alert(
          t("settings.host.connections.removeErrorTitle"),
          t("settings.host.connections.removeErrorMessage"),
        );
      })
      .finally(() => setIsRemovingConnection(false));
  }, [pendingRemoveConnection, removeConnection, host.serverId, t]);

  const addRouteButton = useMemo(
    () => (
      <Button
        variant="ghost"
        leftIcon={addRouteIcon}
        onPress={onAddHost}
        testID="client-host-add-route"
      >
        {t("settings.clientHosts.addRoute")}
      </Button>
    ),
    [onAddHost, t],
  );

  return (
    <SettingsSection
      title={t("settings.clientHosts.routesTitle")}
      info={t("settings.clientHosts.routesInfo")}
      trailing={addRouteButton}
    >
      <SettingsCard testID="host-page-connections-card">
        {routeOptions.length > 1 || selected ? (
          <SettingsRow
            label={t("settings.clientHosts.routeSelection")}
            hint={isSelecting ? t("settings.clientHosts.switchingRoute") : undefined}
            error={
              selectionError
                ? t("settings.clientHosts.switchRouteError", { error: selectionError })
                : undefined
            }
            errorTestID="client-host-route-selection-error"
          >
            <DropdownMenu>
              <DropdownTrigger
                accessibilityRole="button"
                accessibilityLabel={`${t("settings.clientHosts.routeSelection")}, ${pickerLabel}`}
                disabled={isSelecting || isRemovingConnection}
                testID="client-host-route-selection"
              >
                {pickerLabel}
              </DropdownTrigger>
              <DropdownMenuContent side="bottom" align="end" width={270}>
                <ConnectionMenuItem
                  id={null}
                  title={automaticLabel}
                  selected={!selected}
                  onSelect={handleSelect}
                />
                {routeOptions.map((option) => (
                  <ConnectionMenuItem
                    key={option.id}
                    id={option.id}
                    title={option.title}
                    endpoint={option.endpoint}
                    selected={option.id === selected?.id}
                    onSelect={handleSelect}
                  />
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </SettingsRow>
        ) : null}
        {host.connections.map((conn) => {
          const shouldProbe = !selected || selected.id === conn.id;
          const probe = shouldProbe ? probeByConnectionId.get(conn.id) : undefined;
          return (
            <HostRouteRow
              key={conn.id}
              connection={conn}
              isActive={snapshot?.connectionStatus === "online" && activeConnectionId === conn.id}
              isLocalHost={isLocalHost}
              hosts={hosts}
              latencyMs={probe?.status === "available" ? probe.latencyMs : undefined}
              latencyLoading={shouldProbe && (!probe || probe.status === "pending")}
              latencyError={probe?.status === "unavailable" && !snapshot?.helloRejection}
              removeDisabled={isSelecting}
              onRemove={handleRequestRemove}
            />
          );
        })}
      </SettingsCard>

      {pendingRemoveConnection ? (
        <AdaptiveModalSheet
          header={removeConnectionHeader}
          visible
          onClose={handleCloseConfirm}
          testID="remove-connection-confirm-modal"
        >
          <Text style={styles.confirmText}>
            {t("settings.host.connections.removeMessage", {
              name: pendingRemoveConnection.title,
            })}
          </Text>
          <View style={styles.confirmActions}>
            <Button
              variant="secondary"
              style={FLEX_1_STYLE}
              onPress={handleCancelConfirm}
              disabled={isRemovingConnection}
            >
              {t("common.actions.cancel")}
            </Button>
            <Button
              variant="destructive"
              style={FLEX_1_STYLE}
              onPress={handleConfirmRemove}
              disabled={isRemovingConnection}
              testID="remove-connection-confirm"
            >
              {t("settings.host.connections.removeAction")}
            </Button>
          </View>
        </AdaptiveModalSheet>
      ) : null}
    </SettingsSection>
  );
}

function RemoveHostSection({
  host,
  isLocalDaemon,
  onRemoved,
}: {
  host: HostProfile;
  isLocalDaemon: boolean;
  onRemoved: () => void;
}) {
  const { t } = useTranslation();
  const { removeHost } = useHostMutations();
  const { updateSettings } = useDesktopSettings();
  const { data: daemonStatusData, setStatus } = useDaemonStatus();
  const [isRemoving, setIsRemoving] = useState(false);
  const daemonStatus = daemonStatusData?.status ?? null;
  const revokesAccess = useHostRemovalRevokesAccess(host.serverId);
  const isConfirmedNotLocalDaemon = useIsConfirmedNotLocalDaemon(host.serverId);
  const {
    kind,
    isOpen: isConfirming,
    open: openConfirmation,
    close: closeConfirmation,
    confirm,
  } = useHostRemovalConfirmation({
    revokesAccess,
    isLocalDaemon,
    isConfirmedNotLocalDaemon,
    stopsOwnedDaemon: isLocalDaemon && daemonStatus?.ownedByDesktop === true,
  });
  const copy = HOST_REMOVAL_COPY[kind];

  const removeHostHeader = useMemo<SheetHeader>(
    () => ({ title: t(copy.confirmTitle) }),
    [copy.confirmTitle, t],
  );

  const handleCloseConfirm = useCallback(() => {
    if (isRemoving) return;
    closeConfirmation();
  }, [closeConfirmation, isRemoving]);

  const rollbackLocalhostRemoval = useCallback(
    async (shouldRestartDaemon: boolean) => {
      await updateSettings({ daemon: { manageBuiltInDaemon: true } });
      if (!shouldRestartDaemon) return;
      setStatus(await startDesktopDaemon());
    },
    [setStatus, updateSettings],
  );

  const handleConfirmRemove = useCallback(() => {
    if (!confirm()) return;
    setIsRemoving(true);
    const remove = async () => {
      let didDisableDaemonManagement = false;
      let didStopDaemon = false;
      if (isLocalDaemon) {
        try {
          await updateSettings({ daemon: { manageBuiltInDaemon: false } });
          didDisableDaemonManagement = true;
          if (daemonStatus?.status === "running" && daemonStatus.ownedByDesktop) {
            setStatus(await stopDesktopDaemon("host_remove"));
            didStopDaemon = true;
          }
          await removeHost(host.serverId);
        } catch (error) {
          if (didDisableDaemonManagement) {
            try {
              await rollbackLocalhostRemoval(didStopDaemon);
            } catch (rollbackError) {
              console.error(
                "[HostConnection] Failed to roll back localhost removal",
                rollbackError,
              );
            }
          }
          throw error;
        }
        return;
      }
      await removeHost(host.serverId);
    };
    void remove()
      .then(() => {
        closeConfirmation();
        onRemoved();
        return;
      })
      .catch((error) => {
        console.error("[HostConnection] Failed to remove host", error);
        Alert.alert(
          t("settings.host.daemon.remove.errorTitle"),
          isLocalDaemon
            ? t("settings.host.daemon.remove.localErrorMessage")
            : t("settings.host.daemon.remove.errorMessage"),
        );
      })
      .finally(() => setIsRemoving(false));
  }, [
    closeConfirmation,
    confirm,
    daemonStatus,
    host.serverId,
    isLocalDaemon,
    onRemoved,
    removeHost,
    rollbackLocalhostRemoval,
    setStatus,
    t,
    updateSettings,
  ]);

  return (
    <SettingsSection
      title={t("settings.host.daemon.dangerZone")}
      testID="host-page-remove-host-card"
    >
      <SettingsCard>
        <SettingsRow label={t(copy.title)} hint={t(copy.hint)}>
          <Button
            variant="outline"
            leftIcon={removeHostIcon}
            textStyle={styles.destructiveText}
            onPress={openConfirmation}
            testID="host-page-remove-host-button"
          >
            {t(copy.action)}
          </Button>
        </SettingsRow>
      </SettingsCard>

      {isConfirming ? (
        <AdaptiveModalSheet
          header={removeHostHeader}
          visible
          onClose={handleCloseConfirm}
          testID="remove-host-confirm-modal"
        >
          <Text style={styles.confirmText}>{t(copy.confirmMessage, { name: host.label })}</Text>
          <View style={styles.confirmActions}>
            <Button
              variant="secondary"
              style={FLEX_1_STYLE}
              onPress={closeConfirmation}
              disabled={isRemoving}
            >
              {t("common.actions.cancel")}
            </Button>
            <Button
              variant="destructive"
              style={FLEX_1_STYLE}
              onPress={handleConfirmRemove}
              disabled={isRemoving}
              testID="remove-host-confirm"
            >
              {t(copy.action)}
            </Button>
          </View>
        </AdaptiveModalSheet>
      ) : null}
    </SettingsSection>
  );
}

/** What this app keeps about a host: how it connects, its name and icon, and removing it. */
export function HostConnectionPage({
  serverId,
  onAddHost,
  onHostRemoved,
}: {
  serverId: string;
  onAddHost: () => void;
  onHostRemoved: () => void;
}) {
  const { t } = useTranslation();
  const host = useHosts().find((entry) => entry.serverId === serverId) ?? null;
  const isLocalDaemon = useIsLocalDaemon(serverId);

  if (!host) {
    return (
      <View style={[settingsStyles.card, styles.emptyCard]} testID="host-connection-page">
        <Text style={styles.emptyText}>{t("settings.host.notFound")}</Text>
      </View>
    );
  }

  return (
    <View testID="host-connection-page">
      <HostConnectionError serverId={serverId} />
      <HostRoutesSection host={host} isLocalHost={isLocalDaemon} onAddHost={onAddHost} />
      <HostAppearanceSection host={host} />
      <RemoveHostSection host={host} isLocalDaemon={isLocalDaemon} onRemoved={onHostRemoved} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  routeTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  latencyText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    fontVariant: ["tabular-nums"],
  },
  latencyError: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.statusDanger,
  },
  destructiveText: {
    color: theme.colors.destructive,
  },
  confirmText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  confirmActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginTop: theme.spacing[4],
  },
  emptyCard: {
    padding: theme.spacing[4],
    alignItems: "center",
  },
  emptyText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));

const FLEX_1_STYLE = { flex: 1 };
