import type { ActiveConnection } from "@/runtime/host-runtime";
import type { HostConnection, HostProfile } from "@/types/host-connection";

/** Compact surfaces (host picker, list rows, badges) name every local route "Local". */
export type HostConnectionKind = "local" | "relay" | "tailscale" | "ssh" | "direct" | "routed";

/** The detail surface tells the three local transports apart. */
export type HostConnectionDetailKind =
  | HostConnectionKind
  | "localSocket"
  | "localPipe"
  | "localhost";

/** Plain "Local" says it all, so it is the only compact kind without an address. */
export type CompactConnectionFacet =
  | { kind: "local" }
  | { kind: Exclude<HostConnectionKind, "local">; endpoint: string };

export interface DetailConnectionFacet {
  kind: HostConnectionDetailKind;
  endpoint: string;
}

/**
 * One route, described for both kinds of surface. Callers pick `compact` or `detail`
 * by where they render, never by looking at the transport.
 */
export interface HostConnectionDisplay {
  compact: CompactConnectionFacet;
  detail: DetailConnectionFacet;
}

export interface DescribeConnectionOptions {
  /** The route belongs to the daemon running on this machine. */
  isLocalHost?: boolean;
  /** Known hosts, used to name the origin of a routed connection. */
  hosts?: readonly HostProfile[];
}

// Standard secure/plain web ports carry no information in the host display, so
// "relay.paseo.sh:443" reads as "relay.paseo.sh" while "127.0.0.1:6767" is kept.
export function formatConnectionEndpoint(endpoint: string): string {
  return endpoint.replace(/:(?:443|80)$/, "");
}

function extractEndpointHost(endpoint: string): string {
  const trimmed = endpoint.trim().toLowerCase();
  if (!trimmed) return "";

  const withoutScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  const authority = withoutScheme.split("/")[0] ?? "";
  const hostPort = authority.includes("@")
    ? authority.slice(authority.lastIndexOf("@") + 1)
    : authority;

  if (hostPort.startsWith("[")) {
    const closeBracket = hostPort.indexOf("]");
    return closeBracket > 1 ? hostPort.slice(1, closeBracket) : hostPort;
  }

  const firstColon = hostPort.indexOf(":");
  const lastColon = hostPort.lastIndexOf(":");
  if (firstColon !== -1 && firstColon === lastColon) {
    return hostPort.slice(0, firstColon);
  }
  return hostPort;
}

function isTailscaleIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : Number.NaN));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return false;
  }
  // Tailscale assigns addresses from the RFC 6598 CGNAT range 100.64.0.0/10.
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

function isTailscaleIpv6(host: string): boolean {
  return host.startsWith("fd7a:115c:a1e0:");
}

export function isTailscaleEndpoint(endpoint: string): boolean {
  const host = extractEndpointHost(endpoint);
  if (!host) return false;
  if (host.endsWith(".ts.net") && host.length > ".ts.net".length) {
    return true;
  }
  return isTailscaleIpv4(host) || isTailscaleIpv6(host);
}

