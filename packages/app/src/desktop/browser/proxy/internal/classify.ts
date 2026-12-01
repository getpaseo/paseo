import { parseHostPort } from "@getpaseo/protocol/daemon-endpoints";
import type {
  DesktopBrowserProxyDaemonTarget,
  DesktopBrowserProxyOriginTarget,
  DesktopBrowserProxyTarget,
} from "@/desktop/host";
import type {
  ActiveConnection,
  HostRuntimeConnectionStatus,
  HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import type { DaemonServerInfo } from "@/stores/session-store";
import type { HostConnection, HostProfile } from "@/types/host-connection";

const IPV4_LOOPBACK_PATTERN = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

export function isLoopbackHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!normalized) return false;
  return (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "::1" ||
    IPV4_LOOPBACK_PATTERN.test(normalized)
  );
}

export function isLoopbackBrowserUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

function isLoopbackDirectTcpEndpoint(endpoint: string): boolean {
  try {
    const { host } = parseHostPort(endpoint);
    return isLoopbackHost(host);
  } catch {
    return false;
  }
}

export function isLocalHostConnection(connection: HostConnection | ActiveConnection): boolean {
  if (connection.type === "directSocket" || connection.type === "directPipe") {
    return true;
  }
  if (connection.type === "directTcp") {
    return isLoopbackDirectTcpEndpoint(connection.endpoint);
  }
  return false;
}

function daemonTargetOf(
  serverId: string,
  connection: HostConnection,
): DesktopBrowserProxyDaemonTarget | null {
  if (connection.type === "directTcp") {
    return {
      type: "directTcp",
      endpoint: connection.endpoint,
      ...(connection.useTls !== undefined ? { useTls: connection.useTls } : {}),
    };
  }
  if (connection.type === "remoteSsh") {
    return {
      type: "remoteSsh",
      host: connection.host,
      ...(connection.sshPort !== undefined ? { sshPort: connection.sshPort } : {}),
      ...(connection.daemonPort !== undefined ? { daemonPort: connection.daemonPort } : {}),
    };
  }
  if (connection.type === "relay") {
    return {
      type: "relay",
      serverId,
      relayEndpoint: connection.relayEndpoint,
      ...(connection.useTls !== undefined ? { useTls: connection.useTls } : {}),
      daemonPublicKeyB64: connection.daemonPublicKeyB64,
      ...(connection.minimumSecurityMode === "protected"
        ? { minimumSecurityMode: "protected" }
        : {}),
    };
  }
  return null;
}

export function extractBrowserProxyTarget(
  serverId: string,
  connection: HostConnection,
): DesktopBrowserProxyDaemonTarget | null {
  if (connection.type === "directTcp" && isLoopbackDirectTcpEndpoint(connection.endpoint)) {
    return null;
  }
  return daemonTargetOf(serverId, connection);
}

export type HostBrowserRouting =
  | { kind: "local" }
  | { kind: "remote"; support: "supported"; target: DesktopBrowserProxyTarget }
  | { kind: "remote"; support: "daemon_update_required" }
  | { kind: "remote"; support: "host_connecting" }
  | { kind: "remote"; support: "host_offline" };

type UnsupportedRouting = Exclude<HostBrowserRouting, { kind: "local" } | { support: "supported" }>;

export interface BrowserRoutingFeatures {
  networkTunnel?: boolean;
  routedNetworkTunnel?: boolean;
}

/** One host as browser routing sees it: saved profile, live connection, and daemon features. */
export interface BrowserRoutingHost {
  serverId: string;
  password?: string;
  connections: readonly HostConnection[];
  activeConnection: ActiveConnection | null;
  activeConnectionId: string | null;
  connectionStatus: HostRuntimeConnectionStatus;
  /** Null until the host's server_info arrives. */
  features: BrowserRoutingFeatures | null;
}

export interface ClassifyHostBrowserRoutingInput extends BrowserRoutingHost {
  /** The host a routed active connection goes through, or null when it is unknown. */
  origin: BrowserRoutingHost | null;
}

export function toBrowserRoutingHost(input: {
  serverId: string;
  profile: Pick<HostProfile, "connections" | "password"> | null;
  snapshot: Pick<
    HostRuntimeSnapshot,
    "activeConnection" | "activeConnectionId" | "connectionStatus"
  > | null;
  serverInfo: Pick<DaemonServerInfo, "features"> | null;
}): BrowserRoutingHost {
  const { serverId, profile, snapshot, serverInfo } = input;
  return {
    serverId,
    ...(profile?.password ? { password: profile.password } : {}),
    connections: profile?.connections ?? [],
    activeConnection: snapshot?.activeConnection ?? null,
    activeConnectionId: snapshot?.activeConnectionId ?? null,
    connectionStatus: snapshot?.connectionStatus ?? "offline",
    features: serverInfo ? (serverInfo.features ?? {}) : null,
  };
}

/** The origin host's serverId when the host is connected through another daemon. */
export function routedOriginServerId(activeConnection: ActiveConnection | null): string | null {
  return activeConnection?.type === "routed" ? activeConnection.endpoint : null;
}

