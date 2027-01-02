import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { TFunction } from "i18next";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import type { DaemonPermission } from "@getpaseo/protocol/messages";
import type { HostDirectory, HostSummary } from "@getpaseo/protocol/hosts";
import {
  SettingsCard,
  SettingsCollapsibleRow,
  SettingsDetailRow,
  SettingsRow,
  SettingsSection,
} from "@/components/settings";
import { StatusBadge } from "@/components/ui/status-badge";
import { useRetainedValue } from "@/hooks/use-retained-value";
import {
  useHostRuntimeClient,
  useHostRuntimeSnapshot,
  type HostRuntimeConnectionStatus,
} from "@/runtime/host-runtime";
import { useSessionStore, type DaemonServerInfo } from "@/stores/session-store";
import { ICON_SIZE } from "@/styles/theme";
import {
  formatAppDetail,
  formatAuthMethodLabel,
  formatDeviceDetail,
  formatDurationLabel,
  formatSessionHint,
  formatSessionTitle,
  formatTransportLabel,
  describeSessionStatus,
} from "./device-display";
import { partitionSessions, type LiveClients } from "./live-clients";
import { summarizePermissions } from "./scope-summary";
import { StatusDot, type StatusDotTone } from "@/components/ui/status-dot";
import { DaemonPasswordSheet } from "./daemon-password-sheet";
import type { RelayRowProps } from "./relay-row";
import { UPDATES_DOCS_URL } from "./updates-docs";
import { useEveryConnection, useLiveClients } from "./use-live-clients";
import type { DaemonPasswordMode } from "./daemon-password-form-model";
import { WaysToConnectRow } from "./ways-to-connect";

const RELATIVE_TIME_REFRESH_MS = 60_000;

const STATUS_DOTS: Record<StatusDotTone, React.ReactNode> = {
  online: <StatusDot tone="online" slotWidth={ICON_SIZE.lg} />,
  warning: <StatusDot tone="warning" slotWidth={ICON_SIZE.lg} />,
  error: <StatusDot tone="error" slotWidth={ICON_SIZE.lg} />,
  offline: <StatusDot tone="offline" slotWidth={ICON_SIZE.lg} />,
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

function ConnectedClientRow({
  session,
  viaHostName,
  nowMs,
}: {
  session: DaemonSessionSummary;
  viaHostName: string | null;
  nowMs: number;
}) {
  const { t } = useTranslation();
  const { isReconnecting, tone, label: reconnectingLabel } = describeSessionStatus(session, t);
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
      summary={reconnectingLabel}
      trailing={trailing}
      testID={`devices-client-${session.sessionId}`}
    >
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
  const { isReconnecting, tone, label: reconnectingLabel } = describeSessionStatus(daemon, t);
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
      summary={reconnectingLabel}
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

type OutboundHostsLoadState =
  | { status: "loading" }
  | { status: "ready"; directory: HostDirectory }
  | { status: "unavailable" };

function useOutboundHosts(
  serverId: string,
  { isOnline, supported }: { isOnline: boolean; supported: boolean },
): OutboundHostsLoadState {
  const client = useHostRuntimeClient(serverId);
  const enabled = isOnline && supported;
  const [state, setState] = useState<OutboundHostsLoadState>({ status: "loading" });

  useEffect(() => {
    if (!enabled || !client) {
      setState(isOnline && !supported ? { status: "unavailable" } : { status: "loading" });
      return;
    }
    let active = true;
    setState({ status: "loading" });
    const observation = client.observeHosts();
    const apply = (directory: HostDirectory) => {
      if (active) setState({ status: "ready", directory });
    };
    const unsubscribe = observation.subscribe({
      snapshot: apply,
      update: (message) => {
        if (message.type === "hosts.changed") apply(message.payload.directory);
      },
      error: () => {
        if (active) setState({ status: "unavailable" });
      },
    });
    void observation.ready.then(apply).catch(() => {
      if (active) setState({ status: "unavailable" });
    });

    return () => {
      active = false;
      unsubscribe();
      void observation.release();
    };
  }, [client, enabled, isOnline, supported]);

  if (isOnline && !supported) return { status: "unavailable" };
  return state;
}

const EMPTY_SESSIONS: readonly DaemonSessionSummary[] = [];

function ConnectedClientsCardBody({
  isOnline,
  clients,
  connectedClients,
  hostNameBySessionId,
  nowMs,
}: {
  isOnline: boolean;
  clients: LiveClients;
  connectedClients: readonly DaemonSessionSummary[];
  hostNameBySessionId: ReadonlyMap<string, string | null>;
  nowMs: number;
}) {
  const { t } = useTranslation();
  const updateLinks = useMemo(
    () => [{ href: UPDATES_DOCS_URL, label: t("devices.updateDocs") }],
    [t],
  );

  if (!isOnline && clients.status !== "ready") {
    return (
      <SettingsRow
        label={t("devices.connected.unavailable")}
        hint={t("workspace.terminal.hostDisconnected")}
      />
    );
  }
  if (clients.status === "unavailable" && clients.reason === "unsupported") {
    return (
      <SettingsRow
        label={t("devices.connected.updateTitle")}
        hint={t("devices.connected.updateHint")}
        links={updateLinks}
      />
    );
  }
  if (clients.status === "unavailable") {
    return (
      <SettingsRow
        label={t("devices.connected.permissionTitle")}
        hint={t("devices.connected.permissionHint")}
      />
    );
  }
  if (clients.status === "loading") {
    return <SettingsRow label={t("devices.connected.loading")} />;
  }
  if (clients.status === "error") {
    return <SettingsRow label={t("devices.connected.errorTitle")} error={clients.message} />;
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
        />
      ))}
    </>
  );
}