export function isLoopbackEndpoint(endpoint: string): boolean {
  const host = extractEndpointHost(endpoint);
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

const WINDOWS_PIPE_PREFIX = /^\\\\\.\\pipe\\/i;

// Socket paths live in a per-user temp directory, so only the last two segments identify the
// route: "/var/folders/.../T/paseo-501/owner-a1b2.sock" reads as "…/paseo-501/owner-a1b2.sock".
function shortenSocketPath(path: string): string {
  const segments = path.split(/[\\/]/).filter(Boolean);
  if (segments.length <= 2) return path;
  return `…/${segments.slice(-2).join("/")}`;
}

function shortenPipeName(path: string): string {
  return path.replace(WINDOWS_PIPE_PREFIX, "");
}

function sameDisplay(
  kind: Exclude<HostConnectionKind, "local">,
  endpoint: string,
): HostConnectionDisplay {
  return { compact: { kind, endpoint }, detail: { kind, endpoint } };
}

function describeTcp(endpoint: string, isLocalHost: boolean): HostConnectionDisplay {
  const formatted = formatConnectionEndpoint(endpoint);
  if (isLocalHost && isLoopbackEndpoint(endpoint)) {
    return {
      compact: { kind: "local" },
      detail: { kind: "localhost", endpoint: formatted },
    };
  }
  if (isTailscaleEndpoint(endpoint)) {
    return sameDisplay("tailscale", formatted);
  }
  return sameDisplay("direct", formatted);
}

// Active connections and saved connections name their address differently. This is the one
// place that knows both, so the display rules below exist once.
type Route =
  | { type: "directSocket"; path: string }
  | { type: "directPipe"; path: string }
  | { type: "directTcp"; endpoint: string }
  | { type: "relay"; endpoint: string }
  | { type: "remoteSsh"; endpoint: string }
  | { type: "routed"; originServerId: string };

function routeOfHostConnection(connection: HostConnection): Route {
  switch (connection.type) {
    case "directSocket":
    case "directPipe":
      return { type: connection.type, path: connection.path };
    case "directTcp":
      return { type: "directTcp", endpoint: connection.endpoint };
    case "relay":
      return { type: "relay", endpoint: connection.relayEndpoint };
    case "remoteSsh":
      return { type: "remoteSsh", endpoint: connection.host };
    case "routed":
      return { type: "routed", originServerId: connection.originServerId };
  }
}

function routeOfActiveConnection(connection: ActiveConnection): Route {
  switch (connection.type) {
    case "directSocket":
    case "directPipe":
      return { type: connection.type, path: connection.endpoint };
    case "routed":
      return { type: "routed", originServerId: connection.endpoint };
    case "directTcp":
    case "relay":
    case "remoteSsh":
      return { type: connection.type, endpoint: connection.endpoint };
  }
}

function describeRoute(route: Route, options: DescribeConnectionOptions): HostConnectionDisplay {
  switch (route.type) {
    case "directSocket":
      return {
        compact: { kind: "local" },
        detail: { kind: "localSocket", endpoint: shortenSocketPath(route.path) },
      };
    case "directPipe":
      return {
        compact: { kind: "local" },
        detail: { kind: "localPipe", endpoint: shortenPipeName(route.path) },
      };
    case "directTcp":
      return describeTcp(route.endpoint, options.isLocalHost === true);
    case "relay":
      return sameDisplay("relay", formatConnectionEndpoint(route.endpoint));
    case "remoteSsh":
      return sameDisplay("ssh", route.endpoint);
    case "routed": {
      const origin = options.hosts?.find((host) => host.serverId === route.originServerId);
      return sameDisplay("routed", origin?.label ?? route.originServerId);
    }
  }
}

/** Describes one saved route, such as a row under "How this device connects". */
export function describeHostConnection(
  connection: HostConnection,
  options: DescribeConnectionOptions = {},
): HostConnectionDisplay {
  return describeRoute(routeOfHostConnection(connection), options);
}

/** Describes the active connection of a host that is up. */
export function describeActiveConnection(
  connection: ActiveConnection,
  options: DescribeConnectionOptions = {},
): HostConnectionDisplay {
  return describeRoute(routeOfActiveConnection(connection), options);
}

/**
 * Describes the route a host is reached by: the active connection while one is up, otherwise
 * the preferred saved route, otherwise the first. Null when the host has no routes.
 */
export function describeDisplayedConnection({
  host,
  activeConnection,
  ...options
}: DescribeConnectionOptions & {
  host: HostProfile | undefined;
  activeConnection: ActiveConnection | null;
}): HostConnectionDisplay | null {
  if (activeConnection) {
    return describeActiveConnection(activeConnection, options);
  }
  const preferred = host?.connections.find(
    (connection) => connection.id === host.preferredConnectionId,
  );
  const connection = preferred ?? host?.connections[0];
  return connection ? describeHostConnection(connection, options) : null;
}
