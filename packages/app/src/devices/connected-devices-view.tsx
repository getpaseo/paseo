import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { TFunction } from "i18next";
import type {
  DaemonClientsSnapshot,
  DaemonSessionSummary,
} from "@getpaseo/protocol/daemon-clients";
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
import { useHostRuntimeClient, useHostRuntimeSnapshot, useHosts } from "@/runtime/host-runtime";
import { useSessionStore, type DaemonServerInfo } from "@/stores/session-store";
import {
  formatAppDetail,
  formatAuthMethodLabel,
  formatDeviceDetail,
  formatDurationLabel,
  formatSessionHint,
  formatSessionTitle,
  formatTransportLabel,
} from "./device-display";
import { summarizePermissions } from "./scope-summary";
import { StatusDot, type StatusDotTone } from "./status-dot";
import { DaemonPasswordSheet } from "./daemon-password-sheet";
import { TailscaleSection } from "./ways-to-connect";
import {
  OtherConnectionsSection,
  ProtectionRows,
  SharedAccessSection,
  TurnOnProtectionSheet,
  YourAccountSection,
  buildDevicesScreenModel,
  useAccessActions,
  useDaemonAccess,
  type DaemonAccess,
  type AccountView,
  type DevicesScreenModel,
} from "./access";

const UPDATES_DOCS_URL = "https://paseo.sh/docs/updates";
const RELATIVE_TIME_REFRESH_MS = 60_000;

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
const EMPTY_HOSTS: readonly HostSummary[] = [];

function ConnectedClientsCardBody({
  isOnline,
  hasServerInfo,
  supportsConnectedClients,
  canViewClients,
  clientsState,
  connectedClients,
  hostNameBySessionId,
  nowMs,
}: {
  isOnline: boolean;
  hasServerInfo: boolean;
  supportsConnectedClients: boolean;
  canViewClients: boolean;
  clientsState: ConnectedClientsLoadState;
  connectedClients: readonly DaemonSessionSummary[];
  hostNameBySessionId: ReadonlyMap<string, string | null>;
  nowMs: number;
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
        />
      ))}
    </>
  );
}

