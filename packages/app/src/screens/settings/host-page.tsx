import ArrowDown from "lucide-react-native/icons/arrow-down";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import ArrowUpToLine from "lucide-react-native/icons/arrow-up-to-line";
import Globe from "lucide-react-native/icons/globe";
import Monitor from "lucide-react-native/icons/monitor";
import Pencil from "lucide-react-native/icons/pencil";
import Plus from "lucide-react-native/icons/plus";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import SquareTerminal from "lucide-react-native/icons/square-terminal";
import Trash2 from "lucide-react-native/icons/trash";
import type { TFunction } from "i18next";
import { useIsFocused } from "expo-router/react-navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Alert, Text, View } from "react-native";
import { StyleSheet, useUnistyles, withUnistyles } from "react-native-unistyles";
import type { TerminalProfile } from "@getpaseo/protocol/messages";
import {
  getTerminalProfileIcon,
  DEFAULT_TERMINAL_PROFILES,
} from "@getpaseo/protocol/terminal-profiles";
import { AgentSkillsSection } from "@/agent-skills";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { HostStatusDot } from "@/components/host-status-dot";
import { isIOS } from "@/constants/platform";
import { resolveHostIcon } from "@/hosts/appearance";
import { HostIconGlyph, HostLatencyLabel } from "@/hosts/host-icon";
import { iosGroupColor } from "@/styles/ios-surfaces";
import { FormTextInput } from "@/components/ui/form-field";
import { Alert as InlineAlert, type AlertSize } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import {
  ProfileDraft,
  TerminalProfileEditModal,
} from "@/screens/settings/terminal-profile-edit-modal";
import { LocalDaemonSection } from "@/desktop/components/desktop-updates-section";
import { ConnectedDevicesView } from "@/devices";
import { useActiveRefusalHost } from "@/hosts/host-refusal-sheet-state";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useIsLocalDaemon, useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { describeActiveConnection, type HostConnectionDisplay } from "@/hosts/connection-display";
import { useHostFeature } from "@/runtime/host-features";
import {
  isHostRuntimeConnected,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
  useHostRuntimeSnapshot,
  useHostRuntimeStore,
  useHosts,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { ProviderList, type AddProvider } from "@/provider-settings";
import { HostUsageSection } from "@/usage";
import { MetadataGenerationPage } from "@/screens/settings/metadata-generation-page";
import { useSessionStore } from "@/stores/session-store";
import { settingsStyles } from "@/styles/settings";
import type { HostProfile } from "@/types/host-connection";
import { confirmDialog } from "@/utils/confirm-dialog";
import { isVersionMismatch } from "@/desktop/updates/desktop-updates";
import { resolveAppVersion } from "@/utils/app-version";
import { formatConnectionStatus, getConnectionStatusTone } from "@/utils/daemons";
import { HostRefusalAlert } from "@/hosts/host-refusal-alert";
import { ICON_SIZE } from "@/styles/theme";
import type { Theme } from "@/styles/theme";
import { useProviderIcon } from "@/components/provider-icons";
import { HostAgentToolsRow } from "./agent-tools-row";
import { RestartRecoveryRow } from "./restart-recovery-card";
import { IdleRuntimeCleanupRow } from "./idle-runtime-cleanup-card";
import { restartDaemonFromSettings, updateDaemonFromSettings } from "./daemon-lifecycle";

const ThemedRestart = withUnistyles(RotateCw);
const ThemedUpdate = withUnistyles(ArrowUpToLine);
const lifecycleIconProps = (theme: Theme) => ({
  size: theme.iconSize.sm,
  color: theme.colors.foreground,
});
const restartIcon = <ThemedRestart uniProps={lifecycleIconProps} />;
const updateIcon = <ThemedUpdate uniProps={lifecycleIconProps} />;

const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedArrowDown = withUnistyles(ArrowDown);
const ThemedProfilePencil = withUnistyles(Pencil);
const ThemedTrash2 = withUnistyles(Trash2);
const ThemedProfileSquareTerminal = withUnistyles(SquareTerminal);
const ThemedPlus = withUnistyles(Plus);

interface DynamicProviderIconProps {
  iconKey: string;
  size: number;
  color?: string;
}

function DynamicProviderIcon({ iconKey, size, color = "" }: DynamicProviderIconProps) {
  const Icon = useProviderIcon(iconKey);
  return <Icon size={size} color={color} />;
}

const ThemedDynamicProviderIcon = withUnistyles(DynamicProviderIcon);

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const destructiveColorMapping = (theme: Theme) => ({ color: theme.colors.destructive });

const moveUpIcon = <ThemedArrowUp size={ICON_SIZE.sm} uniProps={mutedColorMapping} />;
const moveDownIcon = <ThemedArrowDown size={ICON_SIZE.sm} uniProps={mutedColorMapping} />;
const editProfileIcon = <ThemedProfilePencil size={ICON_SIZE.sm} uniProps={mutedColorMapping} />;
const removeProfileIcon = <ThemedTrash2 size={ICON_SIZE.sm} uniProps={destructiveColorMapping} />;
const addProfileIcon = <ThemedPlus size={ICON_SIZE.sm} uniProps={mutedColorMapping} />;

function formatActiveConnectionBadge(
  display: HostConnectionDisplay | null,
  theme: ReturnType<typeof useUnistyles>["theme"],
  t: TFunction,
): { icon: React.ReactNode; text: string } | null {
  if (!display) return null;
  const { compact } = display;
  const color = theme.colors.foregroundMuted;
  switch (compact.kind) {
    case "relay":
      return {
        icon: <Globe size={theme.iconSize.sm} color={color} />,
        text: t("settings.host.badges.relay"),
      };
    case "ssh":
      return {
        icon: <Globe size={theme.iconSize.sm} color={color} />,
        text: t("settings.host.badges.remoteSsh"),
      };
    case "local":
      return {
        icon: <Monitor size={theme.iconSize.sm} color={color} />,
        text: t("settings.host.badges.local"),
      };
    case "tailscale":
    case "direct":
      return {
        icon: <Monitor size={theme.iconSize.sm} color={color} />,
        text: compact.endpoint,
      };
    case "routed":
      return {
        icon: <Monitor size={theme.iconSize.sm} color={color} />,
        text: t("settings.host.badges.routedVia", { origin: compact.endpoint }),
      };
  }
}

function formatDaemonVersionBadge(version: string | null): string | null {
  const trimmed = version?.trim();
  if (!trimmed) return null;
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

function useHostProfile(serverId: string): HostProfile | null {
  const daemons = useHosts();
  return daemons.find((entry) => entry.serverId === serverId) ?? null;
}

function HostNotFound() {
  const { t } = useTranslation();
  return (
    <View>
      <View style={[settingsStyles.card, styles.emptyCard]}>
        <Text style={styles.emptyText}>{t("settings.host.notFound")}</Text>
      </View>
    </View>
  );
}

/** Connection and daemon pages share the same device identity on iOS. */
export function HostIdentity({ host, titleTestID }: { host: HostProfile; titleTestID?: string }) {
  const { t } = useTranslation();
  const { serverId } = host;
  const info = useSessionStore((state) => state.sessions[serverId]?.serverInfo);
  const snapshot = useHostRuntimeSnapshot(serverId);
  const hosts = useHosts();
  const localServerId = useLocalDaemonServerId();
  const status = snapshot?.connectionStatus ?? "connecting";
  const active = snapshot?.activeConnection;
  const route = active
    ? describeActiveConnection(active, { isLocalHost: serverId === localServerId, hosts }).compact
    : null;
  const version = formatDaemonVersionBadge(info?.version ?? null);
  const icon = resolveHostIcon({
    appearance: host.appearance,
    detectedMachineKind: info?.machineKind ?? null,
  });
  const summary = [
    t(`common.connectionStatus.${status}`),
    route ? t(`settings.host.connectionKinds.${route.kind}`) : null,
    version,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <View style={styles.identity} testID="host-page-identity">
      <View style={styles.deviceIcon}>
        <HostIconGlyph icon={icon} color={host.appearance.color} size={ICON_SIZE.lg} />
      </View>
      <View style={styles.deviceInfo}>
        <Text style={styles.deviceName} accessibilityRole="header" testID={titleTestID}>
          {host.label}
        </Text>
        <View style={styles.statusLine}>
          <HostStatusDot serverId={serverId} />
          <Text style={styles.deviceStatus}>{summary}</Text>
          <HostLatencyLabel serverId={serverId} />
        </View>
        {route && "endpoint" in route ? (
          <Text style={styles.deviceStatus}>{route.endpoint}</Text>
        ) : null}
      </View>
    </View>
  );
}

function HostStatusBadges({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const { theme } = useUnistyles();
  const snapshot = useHostRuntimeSnapshot(serverId);
  const hosts = useHosts();
  const localServerId = useLocalDaemonServerId();
  const daemonVersion = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.version ?? null,
  );

  const connectionStatus = snapshot?.connectionStatus ?? "connecting";
  const activeConnection = snapshot?.activeConnection ?? null;
  const statusLabel = formatConnectionStatus(connectionStatus);
  const statusTone = getConnectionStatusTone(connectionStatus);
  let statusVariant: StatusBadgeVariant = "muted";
  let statusDotColor = theme.colors.foregroundMuted;
  if (statusTone === "success") {
    statusVariant = "success";
    statusDotColor = theme.colors.statusDotSuccess;
  } else if (statusTone === "warning") {
    statusVariant = "warning";
    statusDotColor = theme.colors.statusDotWarning;
  } else if (statusTone === "error") {
    statusVariant = "error";
    statusDotColor = theme.colors.statusDotDanger;
  }
  const connectionBadge = formatActiveConnectionBadge(
    activeConnection &&
      describeActiveConnection(activeConnection, {
        isLocalHost: serverId === localServerId,
        hosts,
      }),
    theme,
    t,
  );
  const versionBadgeText = formatDaemonVersionBadge(daemonVersion);
  const statusDotStyle = useMemo(
    () => [styles.statusDot, { backgroundColor: statusDotColor }],
    [statusDotColor],
  );
  const statusLeading = useMemo(() => <View style={statusDotStyle} />, [statusDotStyle]);

  return (
    <View style={styles.identityBadges} testID="host-page-identity">
      <StatusBadge label={statusLabel} variant={statusVariant} leading={statusLeading} />
      {connectionBadge ? (
        <View style={styles.badgePill}>
          {connectionBadge.icon}
          <Text style={styles.badgeText} numberOfLines={1}>
            {connectionBadge.text}
          </Text>
        </View>
      ) : null}
      {versionBadgeText ? (
        <View style={styles.badgePill}>
          <Text style={styles.badgeText} numberOfLines={1}>
            {versionBadgeText}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

export type HostConnectionAlertState =
  | { kind: "refusal"; rejection: NonNullable<HostRuntimeSnapshot["helloRejection"]> }
  | { kind: "error"; message: string }
  | { kind: "fallback" }
  | { kind: "none" };

/** Single owner of the Settings connection-alert slot: refusal > connection error > page fallback. */
export function resolveHostConnectionAlert(
  snapshot: Pick<HostRuntimeSnapshot, "helloRejection" | "lastError"> | null | undefined,
  hasFallback: boolean,
): HostConnectionAlertState {
  if (snapshot?.helloRejection) {
    return { kind: "refusal", rejection: snapshot.helloRejection };
  }
  const message =
    typeof snapshot?.lastError === "string" && snapshot.lastError.trim().length > 0
      ? snapshot.lastError.trim()
      : null;
  if (message) {
    return { kind: "error", message };
  }
  return hasFallback ? { kind: "fallback" } : { kind: "none" };
}

export function HostConnectionError({
  serverId,
  fallback,
}: {
  serverId: string;
  /** Shown in this same slot when the host has no refusal or error to report. */
  fallback?: ReactNode;
}) {
  const isFocused = useIsFocused();
  useActiveRefusalHost(serverId, isFocused);
  const snapshot = useHostRuntimeSnapshot(serverId);
  const host = useHostProfile(serverId);
  const hostName = host?.label?.trim() || serverId;
  const alertState = resolveHostConnectionAlert(snapshot, Boolean(fallback));
  if (alertState.kind === "refusal") {
    return (
      <View style={styles.connectionError}>
        <HostRefusalAlert
          serverId={serverId}
          hostName={hostName}
          rejection={alertState.rejection}
          testID="host-connection-error"
        />
      </View>
    );
  }
  if (alertState.kind === "error") {
    return (
      <View style={styles.connectionError}>
        <InlineAlert
          size="sm"
          variant="error"
          title={alertState.message}
          testID="host-connection-error"
        />
      </View>
    );
  }
  if (alertState.kind === "fallback") {
    return <View style={styles.connectionError}>{fallback}</View>;
  }
  return null;
}

export function HostOfflineFallback({
  serverId,
  title,
  size = "sm",
  testID = "host-offline-banner",
}: {
  serverId: string;
  title?: string;
  size?: AlertSize;
  testID?: string;
}) {
  const { t } = useTranslation();
  const connectionStatus = useHostRuntimeSnapshot(serverId)?.connectionStatus ?? "connecting";
  const resolvedTitle =
    title ??
    (connectionStatus === "connecting"
      ? t("devices.offline.reconnecting")
      : t("devices.offline.hostOffline"));
  return <InlineAlert size={size} variant="warning" title={resolvedTitle} testID={testID} />;
}

/** Single top connection-alert slot with an optional offline warning fallback. */
export function HostOfflineConnectionBanner({
  serverId,
  showFallback,
  title,
  size = "sm",
  testID = "host-offline-banner",
}: {
  serverId: string;
  showFallback: boolean;
  title?: string;
  size?: AlertSize;
  testID?: string;
}) {
  const fallback = useMemo(
    () =>
      showFallback ? (
        <HostOfflineFallback serverId={serverId} title={title} size={size} testID={testID} />
      ) : undefined,
    [serverId, showFallback, size, testID, title],
  );
  return <HostConnectionError serverId={serverId} fallback={fallback} />;
}

export function HostDevicesPage({ serverId }: { serverId: string }) {
  const host = useHostProfile(serverId);
  const renderConnectionAlert = useCallback(
    (fallback?: ReactNode) => <HostConnectionError serverId={serverId} fallback={fallback} />,
    [serverId],
  );

  if (!host) {
    return <HostNotFound />;
  }

  return <ConnectedDevicesView serverId={serverId} renderConnectionAlert={renderConnectionAlert} />;
}

export function HostToolsPage({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const host = useHostProfile(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { config } = useDaemonConfig(serverId);
  const hasConfig = Boolean(config);

  if (!host) {
    return <HostNotFound />;
  }

  return (
    <View>
      <HostOfflineConnectionBanner serverId={serverId} showFallback={!isConnected && hasConfig} />
      {isConnected || hasConfig ? (
        <>
          <SettingsSection title={t("settings.host.tools.instructionsTitle")}>
            <SettingsCard>
              <AppendSystemPromptRow serverId={serverId} />
            </SettingsCard>
          </SettingsSection>
          <SettingsSection title={t("settings.host.tools.toolsTitle")}>
            <SettingsCard testID="host-page-inject-mcp-card">
              <HostAgentToolsRow serverId={serverId} />
            </SettingsCard>
          </SettingsSection>
        </>
      ) : (
        <View style={[settingsStyles.card, styles.emptyCard]}>
          <Text style={styles.emptyText}>{t("settings.host.agents.unavailable")}</Text>
        </View>
      )}
      <AgentSkillsSection serverId={serverId} />
    </View>
  );
}

export function HostWorkspacesPage({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const host = useHostProfile(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { config } = useDaemonConfig(serverId);
  const hasConfig = Boolean(config);

  if (!host) {
    return <HostNotFound />;
  }

  return (
    <View>
      <HostOfflineConnectionBanner serverId={serverId} showFallback={!isConnected && hasConfig} />
      {isConnected || hasConfig ? (
        <>
          <SettingsSection title={t("settings.hostSections.workspaces")}>
            <AutoArchiveMergedWorkspacesCard serverId={serverId} />
          </SettingsSection>
          <MetadataGenerationPage serverId={serverId} />
        </>
      ) : (
        <View style={[settingsStyles.card, styles.emptyCard]}>
          <Text style={styles.emptyText}>{t("settings.host.workspaces.unavailable")}</Text>
        </View>
      )}
    </View>
  );
}

export function HostProvidersPage({
  serverId,
  addProvider,
  selectedProviderId,
  onOpenProvider,
  onProviderRemoved,
}: {
  serverId: string;
  addProvider: AddProvider;
  selectedProviderId: string | null;
  onOpenProvider: (providerId: string) => void;
  onProviderRemoved: (serverId: string, providerId: string) => void;
}) {
  const host = useHostProfile(serverId);

  if (!host) {
    return <HostNotFound />;
  }

  return (
    <View>
      <ProviderList
        serverId={serverId}
        addProvider={addProvider}
        selectedProviderId={selectedProviderId}
        onOpenProvider={onOpenProvider}
        onRemoved={onProviderRemoved}
      />
    </View>
  );
}

export function HostUsagePage({ serverId }: { serverId: string }) {
  const host = useHostProfile(serverId);

  if (!host) {
    return <HostNotFound />;
  }

  return (
    <View>
      <HostUsageSection serverId={serverId} />
    </View>
  );
}

function HostAgentRuntimeSection({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const supportsResume = useHostFeature(serverId, "resumeOnStartupSetting");
  const supportsIdleCleanup = useHostFeature(serverId, "idleRuntimeCleanupSetting");
  const { config } = useDaemonConfig(serverId);

  if (!config || (!supportsResume && !supportsIdleCleanup)) {
    return null;
  }

  return (
    <SettingsSection title={t("settings.host.daemon.runtimeTitle")}>
      <SettingsCard>
        {supportsResume ? <RestartRecoveryRow serverId={serverId} /> : null}
        {supportsIdleCleanup ? <IdleRuntimeCleanupRow serverId={serverId} /> : null}
      </SettingsCard>
    </SettingsSection>
  );
}

export function HostDaemonPage({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const host = useHostProfile(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const isLocalDaemon = useIsLocalDaemon(serverId);

  if (!host) {
    return <HostNotFound />;
  }

  return (
    <View>
      {isIOS ? <HostIdentity host={host} /> : <HostStatusBadges serverId={serverId} />}
      <HostOfflineConnectionBanner serverId={serverId} showFallback={!isConnected} />

      {isLocalDaemon ? <LocalDaemonSection /> : null}

      {!isLocalDaemon ? <UpdateDaemonCard key={host.serverId} host={host} /> : null}

      <HostAgentRuntimeSection serverId={serverId} />

      <SettingsSection title={t("settings.host.daemon.dangerZone")}>
        <RestartDaemonCard host={host} />
      </SettingsSection>
    </View>
  );
}

function RestartDaemonCard({ host }: { host: HostProfile }) {
  const { t } = useTranslation();
  const daemonClient = useHostRuntimeClient(host.serverId);
  const isConnected = useHostRuntimeIsConnected(host.serverId);
  const runtime = useHostRuntimeStore();
  const [isRestarting, setIsRestarting] = useState(false);
  // Rendered in the card, not an Alert.alert: react-native-web's Alert is a no-op, and a failed
  // close-terminals restart must name the processes left running until the user retries.
  const [restartError, setRestartError] = useState<string | null>(null);
  const isMountedRef = useRef(true);
  // COMPAT(terminalsSurviveRestart): added in v0.12.0, remove gate after 2027-04-21.
  const terminalsSurviveRestart = useSessionStore(
    (state) =>
      state.sessions[host.serverId]?.serverInfo?.features?.terminalsSurviveRestart === true,
  );

  useEffect(() => {
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const isHostConnected = useCallback(
    () => isHostRuntimeConnected(runtime.getSnapshot(host.serverId)),
    [host.serverId, runtime],
  );

  const waitForDaemonRestart = useCallback(async (request: Promise<void>) => {
    try {
      await request;
    } catch (error) {
      console.error("[HostPage] Daemon restart failed", error);
      if (isMountedRef.current) {
        setRestartError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (isMountedRef.current) setIsRestarting(false);
    }
  }, []);

  const startRestart = useCallback(
    (killTerminals: boolean) => {
      if (!daemonClient) {
        Alert.alert(
          t("settings.host.daemon.restart.unavailableTitle"),
          t("settings.host.daemon.restart.unavailableMessage"),
        );
        return;
      }
      if (!isHostConnected()) {
        Alert.alert(
          t("settings.host.daemon.restart.offlineTitle"),
          t("settings.host.daemon.restart.offlineMessage"),
        );
        return;
      }

      void confirmDialog({
        title: t("settings.host.daemon.restart.confirmTitle", { name: host.label }),
        message: killTerminals
          ? t("settings.host.daemon.restart.closeTerminalsConfirmMessage")
          : t("settings.host.daemon.restart.confirmMessage"),
        confirmLabel: killTerminals
          ? t("settings.host.daemon.restart.closeTerminals")
          : t("settings.host.daemon.restart.confirm"),
        cancelLabel: t("common.actions.cancel"),
        destructive: true,
      })
        .then((confirmed) => {
          if (!confirmed) return;
          setRestartError(null);
          setIsRestarting(true);
          const restartRequest = restartDaemonFromSettings(
            host.serverId,
            `settings_daemon_restart_${host.serverId}`,
            {
              restartServer: (reason, options) =>
                daemonClient.restartServer(reason, undefined, options),
              getStatus: async () => ({
                ...(await daemonClient.getDaemonStatus()),
                serverId: daemonClient.getLastServerInfoMessage()?.serverId ?? "",
                version: daemonClient.getLastServerInfoMessage()?.version ?? null,
              }),
            },
            { killTerminals },
          );
          void waitForDaemonRestart(restartRequest);
          return;
        })
        .catch((error) => {
          console.error(`[HostPage] Failed to open restart confirmation for ${host.label}`, error);
          if (isMountedRef.current) {
            setRestartError(t("settings.host.daemon.restart.dialogFailedMessage"));
          }
        });
    },
    [daemonClient, host.label, host.serverId, isHostConnected, t, waitForDaemonRestart],
  );

  const handleRestart = useCallback(() => startRestart(false), [startRestart]);
  const handleRestartAndCloseTerminals = useCallback(() => startRestart(true), [startRestart]);

  return (
    <SettingsCard testID="host-page-restart-card">
      <SettingsRow
        label={t("settings.host.daemon.restart.title")}
        hint={t("settings.host.daemon.restart.hint")}
      >
        <Button
          variant="outline"
          leftIcon={restartIcon}
          onPress={handleRestart}
          disabled={isRestarting || !daemonClient || !isConnected}
          testID="host-page-restart-button"
        >
          {isRestarting
            ? t("settings.host.daemon.restart.restarting")
            : t("settings.host.daemon.restart.confirm")}
        </Button>
      </SettingsRow>
      {terminalsSurviveRestart ? (
        <SettingsRow hint={t("settings.host.daemon.restart.closeTerminalsHint")}>
          <Button
            variant="outline"
            onPress={handleRestartAndCloseTerminals}
            disabled={isRestarting || !daemonClient || !isConnected}
            testID="host-page-restart-close-terminals-button"
          >
            {t("settings.host.daemon.restart.closeTerminals")}
          </Button>
        </SettingsRow>
      ) : null}
      {restartError ? (
        <View style={styles.cardAlert}>
          <InlineAlert
            size="sm"
            variant="error"
            title={t("settings.host.daemon.restart.requestFailedTitle")}
            description={restartError}
            testID="host-page-restart-error"
          />
        </View>
      ) : null}
    </SettingsCard>
  );
}

type DaemonUpdateState =
  | { status: "idle" }
  | { status: "complete"; workerVersion: string }
  | { status: "updating"; phase: string }
  | { status: "failed"; title: string; message: string };

function UpdateDaemonCard({ host }: { host: HostProfile }) {
  const { t } = useTranslation();
  const daemonClient = useHostRuntimeClient(host.serverId);
  const isConnected = useHostRuntimeIsConnected(host.serverId);
  const runtime = useHostRuntimeStore();
  const [updateState, setUpdateState] = useState<DaemonUpdateState>({ status: "idle" });
  const isMountedRef = useRef(true);
  const unsubscribeRef = useRef<(() => void) | null>(null);

  const daemonVersion = useSessionStore(
    (state) => state.sessions[host.serverId]?.serverInfo?.version ?? null,
  );
  const supportsSelfUpdate = useSessionStore(
    (state) => state.sessions[host.serverId]?.serverInfo?.features?.daemonSelfUpdate === true,
  );
  const desktopManaged = useSessionStore(
    (state) => state.sessions[host.serverId]?.serverInfo?.desktopManaged === true,
  );

  const appVersion = resolveAppVersion();
  const hasVersionMismatch = isVersionMismatch(appVersion, daemonVersion);

  useEffect(() => {
    return () => {
      isMountedRef.current = false;
      unsubscribeRef.current?.();
    };
  }, []);

  const isHostConnected = useCallback(
    () => isHostRuntimeConnected(runtime.getSnapshot(host.serverId)),
    [host.serverId, runtime],
  );
  const handleUpdate = useCallback(() => {
    if (!daemonClient) {
      setUpdateState({
        status: "failed",
        title: t("settings.host.daemon.update.unavailableTitle"),
        message: t("settings.host.daemon.update.unavailableMessage"),
      });
      return;
    }
    if (!isHostConnected()) {
      setUpdateState({
        status: "failed",
        title: t("settings.host.daemon.update.offlineTitle"),
        message: t("settings.host.daemon.update.offlineMessage"),
      });
      return;
    }

    void confirmDialog({
      title: t("settings.host.daemon.update.confirmTitle", { name: host.label }),
      message: t("settings.host.daemon.update.confirmMessage"),
      confirmLabel: t("settings.host.daemon.update.confirm"),
      cancelLabel: t("common.actions.cancel"),
      destructive: false,
    })
      .then((confirmed) => {
        if (!confirmed || !isMountedRef.current) return;
        setUpdateState({
          status: "updating",
          phase: t("settings.host.daemon.update.phaseStarting"),
        });
        const requestId = `settings_daemon_update_${host.serverId}`;

        const unsubscribe = daemonClient.on("daemon.update.progress", (message) => {
          if (message.payload.requestId !== requestId) return;
          if (!isMountedRef.current) return;
          const { phase } = message.payload;
          if (phase === "starting")
            setUpdateState({
              status: "updating",
              phase: t("settings.host.daemon.update.phaseStarting"),
            });
          else if (phase === "downloading")
            setUpdateState({
              status: "updating",
              phase: t("settings.host.daemon.update.phaseDownloading"),
            });
          else if (phase === "installing")
            setUpdateState({
              status: "updating",
              phase: t("settings.host.daemon.update.phaseInstalling"),
            });
          else if (phase === "complete")
            setUpdateState({
              status: "updating",
              phase: t("settings.host.daemon.update.phaseComplete"),
            });
        });
        unsubscribeRef.current = unsubscribe;

        void updateDaemonFromSettings(host.serverId, {
          updateDaemon: () => daemonClient.updateDaemon(requestId),
          getStatus: async () => ({
            ...(await daemonClient.getDaemonStatus()),
            serverId: daemonClient.getLastServerInfoMessage()?.serverId ?? "",
            version: daemonClient.getLastServerInfoMessage()?.version ?? null,
          }),
        })
          .then(({ workerVersion }) => {
            unsubscribeRef.current = null;
            unsubscribe();
            if (isMountedRef.current) setUpdateState({ status: "complete", workerVersion });
            return undefined;
          })
          .catch((error) => {
            unsubscribeRef.current = null;
            unsubscribe();
            console.error(`[HostPage] Failed to update daemon ${host.label}`, error);
            if (!isMountedRef.current) return;
            setUpdateState({
              status: "failed",
              title: t("settings.host.daemon.update.requestFailedTitle"),
              message: t("settings.host.daemon.update.requestFailedMessage", {
                error: error instanceof Error ? error.message : "Unknown error",
              }),
            });
          });
        return;
      })
      .catch((error) => {
        console.error(`[HostPage] Failed to open update confirmation for ${host.label}`, error);
        if (!isMountedRef.current) return;
        setUpdateState({
          status: "failed",
          title: t("settings.host.daemon.update.requestFailedTitle"),
          message: t("settings.host.daemon.update.dialogFailedMessage"),
        });
      });
  }, [daemonClient, host.label, host.serverId, isHostConnected, t]);

  const shouldShowUpdate = hasVersionMismatch && (supportsSelfUpdate || desktopManaged);
  if (!shouldShowUpdate && updateState.status !== "complete") {
    return null;
  }

  const isUpdating = updateState.status === "updating";
  const buttonLabel = isUpdating ? updateState.phase : t("settings.host.daemon.update.confirm");

  return (
    <SettingsCard testID="host-page-update-card">
      <SettingsRow
        label={t("settings.host.daemon.update.title")}
        hint={
          desktopManaged
            ? t("settings.host.daemon.update.desktopManagedHint")
            : t("settings.host.daemon.update.hint")
        }
      >
        <Button
          variant="outline"
          leftIcon={updateIcon}
          onPress={handleUpdate}
          disabled={desktopManaged || isUpdating || !daemonClient || !isConnected}
          testID="host-page-update-button"
        >
          {buttonLabel}
        </Button>
      </SettingsRow>
      {updateState.status === "complete" ? (
        <InlineAlert
          size="sm"
          variant="success"
          title={t("desktop.daemon.lifecycle.workerUpdated", {
            version: updateState.workerVersion,
          })}
          description={t("desktop.daemon.lifecycle.supervisorRefresh")}
        />
      ) : null}
      {updateState.status === "failed" ? (
        <View style={styles.cardAlert}>
          <InlineAlert
            size="sm"
            variant="error"
            title={updateState.title}
            description={updateState.message}
            testID="host-page-update-error"
          />
        </View>
      ) : null}
    </SettingsCard>
  );
}

function AutoArchiveMergedWorkspacesCard({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { config, patchConfig } = useDaemonConfig(serverId);

  const handleValueChange = useCallback(
    (next: boolean) => {
      void patchConfig({ autoArchiveAfterMerge: next }).catch((error) => {
        console.error("[HostPage] Failed to update auto-archive after merge", error);
        Alert.alert(
          "Unable to update workspaces",
          error instanceof Error ? error.message : String(error),
        );
      });
    },
    [patchConfig],
  );

  return (
    <SettingsCard testID="host-page-auto-archive-merged-workspaces-card">
      <SettingsRow
        label={t("settings.host.workspaces.archiveAfterMerge.label")}
        hint={t("settings.host.workspaces.archiveAfterMerge.description")}
      >
        <Switch
          value={config?.autoArchiveAfterMerge === true}
          onValueChange={handleValueChange}
          disabled={!isConnected}
          accessibilityLabel={t("settings.host.workspaces.archiveAfterMerge.label")}
          testID="host-page-auto-archive-merged-workspaces-switch"
        />
      </SettingsRow>
    </SettingsCard>
  );
}

function EnableTerminalAgentHooksCard({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { config, patchConfig } = useDaemonConfig(serverId);

  const handleValueChange = useCallback(
    (next: boolean) => {
      void patchConfig({ enableTerminalAgentHooks: next }).catch((error) => {
        console.error("[HostPage] Failed to update terminal agent hooks", error);
        Alert.alert(
          "Unable to update terminal agent hooks",
          error instanceof Error ? error.message : String(error),
        );
      });
    },
    [patchConfig],
  );

  return (
    <SettingsCard testID="host-page-terminal-agent-hooks-card">
      <SettingsRow
        label={t("settings.host.terminalAgents.hooks.label")}
        hint={t("settings.host.terminalAgents.hooks.description")}
      >
        <Switch
          value={config?.enableTerminalAgentHooks === true}
          onValueChange={handleValueChange}
          disabled={!isConnected}
          accessibilityLabel={t("settings.host.terminalAgents.hooks.label")}
          testID="host-page-terminal-agent-hooks-switch"
        />
      </SettingsRow>
    </SettingsCard>
  );
}

function AppendSystemPromptRow({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { config, patchConfig } = useDaemonConfig(serverId);
  const persistedPrompt = config?.appendSystemPrompt ?? "";
  const [draft, setDraft] = useState(persistedPrompt);
  const [isEditing, setIsEditing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const header = useMemo<SheetHeader>(
    () => ({ title: t("settings.host.orchestration.systemPrompt.sheetTitle") }),
    [t],
  );

  useEffect(() => {
    if (!isEditing) {
      setDraft(persistedPrompt);
    }
  }, [isEditing, persistedPrompt]);

  const hasChanges = draft !== persistedPrompt;

  const handleOpen = useCallback(() => {
    setDraft(persistedPrompt);
    setIsEditing(true);
  }, [persistedPrompt]);

  const handleClose = useCallback(() => {
    if (isSaving) return;
    setDraft(persistedPrompt);
    setIsEditing(false);
  }, [isSaving, persistedPrompt]);

  const handleSave = useCallback(() => {
    if (!isConnected || isSaving) return;
    setIsSaving(true);
    void patchConfig({ appendSystemPrompt: draft })
      .then((updated) => {
        if (updated) {
          setIsEditing(false);
        }
        return;
      })
      .catch((error) => {
        console.error("[HostPage] Failed to save append system prompt", error);
      })
      .finally(() => setIsSaving(false));
  }, [draft, isConnected, isSaving, patchConfig]);

  const handleReset = useCallback(() => {
    setDraft(persistedPrompt);
  }, [persistedPrompt]);

  return (
    <>
      <SettingsRow
        label={t("settings.host.orchestration.systemPrompt.title")}
        hint={t("settings.host.orchestration.systemPrompt.hint")}
        testID="host-page-append-system-prompt-card"
      >
        <Button
          variant="outline"
          onPress={handleOpen}
          disabled={!isConnected}
          testID="host-page-append-system-prompt-edit"
        >
          {t("settings.host.orchestration.systemPrompt.edit")}
        </Button>
      </SettingsRow>

      {isEditing ? (
        <AdaptiveModalSheet
          header={header}
          visible
          onClose={handleClose}
          testID="host-page-append-system-prompt-sheet"
          desktopMaxWidth={560}
        >
          <FormTextInput
            multiline
            numberOfLines={4}
            testID="host-page-append-system-prompt-input"
            accessibilityLabel={t("settings.host.orchestration.systemPrompt.accessibilityLabel")}
            initialValue={draft}
            onChangeText={setDraft}
            placeholder={t("settings.host.orchestration.systemPrompt.placeholder")}
          />
          {!isConnected ? (
            <InlineAlert
              size="sm"
              variant="warning"
              title={t("workspace.terminal.hostDisconnected")}
              testID="host-page-append-system-prompt-offline"
            />
          ) : null}
          <View style={styles.appendPromptActions}>
            <Button
              variant="ghost"
              onPress={handleReset}
              disabled={!hasChanges || isSaving}
              testID="host-page-append-system-prompt-reset"
            >
              {t("settings.host.orchestration.systemPrompt.reset")}
            </Button>
            <Button
              variant="default"
              onPress={handleSave}
              disabled={!isConnected || !hasChanges || isSaving}
              testID="host-page-append-system-prompt-save"
            >
              {isSaving
                ? t("settings.host.orchestration.systemPrompt.saving")
                : t("settings.host.orchestration.systemPrompt.save")}
            </Button>
          </View>
        </AdaptiveModalSheet>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// Terminal Profiles
// ---------------------------------------------------------------------------

function generateProfileId(): string {
  return `profile_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}

function parseArgsString(raw: string): string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const EMPTY_PROFILE_DRAFT: ProfileDraft = { name: "", command: "", args: "" };

interface TerminalProfileRowProps {
  profile: TerminalProfile;
  isFirst: boolean;
  isLast: boolean;
  disabled?: boolean;
  onEdit: (id: string) => void;
  onRemove: (id: string) => void;
  onMoveUp: (id: string) => void;
  onMoveDown: (id: string) => void;
}

function TerminalProfileRow({
  profile,
  isFirst,
  isLast,
  disabled = false,
  onEdit,
  onRemove,
  onMoveUp,
  onMoveDown,
}: TerminalProfileRowProps) {
  const { t } = useTranslation();

  const handleEdit = useCallback(() => onEdit(profile.id), [onEdit, profile.id]);
  const handleRemove = useCallback(() => onRemove(profile.id), [onRemove, profile.id]);
  const handleMoveUp = useCallback(() => onMoveUp(profile.id), [onMoveUp, profile.id]);
  const handleMoveDown = useCallback(() => onMoveDown(profile.id), [onMoveDown, profile.id]);

  const commandText =
    profile.args && profile.args.length > 0
      ? `${profile.command} ${profile.args.join(" ")}`
      : profile.command;

  const icon = getTerminalProfileIcon(profile);
  const leading = useMemo(
    () => (
      <View style={terminalProfileStyles.iconWrapper}>
        {icon ? (
          <ThemedDynamicProviderIcon
            iconKey={icon}
            size={ICON_SIZE.md}
            uniProps={mutedColorMapping}
          />
        ) : (
          <ThemedProfileSquareTerminal size={ICON_SIZE.md} uniProps={mutedColorMapping} />
        )}
      </View>
    ),
    [icon],
  );

  return (
    <SettingsRow
      leading={leading}
      label={profile.name}
      hint={commandText}
      testID={`terminal-profile-row-${profile.id}`}
    >
      <View style={terminalProfileStyles.rowActions}>
        <Button
          variant="ghost"
          leftIcon={moveUpIcon}
          onPress={handleMoveUp}
          disabled={disabled || isFirst}
          accessibilityLabel={t("settings.host.terminalProfiles.moveUp")}
          testID={`terminal-profile-move-up-${profile.id}`}
        />
        <Button
          variant="ghost"
          leftIcon={moveDownIcon}
          onPress={handleMoveDown}
          disabled={disabled || isLast}
          accessibilityLabel={t("settings.host.terminalProfiles.moveDown")}
          testID={`terminal-profile-move-down-${profile.id}`}
        />
        <Button
          variant="ghost"
          leftIcon={editProfileIcon}
          onPress={handleEdit}
          disabled={disabled}
          accessibilityLabel={t("settings.host.terminalProfiles.editProfile")}
          testID={`terminal-profile-edit-${profile.id}`}
        />
        <Button
          variant="ghost"
          leftIcon={removeProfileIcon}
          onPress={handleRemove}
          disabled={disabled}
          accessibilityLabel={t("settings.host.terminalProfiles.remove")}
          testID={`terminal-profile-remove-${profile.id}`}
        />
      </View>
    </SettingsRow>
  );
}

function TerminalProfilesSection({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { config, patchConfig } = useDaemonConfig(serverId);
  const [editingProfile, setEditingProfile] = useState<{
    id: string;
    draft: ProfileDraft;
  } | null>(null);
  const [isAdding, setIsAdding] = useState(false);

  // Settings edits what is persisted, not the adopted view. Any save here
  // writes the whole list back, so resolving first would bake read-time prompt
  // adoption into the user's config the first time they reorder a row.
  const profiles = useMemo(
    () => (config ? (config.terminalProfiles ?? DEFAULT_TERMINAL_PROFILES) : null),
    [config],
  );

  const saveProfiles = useCallback(
    async (next: TerminalProfile[]) => {
      const updated = await patchConfig({ terminalProfiles: next });
      if (!updated) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
    },
    [patchConfig, t],
  );

  const handleAddOpen = useCallback(() => setIsAdding(true), []);
  const handleAddClose = useCallback(() => setIsAdding(false), []);

  const handleAddSave = useCallback(
    async (draft: ProfileDraft) => {
      const current = profiles ? [...profiles] : [];
      const next: TerminalProfile[] = [
        ...current,
        {
          id: generateProfileId(),
          name: draft.name,
          command: draft.command,
          args: parseArgsString(draft.args),
        },
      ];
      await saveProfiles(next);
      setIsAdding(false);
    },
    [profiles, saveProfiles],
  );

  const handleEditOpen = useCallback(
    (id: string) => {
      const profile = profiles?.find((p) => p.id === id);
      if (!profile) return;
      setEditingProfile({
        id,
        draft: {
          name: profile.name,
          command: profile.command,
          args: profile.args ? profile.args.join(" ") : "",
        },
      });
    },
    [profiles],
  );

  const handleEditClose = useCallback(() => setEditingProfile(null), []);

  const handleEditSave = useCallback(
    async (draft: ProfileDraft) => {
      if (!editingProfile || !profiles) return;
      const next: TerminalProfile[] = profiles.map((p) =>
        p.id === editingProfile.id
          ? {
              ...p,
              name: draft.name,
              command: draft.command,
              args: parseArgsString(draft.args),
            }
          : p,
      );
      await saveProfiles(next);
      setEditingProfile(null);
    },
    [editingProfile, profiles, saveProfiles],
  );

  const handleRemove = useCallback(
    (id: string) => {
      const profile = profiles?.find((p) => p.id === id);
      if (!profile) return;
      void confirmDialog({
        title: t("settings.host.terminalProfiles.removeConfirmTitle"),
        message: t("settings.host.terminalProfiles.removeConfirmMessage", {
          name: profile.name,
        }),
        confirmLabel: t("settings.host.terminalProfiles.remove"),
        cancelLabel: t("common.actions.cancel"),
        destructive: true,
      }).then(async (confirmed) => {
        if (!confirmed || !profiles) return;
        try {
          await saveProfiles(profiles.filter((p) => p.id !== id));
        } catch (error) {
          Alert.alert(
            t("common.errors.unableToSave"),
            error instanceof Error ? error.message : String(error),
          );
        }
        return;
      });
    },
    [profiles, saveProfiles, t],
  );

  const handleMoveUp = useCallback(
    async (id: string) => {
      if (!profiles) return;
      const index = profiles.findIndex((p) => p.id === id);
      if (index <= 0) return;
      const next = [...profiles];
      const [item] = next.splice(index, 1);
      next.splice(index - 1, 0, item);
      try {
        await saveProfiles(next);
      } catch (error) {
        Alert.alert(
          t("common.errors.unableToSave"),
          error instanceof Error ? error.message : String(error),
        );
      }
    },
    [profiles, saveProfiles, t],
  );

  const handleMoveDown = useCallback(
    async (id: string) => {
      if (!profiles) return;
      const index = profiles.findIndex((p) => p.id === id);
      if (index < 0 || index >= profiles.length - 1) return;
      const next = [...profiles];
      const [item] = next.splice(index, 1);
      next.splice(index + 1, 0, item);
      try {
        await saveProfiles(next);
      } catch (error) {
        Alert.alert(
          t("common.errors.unableToSave"),
          error instanceof Error ? error.message : String(error),
        );
      }
    },
    [profiles, saveProfiles, t],
  );

  const addButton = useMemo(
    () => (
      <Button
        variant="ghost"
        leftIcon={addProfileIcon}
        onPress={handleAddOpen}
        disabled={!isConnected || !profiles}
        testID="terminal-profiles-add-button"
      />
    ),
    [handleAddOpen, isConnected, profiles],
  );

  if (!isConnected && profiles === null) {
    return (
      <View style={settingsStyles.card} testID="terminal-profiles-unavailable">
        <View style={terminalProfileStyles.emptyCard}>
          <Text style={terminalProfileStyles.emptyText}>
            {t("settings.host.terminalProfiles.unavailable")}
          </Text>
        </View>
      </View>
    );
  }

  return (
    <>
      <SettingsSection
        title={t("settings.host.terminalProfiles.sectionTitle")}
        trailing={addButton}
        testID="terminal-profiles-section"
      >
        <SettingsCard testID="terminal-profiles-card">
          {profiles && profiles.length > 0 ? (
            profiles.map((profile, index) => (
              <TerminalProfileRow
                key={profile.id}
                profile={profile}
                isFirst={index === 0}
                isLast={index === profiles.length - 1}
                disabled={!isConnected}
                onEdit={handleEditOpen}
                onRemove={handleRemove}
                onMoveUp={handleMoveUp}
                onMoveDown={handleMoveDown}
              />
            ))
          ) : (
            <View style={terminalProfileStyles.emptyCard}>
              <Text style={terminalProfileStyles.emptyText}>
                {t("settings.host.terminalProfiles.emptyState")}
              </Text>
            </View>
          )}
        </SettingsCard>
      </SettingsSection>

      <TerminalProfileEditModal
        visible={isAdding}
        title={t("settings.host.terminalProfiles.addProfileTitle")}
        initialDraft={EMPTY_PROFILE_DRAFT}
        isOffline={!isConnected}
        onClose={handleAddClose}
        onSave={handleAddSave}
        testID="terminal-profile-edit-modal"
      />

      {editingProfile ? (
        <TerminalProfileEditModal
          visible
          title={t("settings.host.terminalProfiles.editProfileTitle")}
          initialDraft={editingProfile.draft}
          isOffline={!isConnected}
          onClose={handleEditClose}
          onSave={handleEditSave}
        />
      ) : null}
    </>
  );
}

export function HostTerminalsPage({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const host = useHostProfile(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { config } = useDaemonConfig(serverId);
  const hasConfig = Boolean(config);

  if (!host) {
    return <HostNotFound />;
  }

  return (
    <View>
      <HostOfflineConnectionBanner serverId={serverId} showFallback={!isConnected && hasConfig} />
      {isConnected || hasConfig ? (
        <SettingsSection title={t("settings.host.terminalAgents.title")}>
          <EnableTerminalAgentHooksCard serverId={serverId} />
        </SettingsSection>
      ) : null}
      <TerminalProfilesSection serverId={serverId} />
    </View>
  );
}

const terminalProfileStyles = StyleSheet.create((theme) => ({
  iconWrapper: {
    width: theme.iconSize.md,
    alignItems: "center",
    justifyContent: "center",
  },
  rowActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 0,
  },
  emptyCard: {
    padding: theme.spacing[4],
    alignItems: "center",
  },
  emptyText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
}));

const styles = StyleSheet.create((theme) => ({
  identity: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    marginBottom: theme.spacing[6],
  },
  deviceIcon: {
    width: theme.spacing[12],
    height: theme.spacing[12],
    borderRadius: theme.borderRadius["2xl"],
    borderCurve: "continuous",
    backgroundColor: iosGroupColor(theme),
    alignItems: "center",
    justifyContent: "center",
  },
  deviceInfo: {
    flex: 1,
    minWidth: 0,
    gap: theme.spacing[1],
  },
  deviceName: {
    fontSize: theme.fontSize["2xl"],
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.foreground,
  },
  statusLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  deviceStatus: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    flexShrink: 1,
  },
  cardAlert: {
    marginHorizontal: theme.spacing[4],
    marginBottom: theme.spacing[4],
  },
  identityBadges: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexWrap: "wrap",
    marginBottom: theme.spacing[6],
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: theme.borderRadius.full,
  },
  badgePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 4,
    borderRadius: theme.borderRadius.full,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface3,
    maxWidth: 200,
  },
  badgeText: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
    flexShrink: 1,
  },
  connectionError: {
    marginBottom: theme.spacing[6],
  },
  appendPromptActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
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