function describePassword(
  t: TFunction,
  password: { managedByEnv: boolean; configured: boolean; besideAccessControl: boolean },
): string | undefined {
  if (password.managedByEnv) return t("devices.access.passwordEnvHint");
  if (password.besideAccessControl) return undefined;
  return t(
    password.configured ? "devices.access.passwordSetHint" : "devices.access.passwordNotSetHint",
  );
}

export function DevicesAccessSection({
  serverId,
  disabled,
  serverInfo,
  connections,
  accessControl,
  waysToConnect,
  callout,
}: {
  serverId: string;
  /** Disables row actions while the host is away or refreshing without unmounting an open password sheet. */
  disabled: boolean;
  serverInfo: DaemonServerInfo | null;
  /** Every connection, for naming those a new password ends. */
  connections: LiveClients;
  /**
   * The row below the password row, on a host with accounts. The page already says who may
   * connect there, so the password row drops its own hint.
   */
  accessControl?: ReactNode;
  /** The last row: the ways into the host, for whoever may change them. */
  waysToConnect?: RelayRowProps | null;
  /** Shown under the card. */
  callout?: ReactNode;
}) {
  const { t } = useTranslation();
  const [passwordSheetMode, setPasswordSheetMode] = useState<DaemonPasswordMode | null>(null);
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

  const showPassword = supportsPasswordManagement && canManagePassword;

  if (!showPassword && !accessControl && !waysToConnect) {
    return null;
  }

  const rowDisabled = disabled || passwordManagedByEnv;

  return (
    <>
      <SettingsSection title={t("devices.access.title")}>
        <SettingsCard testID="devices-access-card">
          {showPassword ? (
            <SettingsDetailRow
              label={t("devices.access.passwordLabel")}
              summary={t(
                passwordConfigured ? "devices.access.passwordOn" : "devices.access.passwordOff",
              )}
              hint={describePassword(t, {
                managedByEnv: passwordManagedByEnv,
                configured: passwordConfigured,
                besideAccessControl: Boolean(accessControl),
              })}
              disabled={rowDisabled}
              onPress={handleOpenPasswordSheet}
              testID="devices-password-row"
            />
          ) : null}
          {accessControl}
          {waysToConnect ? <WaysToConnectRow {...waysToConnect} /> : null}
        </SettingsCard>
        {callout}
      </SettingsSection>
      {showPassword ? (
        <DaemonPasswordSheet
          serverId={serverId}
          clients={connections}
          visible={passwordSheetMode !== null}
          mode={passwordSheetMode ?? "set"}
          onClose={handleClosePasswordSheet}
        />
      ) : null}
    </>
  );
}