function DevicesAccessSection({
  serverId,
  isOnline,
  serverInfo,
  protectionOn = false,
  children,
}: {
  serverId: string;
  isOnline: boolean;
  serverInfo: DaemonServerInfo | null;
  /** With protection on, a missing password is not what lets people in, so the row stays quiet. */
  protectionOn?: boolean;
  /** Rows above the password row, such as the protection switches. */
  children?: React.ReactNode;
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
  const showPassword = supportsPasswordManagement && canManagePassword;

  if (!isOnline || (!showPassword && !children)) {
    return null;
  }

  let passwordSummary: string;
  let passwordHint: string | undefined;
  if (passwordManagedByEnv) {
    passwordSummary = t("devices.access.passwordEnvSummary");
    passwordHint = t("devices.access.passwordEnvHint");
  } else if (passwordConfigured) {
    passwordSummary = t("devices.access.passwordSetSummary");
    passwordHint = t("devices.access.passwordSetHint");
  } else {
    passwordSummary = t("devices.access.passwordNotSetSummary");
    passwordHint = protectionOn ? undefined : t("devices.access.passwordNotSetHint");
  }

  return (
    <>
      <SettingsSection title={t("devices.access.title")}>
        <SettingsCard testID="devices-access-card">
          {children}
          {showPassword ? (
            <SettingsDetailRow
              label={t("devices.access.passwordLabel")}
              summary={passwordSummary}
              hint={passwordHint}
              disabled={passwordManagedByEnv}
              onPress={handleOpenPasswordSheet}
              testID="devices-password-row"
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
      {showPassword ? (
        <DaemonPasswordSheet
          serverId={serverId}
          visible={passwordSheetMode !== null}
          initialMode={passwordSheetMode ?? "set"}
          onClose={handleClosePasswordSheet}
        />
      ) : null}
    </>
  );
}

function ConnectedHostsSection({
  inboundDaemons,
  outboundHosts,
  routedByHostSessionId,
  nowMs,
}: {
  inboundDaemons: readonly DaemonSessionSummary[];
  outboundHosts: readonly HostSummary[];
  routedByHostSessionId: ReadonlyMap<string, DaemonSessionSummary[]>;
  nowMs: number;
}) {
  const { t } = useTranslation();
  return (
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
  );
}

function AccountsLoadRow({
  state,
}: {
  state: { status: "loading" } | { status: "error"; message: string };
}) {
  const { t } = useTranslation();
  return (
    <SettingsSection title={t("devices.access.title")}>
      <SettingsCard testID="devices-access-card">
        {state.status === "loading" ? (
          <SettingsRow label={t("devices.access.loading")} />
        ) : (
          <SettingsRow label={t("devices.access.loadError")} error={state.message} />
        )}
      </SettingsCard>
    </SettingsSection>
  );
}

interface DevicesData {
  serverId: string;
  nowMs: number;
  isOnline: boolean;
  serverInfo: DaemonServerInfo | null;
  daemonAccounts: boolean;
  supportsConnectedClients: boolean;
  canViewClients: boolean;
  clientsState: ConnectedClientsLoadState;
  /** Every live session, host links included. */
  sessions: readonly DaemonSessionSummary[];
  connectedClients: readonly DaemonSessionSummary[];
  inboundDaemons: readonly DaemonSessionSummary[];
  hostNameBySessionId: ReadonlyMap<string, string | null>;
  routedByHostSessionId: ReadonlyMap<string, DaemonSessionSummary[]>;
  outboundHosts: readonly HostSummary[];
}

function useDevicesData(serverId: string): DevicesData {
  const nowMs = useMinuteTick();
  const connectionStatus = useHostRuntimeSnapshot(serverId)?.connectionStatus;
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);

  const isOnline = connectionStatus === "online";
  // COMPAT(connectedClients): added in v0.19.0, remove gate after 2027-06-01.
  const supportsConnectedClients = serverInfo?.features?.connectedClients === true;
  const supportsConnectedHosts = serverInfo?.features?.connectedHosts === true;
  const daemonAccounts = serverInfo?.features?.daemonAccounts === true;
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

  return {
    serverId,
    nowMs,
    isOnline,
    serverInfo,
    daemonAccounts,
    supportsConnectedClients,
    canViewClients,
    clientsState,
    sessions,
    connectedClients,
    inboundDaemons,
    hostNameBySessionId,
    routedByHostSessionId,
    outboundHosts: outboundDirectory?.hosts ?? EMPTY_HOSTS,
  };
}

function ConnectedClientsSection({ data }: { data: DevicesData }) {
  const { t } = useTranslation();
  return (
    <SettingsSection title={t("devices.connected.title")}>
      <SettingsCard testID="devices-connected-clients-card">
        <ConnectedClientsCardBody
          isOnline={data.isOnline}
          hasServerInfo={Boolean(data.serverInfo)}
          supportsConnectedClients={data.supportsConnectedClients}
          canViewClients={data.canViewClients}
          clientsState={data.clientsState}
          connectedClients={data.connectedClients}
          hostNameBySessionId={data.hostNameBySessionId}
          nowMs={data.nowMs}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

function HostsSectionIfAny({ data }: { data: DevicesData }) {
  const hasConnectedHosts = data.inboundDaemons.length > 0 || data.outboundHosts.length > 0;
  if (!data.isOnline || !hasConnectedHosts) return null;
  return (
    <ConnectedHostsSection
      inboundDaemons={data.inboundDaemons}
      outboundHosts={data.outboundHosts}
      routedByHostSessionId={data.routedByHostSessionId}
      nowMs={data.nowMs}
    />
  );
}

/** The Devices screen of a daemon that has no accounts. */
function LegacyDevicesView({ data }: { data: DevicesData }) {
  return (
    <View>
      <DevicesAccessSection
        serverId={data.serverId}
        isOnline={data.isOnline}
        serverInfo={data.serverInfo}
      />
      <ConnectedClientsSection data={data} />
      <HostsSectionIfAny data={data} />
    </View>
  );
}

function useAccountsScreenModel(
  data: DevicesData,
  access: DaemonAccess,
): { model: DevicesScreenModel | null; nowMs: number } {
  const { serverInfo } = data;
  // A directory that just arrived is newer than the minute tick, so a fresh invite reads its full
  // time instead of a minute more.
  const readyAccess = access.state.status === "ready" ? access.state : null;
  const nowMs = Math.max(data.nowMs, readyAccess?.directoryReceivedAtMs ?? 0);
  const model = useMemo<DevicesScreenModel | null>(() => {
    if (!readyAccess) return null;
    return buildDevicesScreenModel({
      daemonAccounts: true,
      serverPermissions: serverInfo?.permissions,
      policy: readyAccess.policy,
      currentAccount: readyAccess.currentAccount,
      accounts: readyAccess.accounts,
      invitations: readyAccess.invitations,
      liveSessions: data.canViewClients ? data.sessions : null,
      currentDevicePublicKeyB64: access.currentDevicePublicKeyB64,
      nowMs,
    });
  }, [
    access.currentDevicePublicKeyB64,
    data.canViewClients,
    data.sessions,
    nowMs,
    readyAccess,
    serverInfo?.permissions,
  ]);
  return { model, nowMs };
}

function AccountsDevicesView({
  data,
  onAddDeviceForAccount,
}: {
  data: DevicesData;
  onAddDeviceForAccount?: (account: AccountView) => void;
}) {
  const { t } = useTranslation();
  const { serverId, serverInfo, isOnline } = data;
  const access = useDaemonAccess(serverId, isOnline);
  const actions = useAccessActions(access);
  const hostLabel = useHosts().find((host) => host.serverId === serverId)?.label ?? null;
  const [turnOnProtectionOpen, setTurnOnProtectionOpen] = useState(false);
  const handleRequestTurnOn = useCallback(() => setTurnOnProtectionOpen(true), []);
  const handleCloseTurnOn = useCallback(() => setTurnOnProtectionOpen(false), []);
  const { turnOnProtection } = actions;
  const handleConfirmTurnOn = useCallback(async () => {
    await turnOnProtection();
    setTurnOnProtectionOpen(false);
  }, [turnOnProtection]);
  const passwordConfigured = serverInfo?.passwordConfigured === true;
  const canConfigureConnectivity =
    !serverInfo?.permissions || serverInfo.permissions.includes("daemon.manage");

  const { model, nowMs } = useAccountsScreenModel(data, access);

  if (!isOnline) {
    return <LegacyDevicesView data={data} />;
  }
  if (access.state.status !== "ready") {
    return (
      <View>
        <AccountsLoadRow state={access.state} />
      </View>
    );
  }
  if (!model) return null;

  const connectivity = canConfigureConnectivity ? <TailscaleSection serverId={serverId} /> : null;
  switch (model.mode) {
    case "legacy":
      return <LegacyDevicesView data={data} />;
    case "collaborator":
      return (
        <View>
          <YourAccountSection account={model.yourAccount} nowMs={nowMs} actions={actions} />
        </View>
      );
    case "owner_open":
      return (
        <View>
          <DevicesAccessSection serverId={serverId} isOnline={isOnline} serverInfo={serverInfo}>
            <ProtectionRows
              protectionOn={false}
              relayRequiresAuth={model.relayRequiresAuth}
              passwordConfigured={passwordConfigured}
              actions={actions}
              onRequestTurnOn={handleRequestTurnOn}
            />
          </DevicesAccessSection>
          {model.yourAccount ? (
            <YourAccountSection account={model.yourAccount} nowMs={nowMs} actions={actions} />
          ) : null}
          <SharedAccessSection
            accounts={model.sharedAccounts}
            invitations={model.pendingInvitations}
            nowMs={nowMs}
            actions={actions}
            onAddDeviceForAccount={onAddDeviceForAccount}
          />
          {connectivity}
          <ConnectedClientsSection data={data} />
          <HostsSectionIfAny data={data} />
          <TurnOnProtectionSheet
            visible={turnOnProtectionOpen}
            hostName={hostLabel ?? serverInfo?.hostname ?? t("devices.hosts.unnamed")}
            impact={model.protectionImpact}
            clientsStatus={data.clientsState.status}
            passwordConfigured={passwordConfigured}
            onConfirm={handleConfirmTurnOn}
            onClose={handleCloseTurnOn}
          />
        </View>
      );
    case "owner_protected":
      return (
        <View>
          <DevicesAccessSection
            serverId={serverId}
            isOnline={isOnline}
            serverInfo={serverInfo}
            protectionOn
          >
            <ProtectionRows
              protectionOn
              relayRequiresAuth={model.relayRequiresAuth}
              passwordConfigured={passwordConfigured}
              actions={actions}
              onRequestTurnOn={handleRequestTurnOn}
            />
          </DevicesAccessSection>
          <YourAccountSection account={model.yourAccount} nowMs={nowMs} actions={actions} />
          <SharedAccessSection
            accounts={model.sharedAccounts}
            invitations={model.pendingInvitations}
            nowMs={nowMs}
            actions={actions}
            onAddDeviceForAccount={onAddDeviceForAccount}
          />
          <OtherConnectionsSection sessions={model.otherConnections} />
          {connectivity}
          <HostsSectionIfAny data={data} />
        </View>
      );
  }
}

export function ConnectedDevicesView({
  serverId,
  onAddDeviceForAccount,
}: {
  serverId: string;
  /** Offers "Add device" on shared accounts when the caller can handle it. */
  onAddDeviceForAccount?: (account: AccountView) => void;
}) {
  const data = useDevicesData(serverId);
  if (!data.daemonAccounts) {
    return <LegacyDevicesView data={data} />;
  }
  return <AccountsDevicesView data={data} onAddDeviceForAccount={onAddDeviceForAccount} />;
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
