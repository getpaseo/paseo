import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { TFunction } from "i18next";
import type {
  DaemonClientsSnapshot,
  DaemonSessionSummary,
} from "@getpaseo/protocol/daemon-clients";
import { CLIENT_DISPLAY_NAME_MAX_LENGTH, type DaemonPermission } from "@getpaseo/protocol/messages";
import type { HostDirectory, HostSummary } from "@getpaseo/protocol/hosts";
import {
  SettingsCard,
  SettingsCollapsibleRow,
  SettingsDetailRow,
  SettingsRow,
  SettingsSection,
} from "@/components/settings";
import { AdaptiveRenameModal } from "@/components/rename-modal";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { useHostRuntimeClient, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore, type DaemonServerInfo } from "@/stores/session-store";
import {
  formatAppDetail,
  formatAuthMethodLabel,
  formatDeviceDetail,
  formatSessionHint,
  formatSessionTitle,
  formatTransportLabel,
} from "./device-display";
import { formatConnectedDuration, summarizePermissions } from "./scope-summary";
import { DaemonPasswordSheet } from "./daemon-password-sheet";

const UPDATES_DOCS_URL = "https://paseo.sh/docs/updates";
const RELATIVE_TIME_REFRESH_MS = 60_000;

type StatusDotTone = "online" | "warning" | "error" | "offline";

function StatusDot({ tone }: { tone: StatusDotTone }) {
  return (
    <View style={styles.dotSlot}>
      <View
        style={[
          styles.dot,
          tone === "online" && styles.dotOnline,
          tone === "warning" && styles.dotWarning,
          tone === "error" && styles.dotError,
          tone === "offline" && styles.dotOffline,
        ]}
      />
    </View>
  );
}

const STATUS_DOTS: Record<StatusDotTone, React.ReactNode> = {
  online: <StatusDot tone="online" />,
  warning: <StatusDot tone="warning" />,
  error: <StatusDot tone="error" />,
  offline: <StatusDot tone="offline" />,
};

function useMinuteTick(): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, RELATIVE_TIME_REFRESH_MS);
    return () => clearInterval(timer);
  }, []);
  return nowMs;
}

function ScopePill({ permissions, t }: { permissions: readonly DaemonPermission[]; t: TFunction }) {
  const summary = summarizePermissions(permissions);
  let label: string;
  if (summary.kind === "full") {
    label = t("devices.scopes.fullAccess");
  } else if (summary.kind === "read_only") {
    label = t("devices.scopes.readOnly");
  } else if (summary.count === 1) {
    label = t("devices.scopes.countOne");
  } else {
    label = t("devices.scopes.countOther", { count: summary.count });
  }
  return <StatusBadge label={label} variant="muted" size="xs" />;
}

function AccessDetailRow({
  permissions,
  t,
}: {
  permissions: readonly DaemonPermission[];
  t: TFunction;
}) {
  const summary = summarizePermissions(permissions);
  if (summary.kind === "full") {
    return (
      <SettingsRow label={t("devices.details.access")}>
        <Text style={styles.nestedValue}>{t("devices.scopes.fullAccess")}</Text>
      </SettingsRow>
    );
  }
  return (
    <SettingsRow label={t("devices.details.access")}>
      <View style={styles.scopePills}>
        {permissions.length > 0 ? (
          permissions.map((permission) => (
            <StatusBadge key={permission} label={permission} variant="muted" size="xs" />
          ))
        ) : (
          <Text style={styles.nestedValue}>{t("devices.scopes.none")}</Text>
        )}
      </View>
    </SettingsRow>
  );
}

function formatDurationLabel(
  isoTimestamp: string | null | undefined,
  nowMs: number,
  t: TFunction,
): string | null {
  if (!isoTimestamp) return null;
  const duration = formatConnectedDuration(isoTimestamp, nowMs);
  if (!duration) return null;
  if (duration.kind === "just_now") return t("devices.time.justNow");
  if (duration.kind === "minutes") return t("devices.time.minutesAgo", { count: duration.count });
  if (duration.kind === "hours") return t("devices.time.hoursAgo", { count: duration.count });
  return t("devices.time.daysAgo", { count: duration.count });
}