export interface DevicesData {
  serverId: string;
  nowMs: number;
  isOnline: boolean;
  connectionStatus: HostRuntimeConnectionStatus;
  serverInfo: DaemonServerInfo | null;
  /** `server_info.features.daemonAccounts`: the host has accounts, protection and invitations. */
  daemonAccounts: boolean;
  /** The sessions the page lists. */
  clients: LiveClients;
  /** Every session, for which devices are online and what a change disconnects. The page does not list it. */
  connections: LiveClients;
  connectedClients: readonly DaemonSessionSummary[];
  inboundDaemons: readonly DaemonSessionSummary[];
  hostNameBySessionId: ReadonlyMap<string, string | null>;
  routedByHostSessionId: ReadonlyMap<string, DaemonSessionSummary[]>;
  outboundHosts: readonly HostSummary[];
}

const EMPTY_HOSTS: readonly HostSummary[] = [];

export function useDevicesData(serverId: string): DevicesData {
  const nowMs = useMinuteTick();
  const snapshot = useHostRuntimeSnapshot(serverId);
  const connectionStatus: HostRuntimeConnectionStatus = snapshot?.connectionStatus ?? "connecting";
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);

  const isOnline = connectionStatus === "online";
  const supportsConnectedHosts = serverInfo?.features?.connectedHosts === true;
  const daemonAccounts = serverInfo?.features?.daemonAccounts === true;

  const clients = useLiveClients(serverId);
  // Kept with the page, so a sheet names who it disconnects from its first frame.
  const connections = useEveryConnection(serverId);
  const liveOutbound = useOutboundHosts(serverId, {
    isOnline,
    supported: supportsConnectedHosts,
  });
  // Retain the last settled host directory across disconnects, and clear it if a reconnect fails
  // or reports that connected hosts are no longer supported.
  const outbound = useRetainedValue(liveOutbound, isOnline && liveOutbound.status !== "loading");

  const sessions = clients.status === "ready" ? clients.sessions : EMPTY_SESSIONS;
  const { hostLinks: inboundDaemons, clients: connectedClients } = useMemo(
    () => partitionSessions(sessions),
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

  return {
    serverId,
    nowMs,
    isOnline,
    connectionStatus,
    serverInfo,
    daemonAccounts,
    clients,
    connections,
    connectedClients,
    inboundDaemons,
    hostNameBySessionId,
    routedByHostSessionId,
    outboundHosts: outbound.status === "ready" ? outbound.directory.hosts : EMPTY_HOSTS,
  };
}

export function ConnectedClientsSection({
  data,
  children,
}: {
  data: DevicesData;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <SettingsSection title={t("devices.connected.title")}>
      <SettingsCard testID="devices-connected-clients-card">
        <ConnectedClientsCardBody
          isOnline={data.isOnline}
          clients={data.clients}
          connectedClients={data.connectedClients}
          hostNameBySessionId={data.hostNameBySessionId}
          nowMs={data.nowMs}
        />
        {children}
      </SettingsCard>
    </SettingsSection>
  );
}

export function HostsSectionIfAny({ data }: { data: DevicesData }) {
  const { t } = useTranslation();
  const hasConnectedHosts = data.inboundDaemons.length > 0 || data.outboundHosts.length > 0;
  if (!hasConnectedHosts) return null;
  return (
    <SettingsSection title={t("devices.hosts.title")}>
      <SettingsCard testID="devices-connected-hosts-card">
        {data.inboundDaemons.map((daemon) => (
          <InboundDaemonRow
            key={daemon.sessionId}
            daemon={daemon}
            routedSessions={data.routedByHostSessionId.get(daemon.sessionId) ?? EMPTY_SESSIONS}
            nowMs={data.nowMs}
          />
        ))}
        {data.outboundHosts.map((host) => (
          <OutboundHostRow key={host.registrationId} host={host} nowMs={data.nowMs} />
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}

/** The Devices screen of a host without accounts: its password and every connected client. */
export function LegacyDevicesView({ data, disabled }: { data: DevicesData; disabled: boolean }) {
  return (
    <View>
      <DevicesAccessSection
        serverId={data.serverId}
        disabled={disabled}
        serverInfo={data.serverInfo}
        connections={data.connections}
      />
      <ConnectedClientsSection data={data} />
      <HostsSectionIfAny data={data} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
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