function findMatchingHostConnection(
  connections: readonly HostConnection[],
  activeConnectionId: string | null,
  activeConnection: ActiveConnection | null,
): HostConnection | null {
  if (activeConnectionId) {
    const byId = connections.find((conn) => conn.id === activeConnectionId);
    if (byId) return byId;
  }
  if (activeConnection) {
    const byType = connections.find((conn) => {
      if (conn.type !== activeConnection.type) return false;
      if (conn.type === "directTcp") return conn.endpoint === activeConnection.endpoint;
      if (conn.type === "remoteSsh") return conn.host === activeConnection.endpoint;
      if (conn.type === "relay") return conn.relayEndpoint === activeConnection.endpoint;
      if (conn.type === "routed") return conn.originServerId === activeConnection.endpoint;
      return true;
    });
    if (byType) return byType;
  }
  return null;
}

function unavailableWhileDisconnected(host: BrowserRoutingHost): UnsupportedRouting | null {
  if (host.connectionStatus === "connecting" || host.connectionStatus === "idle") {
    return { kind: "remote", support: "host_connecting" };
  }
  if (host.connectionStatus !== "online") {
    return { kind: "remote", support: "host_offline" };
  }
  return null;
}

/** How Electron main reaches the origin daemon: the origin's active connection and password. */
function originTargetOf(origin: BrowserRoutingHost): DesktopBrowserProxyOriginTarget | null {
  const connection = findMatchingHostConnection(
    origin.connections,
    origin.activeConnectionId,
    origin.activeConnection,
  );
  if (!connection) return null;
  const credentials = origin.password ? { password: origin.password } : {};
  if (connection.type === "directSocket" || connection.type === "directPipe") {
    return { type: connection.type, path: connection.path, ...credentials };
  }
  const daemon = daemonTargetOf(origin.serverId, connection);
  return daemon ? { ...daemon, ...credentials } : null;
}

function classifyRoutedHost(
  host: BrowserRoutingHost,
  originServerId: string,
  origin: BrowserRoutingHost | null,
): HostBrowserRouting {
  const hostUnavailable = unavailableWhileDisconnected(host);
  if (hostUnavailable) return hostUnavailable;
  if (!origin || origin.serverId !== originServerId) {
    return { kind: "remote", support: "host_offline" };
  }
  const originUnavailable = unavailableWhileDisconnected(origin);
  if (originUnavailable) return originUnavailable;

  // COMPAT(routedNetworkTunnel): added in v0.18.3, remove gate after 2027-06-01.
  // Both daemons must pass tunnel_hello through the host channel.
  if (
    host.features?.networkTunnel !== true ||
    host.features.routedNetworkTunnel !== true ||
    origin.features?.routedNetworkTunnel !== true
  ) {
    return { kind: "remote", support: "daemon_update_required" };
  }

  const originTarget = originTargetOf(origin);
  if (!originTarget) {
    return { kind: "remote", support: "host_offline" };
  }
  return {
    kind: "remote",
    support: "supported",
    target: {
      type: "routed",
      serverId: host.serverId,
      originServerId,
      origin: originTarget,
    },
  };
}

export function classifyHostBrowserRouting(
  input: ClassifyHostBrowserRoutingInput,
): HostBrowserRouting {
  const { origin, ...host } = input;
  const { serverId, connections, activeConnection, activeConnectionId, features } = host;

  if (activeConnection) {
    if (isLocalHostConnection(activeConnection)) {
      return { kind: "local" };
    }
    const originServerId = routedOriginServerId(activeConnection);
    if (originServerId) {
      return classifyRoutedHost(host, originServerId, origin);
    }
  } else if (connections.length === 0 || connections.some(isLocalHostConnection)) {
    // No active connection yet (connecting/offline). Distinguish local hosts from remote
    // hosts using saved connection definitions so remote tabs fail closed during startup.
    return { kind: "local" };
  }

  const hostUnavailable = unavailableWhileDisconnected(host);
  if (hostUnavailable) return hostUnavailable;

  // COMPAT(networkTunnel): added in v0.18.0, remove after 2027-05-26 once daemon floor >= v0.18.0.
  if (features?.networkTunnel !== true) {
    return { kind: "remote", support: "daemon_update_required" };
  }

  const matchedConnection = findMatchingHostConnection(
    connections,
    activeConnectionId,
    activeConnection,
  );
  const target = matchedConnection ? extractBrowserProxyTarget(serverId, matchedConnection) : null;
  if (!target) {
    return { kind: "remote", support: "host_offline" };
  }

  return { kind: "remote", support: "supported", target };
}

export function shouldOpenUrlInProxiedWorkspaceBrowser(input: {
  isElectron: boolean;
  url: string;
  routing: HostBrowserRouting;
}): boolean {
  return (
    input.isElectron &&
    isLoopbackBrowserUrl(input.url) &&
    input.routing.kind === "remote" &&
    input.routing.support === "supported"
  );
}