function ConnectedClientRow({
  session,
  viaHostName,
  nowMs,
  onRename,
  onResetName,
}: {
  session: DaemonSessionSummary;
  viaHostName: string | null;
  nowMs: number;
  onRename?: (session: DaemonSessionSummary) => void;
  onResetName?: (session: DaemonSessionSummary) => void;
}) {
  const { t } = useTranslation();
  const isReconnecting = session.socketCount === 0;
  const tone: StatusDotTone = isReconnecting ? "warning" : "online";
  const deviceDetail = formatDeviceDetail(session);
  const appDetail = formatAppDetail(session, t);
  const connectionLabel = formatTransportLabel(session.transport, viaHostName, t);
  const authLabel = formatAuthMethodLabel(session.authMethod, t);
  const connectedLabel = formatDurationLabel(session.connectedAt, nowMs, t);
  const trailing = useMemo(
    () => (isReconnecting ? undefined : <ScopePill permissions={session.permissions} t={t} />),
    [isReconnecting, session.permissions, t],
  );

  return (
    <SettingsCollapsibleRow
      label={formatSessionTitle(session, t)}
      leading={STATUS_DOTS[tone]}
      hint={formatSessionHint(session, viaHostName, t)}
      summary={isReconnecting ? t("devices.status.reconnecting") : undefined}
      trailing={trailing}
      testID={`devices-client-${session.sessionId}`}
    >
      {onRename ? (
        <DeviceNameRow session={session} onRename={onRename} onResetName={onResetName} t={t} />
      ) : null}
      {deviceDetail ? (
        <SettingsRow label={t("devices.details.device")}>
          <Text style={styles.nestedValue}>{deviceDetail}</Text>
        </SettingsRow>
      ) : null}
      <SettingsRow label={t("devices.details.app")}>
        <Text style={styles.nestedValue}>{appDetail}</Text>
      </SettingsRow>
      <SettingsRow label={t("devices.details.connection")}>
        <Text style={styles.nestedValue}>{connectionLabel}</Text>
      </SettingsRow>
      {session.remoteIp ? (
        <SettingsRow label={t("devices.details.ipAddress")}>
          <Text style={styles.nestedMonoValue}>{session.remoteIp}</Text>
        </SettingsRow>
      ) : null}
      {authLabel ? (
        <SettingsRow label={t("devices.details.auth")}>
          <Text style={styles.nestedValue}>{authLabel}</Text>
        </SettingsRow>
      ) : null}
      <AccessDetailRow permissions={session.permissions} t={t} />
      {connectedLabel ? (
        <SettingsRow label={t("devices.details.connected")}>
          <Text style={styles.nestedValue}>{connectedLabel}</Text>
        </SettingsRow>
      ) : null}
    </SettingsCollapsibleRow>
  );
}

function DeviceNameRow({
  session,
  onRename,
  onResetName,
  t,
}: {
  session: DaemonSessionSummary;
  onRename: (session: DaemonSessionSummary) => void;
  onResetName?: (session: DaemonSessionSummary) => void;
  t: TFunction;
}) {
  const handleRename = useCallback(() => onRename(session), [onRename, session]);
  const handleReset = useCallback(() => onResetName?.(session), [onResetName, session]);
  const reportedName = session.reportedName ?? null;
  // reportedName is present (even null) only when the owner set a name.
  const hasOwnerName = session.reportedName !== undefined;
  return (
    <SettingsRow
      label={t("devices.connected.nameLabel")}
      hint={
        reportedName ? t("devices.connected.nameReportedAs", { name: reportedName }) : undefined
      }
    >
      <View style={styles.nameActions}>
        {hasOwnerName && onResetName ? (
          <Button
            variant="outline"
            size="sm"
            onPress={handleReset}
            testID={`devices-client-${session.sessionId}-reset-name`}
          >
            {t("devices.connected.resetNameAction")}
          </Button>
        ) : null}
        <Button
          variant="outline"
          size="sm"
          onPress={handleRename}
          testID={`devices-client-${session.sessionId}-rename`}
        >
          {t("devices.connected.renameAction")}
        </Button>
      </View>
    </SettingsRow>
  );
}

function InboundDaemonRow({
  daemon,
  routedSessions,
  nowMs,
}: {
  daemon: DaemonSessionSummary;
  routedSessions: readonly DaemonSessionSummary[];
  nowMs: number;
}) {
  const { t } = useTranslation();
  const isReconnecting = daemon.socketCount === 0;
  const tone: StatusDotTone = isReconnecting ? "warning" : "online";
  const label = daemon.name ?? t("devices.hosts.unnamed");
  const transport = formatTransportLabel(daemon.transport, null, t);
  const hintParts = [t("devices.hosts.inbound"), transport];
  if (routedSessions.length > 0) {
    hintParts.push(t("devices.hosts.routedCount", { count: routedSessions.length }));
  }
  const connectedLabel = formatDurationLabel(daemon.connectedAt, nowMs, t);
  const trailing = useMemo(
    () => (isReconnecting ? undefined : <ScopePill permissions={daemon.permissions} t={t} />),
    [daemon.permissions, isReconnecting, t],
  );

  return (
    <SettingsCollapsibleRow
      label={label}
      leading={STATUS_DOTS[tone]}
      hint={hintParts.join(" · ")}
      summary={isReconnecting ? t("devices.status.reconnecting") : undefined}
      trailing={trailing}
      testID={`devices-inbound-host-${daemon.sessionId}`}
    >
      <AccessDetailRow permissions={daemon.permissions} t={t} />
      {routedSessions.map((routed) => (
        <SettingsRow
          key={routed.sessionId}
          label={formatSessionTitle(routed, t)}
          hint={t("devices.hosts.routedSession")}
        >
          <ScopePill permissions={routed.permissions} t={t} />
        </SettingsRow>
      ))}
      {daemon.remoteIp ? (
        <SettingsRow label={t("devices.details.ipAddress")}>
          <Text style={styles.nestedMonoValue}>{daemon.remoteIp}</Text>
        </SettingsRow>
      ) : null}
      {daemon.appVersion ? (
        <SettingsRow label={t("devices.details.version")}>
          <Text style={styles.nestedValue}>{daemon.appVersion}</Text>
        </SettingsRow>
      ) : null}
      {connectedLabel ? (
        <SettingsRow label={t("devices.details.connected")}>
          <Text style={styles.nestedValue}>{connectedLabel}</Text>
        </SettingsRow>
      ) : null}
    </SettingsCollapsibleRow>
  );
}

function outboundHostTone(status: HostSummary["status"]): StatusDotTone {
  switch (status) {
    case "online":
      return "online";
    case "connecting":
      return "warning";
    case "error":
      return "error";
    case "offline":
    case "disabled":
      return "offline";
  }
}

function outboundHostStatusLabel(status: HostSummary["status"], t: TFunction): string | undefined {
  switch (status) {
    case "connecting":
      return t("devices.status.connecting");
    case "error":
      return t("devices.status.error");
    case "disabled":
      return t("devices.status.disabled");
    case "offline":
      return t("devices.status.offline");
    case "online":
      return undefined;
  }
}

function OutboundHostRow({ host, nowMs }: { host: HostSummary; nowMs: number }) {
  const { t } = useTranslation();
  const tone = outboundHostTone(host.status);
  const label = host.label ?? host.serverId ?? host.targetDescription;
  const hintParts = [t("devices.hosts.outbound"), host.targetDescription];
  const statusSummary = outboundHostStatusLabel(host.status, t);
  const connectedLabel = formatDurationLabel(host.connectedAt ?? host.lastOnlineAt, nowMs, t);
  const trailing = useMemo(
    () =>
      host.status === "online" && host.permissions ? (
        <ScopePill permissions={host.permissions} t={t} />
      ) : undefined,
    [host.permissions, host.status, t],
  );

  return (
    <SettingsCollapsibleRow
      label={label}
      leading={STATUS_DOTS[tone]}
      hint={hintParts.join(" · ")}
      hintStatus={host.status === "error" ? "error" : undefined}
      summary={statusSummary}
      trailing={trailing}
      testID={`devices-outbound-host-${host.registrationId}`}
    >
      {host.permissions ? <AccessDetailRow permissions={host.permissions} t={t} /> : null}
      {host.error ? (
        <SettingsRow label={t("devices.details.error")}>
          <Text style={styles.nestedError}>{host.error.message}</Text>
        </SettingsRow>
      ) : null}
      {host.version ? (
        <SettingsRow label={t("devices.details.version")}>
          <Text style={styles.nestedValue}>{host.version}</Text>
        </SettingsRow>
      ) : null}
      {connectedLabel ? (
        <SettingsRow
          label={
            host.status === "online"
              ? t("devices.details.connected")
              : t("devices.details.lastSeen")
          }
        >
          <Text style={styles.nestedValue}>{connectedLabel}</Text>
        </SettingsRow>
      ) : null}
    </SettingsCollapsibleRow>
  );
}

type ConnectedClientsLoadState =
  | { status: "loading" }
  | { status: "ready"; snapshot: DaemonClientsSnapshot }
  | { status: "error"; message: string };

function useConnectedClients(serverId: string, enabled: boolean): ConnectedClientsLoadState {
  const client = useHostRuntimeClient(serverId);
  const [state, setState] = useState<ConnectedClientsLoadState>({ status: "loading" });

  useEffect(() => {
    if (!enabled || !client) {
      setState({ status: "loading" });
      return;
    }
    let active = true;
    const observation = client.observeConnectedClients();
    const apply = (snapshot: DaemonClientsSnapshot) => {
      if (active) setState({ status: "ready", snapshot });
    };
    const unsubscribe = observation.subscribe({
      snapshot: apply,
      update: (message) => {
        if (message.type === "daemon.clients.changed") {
          apply({
            sessions: message.payload.sessions,
          });
        }
      },
      error: (err) => {
        if (!active) return;
        setState({
          status: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      },
    });
    void observation.ready.then(apply).catch((err: unknown) => {
      if (!active) return;
      setState({
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    });

    return () => {
      active = false;
      unsubscribe();
      void observation.release();
    };
  }, [client, enabled]);

  return state;
}

function useOutboundHosts(serverId: string, enabled: boolean): HostDirectory | null {
  const client = useHostRuntimeClient(serverId);
  const [directory, setDirectory] = useState<HostDirectory | null>(null);

  useEffect(() => {
    if (!enabled || !client) {
      setDirectory(null);
      return;
    }
    let active = true;
    const observation = client.observeHosts();
    const apply = (next: HostDirectory) => {
      if (active) setDirectory(next);
    };
    const unsubscribe = observation.subscribe({
      snapshot: apply,
      update: (message) => {
        if (message.type === "hosts.changed") apply(message.payload.directory);
      },
    });
    void observation.ready.then(apply).catch(() => undefined);

    return () => {
      active = false;
      unsubscribe();
      void observation.release();
    };
  }, [client, enabled]);

  return directory;
}

const EMPTY_SESSIONS: readonly DaemonSessionSummary[] = [];

function ConnectedClientsCardBody({
  isOnline,
  hasServerInfo,
  supportsConnectedClients,
  canViewClients,
  clientsState,
  connectedClients,
  hostNameBySessionId,
  nowMs,
  onRename,
  onResetName,
}: {
  isOnline: boolean;
  hasServerInfo: boolean;
  supportsConnectedClients: boolean;
  canViewClients: boolean;
  clientsState: ConnectedClientsLoadState;
  connectedClients: readonly DaemonSessionSummary[];
  hostNameBySessionId: ReadonlyMap<string, string | null>;
  nowMs: number;
  onRename?: (session: DaemonSessionSummary) => void;
  onResetName?: (session: DaemonSessionSummary) => void;
}) {
  const { t } = useTranslation();
  const updateLinks = useMemo(
    () => [{ href: UPDATES_DOCS_URL, label: t("devices.tailscale.updateDocs") }],
    [t],
  );

  if (!isOnline) {
    return (
      <SettingsRow
        label={t("devices.connected.unavailable")}
        hint={t("workspace.terminal.hostDisconnected")}
      />
    );
  }
  if (hasServerInfo && !supportsConnectedClients) {
    return (
      <SettingsRow
        label={t("devices.connected.updateTitle")}
        hint={t("devices.connected.updateHint")}
        links={updateLinks}
      />
    );
  }
  if (!canViewClients) {
    return (
      <SettingsRow
        label={t("devices.connected.permissionTitle")}
        hint={t("devices.connected.permissionHint")}
      />
    );
  }
  if (clientsState.status === "loading") {
    return <SettingsRow label={t("devices.connected.loading")} />;
  }
  if (clientsState.status === "error") {
    return <SettingsRow label={t("devices.connected.errorTitle")} error={clientsState.message} />;
  }
  if (connectedClients.length === 0) {
    return <SettingsRow label={t("devices.connected.empty")} />;
  }
  return (
    <>
      {connectedClients.map((entry) => (
        <ConnectedClientRow
          key={entry.sessionId}
          session={entry}
          viaHostName={
            entry.viaSessionId ? (hostNameBySessionId.get(entry.viaSessionId) ?? null) : null
          }
          nowMs={nowMs}
          onRename={entry.deviceKey ? onRename : undefined}
          onResetName={entry.deviceKey ? onResetName : undefined}
        />
      ))}
    </>
  );
}

function DevicesAccessSection({
  serverId,
  isOnline,
  serverInfo,
}: {
  serverId: string;
  isOnline: boolean;
  serverInfo: DaemonServerInfo | null;
}) {
  const { t } = useTranslation();
  const [passwordSheetMode, setPasswordSheetMode] = useState<"set" | "change" | null>(null);
  const passwordConfigured = serverInfo?.passwordConfigured === true;
  const passwordManagedByEnv = serverInfo?.passwordManagedByEnv === true;
  const handleOpenPasswordSheet = useCallback(() => {
    setPasswordSheetMode(passwordConfigured ? "change" : "set");
  }, [passwordConfigured]);
  const handleClosePasswordSheet = useCallback(() => {
    setPasswordSheetMode(null);
  }, []);

  // COMPAT(daemonPasswordManagement): added in v0.19.x, remove gate after 2027-06-15.
  const supportsPasswordManagement = serverInfo?.features?.daemonPasswordManagement === true;
  const canManagePassword =
    !serverInfo?.permissions ||
    (serverInfo.permissions.includes("daemon.manage") &&
      serverInfo.permissions.includes("access.manage"));

  if (!isOnline || !supportsPasswordManagement || !canManagePassword) {
    return null;
  }

  let passwordSummary: string;
  let passwordHint: string;
  if (passwordManagedByEnv) {
    passwordSummary = t("devices.access.passwordEnvSummary");
    passwordHint = t("devices.access.passwordEnvHint");
  } else if (passwordConfigured) {
    passwordSummary = t("devices.access.passwordSetSummary");
    passwordHint = t("devices.access.passwordSetHint");
  } else {
    passwordSummary = t("devices.access.passwordNotSetSummary");
    passwordHint = t("devices.access.passwordNotSetHint");
  }

  return (
    <>
      <SettingsSection title={t("devices.access.title")}>
        <SettingsCard testID="devices-access-card">
          <SettingsDetailRow
            label={t("devices.access.passwordLabel")}
            summary={passwordSummary}
            hint={passwordHint}
            disabled={passwordManagedByEnv}
            onPress={handleOpenPasswordSheet}
            testID="devices-password-row"
          />
        </SettingsCard>
      </SettingsSection>
      <DaemonPasswordSheet
        serverId={serverId}
        visible={passwordSheetMode !== null}
        initialMode={passwordSheetMode ?? "set"}
        onClose={handleClosePasswordSheet}
      />
    </>
  );
}

interface DeviceRenaming {
  readonly renaming: DaemonSessionSummary | null;
  readonly openRename?: (session: DaemonSessionSummary) => void;
  readonly closeRename: () => void;
  readonly submitRename: (value: string) => Promise<void>;
  readonly resetName?: (session: DaemonSessionSummary) => void;
}

function useDeviceRenaming(serverId: string, serverInfo: DaemonServerInfo | null): DeviceRenaming {
  const client = useHostRuntimeClient(serverId);
  // COMPAT(clientNames): added in v0.21.x, remove gate after 2027-07-01.
  const supportsClientNames = serverInfo?.features?.clientNames === true;
  const [renaming, setRenaming] = useState<DaemonSessionSummary | null>(null);
  const enabled = supportsClientNames && client !== null;

  const openRename = useCallback((session: DaemonSessionSummary) => setRenaming(session), []);
  const closeRename = useCallback(() => setRenaming(null), []);
  const submitRename = useCallback(
    async (value: string) => {
      if (!client || !renaming?.deviceKey) return;
      await client.renameConnectedClient({ deviceKey: renaming.deviceKey, name: value.trim() });
    },
    [client, renaming],
  );
  const resetName = useCallback(
    (session: DaemonSessionSummary) => {
      if (!client || !session.deviceKey) return;
      void client
        .renameConnectedClient({ deviceKey: session.deviceKey, name: null })
        .catch(() => undefined);
    },
    [client],
  );

  return {
    renaming,
    openRename: enabled ? openRename : undefined,
    closeRename,
    submitRename,
    resetName: enabled ? resetName : undefined,
  };
}

function DeviceRenameSheet({ renaming }: { renaming: DeviceRenaming }) {
  const { t } = useTranslation();
  if (!renaming.openRename) return null;
  return (
    <AdaptiveRenameModal
      visible={renaming.renaming !== null}
      title={t("devices.connected.renameTitle")}
      initialValue={renaming.renaming?.name ?? ""}
      placeholder={t("devices.connected.renamePlaceholder")}
      submitLabel={t("devices.connected.renameSubmit")}
      maxLength={CLIENT_DISPLAY_NAME_MAX_LENGTH}
      onClose={renaming.closeRename}
      onSubmit={renaming.submitRename}
      testID="devices-rename-modal"
    />
  );
}

export function ConnectedDevicesView({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const nowMs = useMinuteTick();
  const connectionStatus = useHostRuntimeSnapshot(serverId)?.connectionStatus;
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);

  const isOnline = connectionStatus === "online";
  // COMPAT(connectedClients): added in v0.19.0, remove gate after 2027-06-01.
  const supportsConnectedClients = serverInfo?.features?.connectedClients === true;
  const supportsConnectedHosts = serverInfo?.features?.connectedHosts === true;
  const canViewClients =
    !serverInfo?.permissions || serverInfo.permissions.includes("access.manage");

  const clientsState = useConnectedClients(
    serverId,
    isOnline && supportsConnectedClients && canViewClients,
  );
  const outboundDirectory = useOutboundHosts(serverId, isOnline && supportsConnectedHosts);

  const sessions =
    clientsState.status === "ready" ? clientsState.snapshot.sessions : EMPTY_SESSIONS;
  const inboundDaemons = useMemo(
    () => sessions.filter((entry) => entry.servesHostLink === true),
    [sessions],
  );
  const connectedClients = useMemo(
    () => sessions.filter((entry) => !entry.servesHostLink),
    [sessions],
  );
  const hostNameBySessionId = useMemo(
    () => new Map(inboundDaemons.map((daemon) => [daemon.sessionId, daemon.name])),
    [inboundDaemons],
  );
  const routedByHostSessionId = useMemo(() => {
    const grouped = new Map<string, DaemonSessionSummary[]>();
    for (const entry of sessions) {
      if (!entry.viaSessionId) continue;
      const list = grouped.get(entry.viaSessionId);
      if (list) list.push(entry);
      else grouped.set(entry.viaSessionId, [entry]);
    }
    return grouped;
  }, [sessions]);

  const deviceRenaming = useDeviceRenaming(serverId, serverInfo);

  const outboundHosts = outboundDirectory?.hosts ?? [];
  const hasConnectedHosts = inboundDaemons.length > 0 || outboundHosts.length > 0;

  return (
    <View>
      <DevicesAccessSection serverId={serverId} isOnline={isOnline} serverInfo={serverInfo} />

      <SettingsSection title={t("devices.connected.title")}>
        <SettingsCard testID="devices-connected-clients-card">
          <ConnectedClientsCardBody
            isOnline={isOnline}
            hasServerInfo={Boolean(serverInfo)}
            supportsConnectedClients={supportsConnectedClients}
            canViewClients={canViewClients}
            clientsState={clientsState}
            connectedClients={connectedClients}
            hostNameBySessionId={hostNameBySessionId}
            nowMs={nowMs}
            onRename={deviceRenaming.openRename}
            onResetName={deviceRenaming.resetName}
          />
        </SettingsCard>
      </SettingsSection>

      <DeviceRenameSheet renaming={deviceRenaming} />

      {isOnline && hasConnectedHosts ? (
        <SettingsSection title={t("devices.hosts.title")}>
          <SettingsCard testID="devices-connected-hosts-card">
            {inboundDaemons.map((daemon) => (
              <InboundDaemonRow
                key={daemon.sessionId}
                daemon={daemon}
                routedSessions={routedByHostSessionId.get(daemon.sessionId) ?? EMPTY_SESSIONS}
                nowMs={nowMs}
              />
            ))}
            {outboundHosts.map((host) => (
              <OutboundHostRow key={host.registrationId} host={host} nowMs={nowMs} />
            ))}
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  nameActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  dotSlot: {
    width: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: theme.borderRadius.full,
  },
  dotOnline: {
    backgroundColor: theme.colors.statusDotSuccess,
  },
  dotWarning: {
    backgroundColor: theme.colors.statusDotWarning,
  },
  dotError: {
    backgroundColor: theme.colors.statusDotDanger,
  },
  dotOffline: {
    backgroundColor: theme.colors.foregroundExtraMuted,
  },
  scopePills: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: theme.spacing[1.5],
  },
  nestedValue: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  nestedMonoValue: {
    fontSize: theme.fontSize.sm,
    fontFamily: theme.fontFamily.mono,
    color: theme.colors.foregroundMuted,
  },
  nestedError: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.statusDanger,
  },
}));
