import {
  buildConnectionOffer,
  isRelayPreimageRouteId,
  type ConnectionOffer,
} from "./connection-offer-wire.js";

export interface HostPortParts {
  host: string;
  port: number;
  isIpv6: boolean;
}

export interface ConnectionUriParts extends HostPortParts {
  useTls: boolean;
}

export interface ParsedConnectionUri extends ConnectionUriParts {
  password?: string;
  invite?: string;
}

/** The pairing invitation, when present, travels on `offer.invite`. */
export interface ParsedRelayConnectionUri {
  offer: ConnectionOffer;
  password?: string;
}

function readSingleOptionalInvite(
  searchParams: URLSearchParams,
  context: string,
): string | undefined {
  const invites = searchParams.getAll("invite");
  if (invites.length > 1) {
    throw new Error(`${context} has duplicate invite parameters`);
  }
  const invite = invites[0];
  return invite && invite.length > 0 ? invite : undefined;
}

function readRelayRouteFromParams(searchParams: URLSearchParams): string | undefined {
  const routes = searchParams.getAll("route");
  if (routes.length > 1) {
    throw new Error("Relay connection URI has duplicate route parameters");
  }
  const routeId = routes[0];
  if (routeId !== undefined && !isRelayPreimageRouteId(routeId)) {
    throw new Error("Relay connection URI has an invalid route");
  }
  return routeId;
}

export function parseRelayConnectionUri(input: string): ParsedRelayConnectionUri {
  const trimmed = input.trim();
  const connectIndex = trimmed.indexOf("#connect=");
  const uri =
    connectIndex >= 0
      ? decodeURIComponent(trimmed.slice(connectIndex + "#connect=".length))
      : trimmed;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new Error("Invalid relay connection URI");
  }
  if (url.protocol !== "relay:" || !url.hostname || !url.port || url.username || url.password) {
    throw new Error("Invalid relay connection URI");
  }
  const serverId = decodeURIComponent(url.pathname.slice(1));
  const key = url.searchParams.get("key");
  if (!serverId || !key || serverId.includes("/")) {
    throw new Error("Relay connection URI requires a server id and key");
  }
  const endpoint = normalizeHostPort(url.host);
  const password = url.searchParams.get("password") || undefined;
  const security = url.searchParams.get("security");
  if (security !== null && security !== "protected") {
    throw new Error("Relay connection URI has an unsupported security mode");
  }
  const routeId = readRelayRouteFromParams(url.searchParams);
  const invite = readSingleOptionalInvite(url.searchParams, "Relay connection URI");
  const useTls = url.searchParams.get("ssl") === "true";
  const offer = buildConnectionOffer({
    serverId,
    daemonPublicKeyB64: key,
    endpoint,
    useTls,
    routeId,
    ...(security === "protected" ? { minimumSecurityMode: "protected" as const } : {}),
    ...(invite ? { invite } : {}),
  });
  return {
    offer,
    ...(password ? { password } : {}),
  };
}

export function serializeRelayConnectionUri(parts: ParsedRelayConnectionUri): string {
  const url = new URL(
    `relay://${parts.offer.relay.endpoint}/${encodeURIComponent(parts.offer.serverId)}`,
  );
  url.searchParams.set("key", parts.offer.daemonPublicKeyB64);
  let useTls = parts.offer.relay.useTls;
  if (parts.offer.v === 3) {
    if (!isRelayPreimageRouteId(parts.offer.relay.routeId)) {
      throw new Error("Relay connection URI has an invalid route");
    }
    url.searchParams.set("route", parts.offer.relay.routeId);
    useTls ??= shouldUseTlsForDefaultHostedRelay(parts.offer.relay.endpoint);
  }
  if (useTls) url.searchParams.set("ssl", "true");
  if (parts.offer.minimumSecurityMode) {
    url.searchParams.set("security", parts.offer.minimumSecurityMode);
  }
  if (parts.password) url.searchParams.set("password", parts.password);
  if (parts.offer.invite) url.searchParams.set("invite", parts.offer.invite);
  return url.toString();
}

export type RelayRole = "server" | "client";
export type RelayProtocolVersion = "1" | "2";

export const CURRENT_RELAY_PROTOCOL_VERSION: RelayProtocolVersion = "2";
export const DEFAULT_RELAY_ENDPOINT = "relay.paseo.sh:443";

export function normalizeRelayProtocolVersion(
  value: unknown,
  fallback: RelayProtocolVersion = CURRENT_RELAY_PROTOCOL_VERSION,
): RelayProtocolVersion {
  if (value == null) {
    return fallback;
  }

  let normalized = "";
  if (typeof value === "string") {
    normalized = value.trim();
  } else if (typeof value === "number") {
    normalized = String(value);
  }
  if (!normalized) {
    return fallback;
  }
  if (normalized === "1" || normalized === "2") {
    return normalized;
  }
  throw new Error('Relay version must be "1" or "2"');
}

function parsePort(portStr: string, context: string): number {
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${context}: port must be between 1 and 65535`);
  }
  return port;
}

export function parseHostPort(input: string): HostPortParts {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("Host is required");
  }

  // IPv6: [::1]:6767
  if (trimmed.startsWith("[")) {
    const match = trimmed.match(/^\[([^\]]+)\]:(\d{1,5})$/);
    if (!match) {
      throw new Error("Invalid host:port (expected [::1]:6767)");
    }
    const host = match[1].trim();
    if (!host) throw new Error("Host is required");
    const port = parsePort(match[2], "Invalid host:port");
    return { host, port, isIpv6: true };
  }

  const match = trimmed.match(/^(.+):(\d{1,5})$/);
  if (!match) {
    throw new Error("Invalid host:port (expected localhost:6767)");
  }
  const host = match[1].trim();
  if (!host) throw new Error("Host is required");
  const port = parsePort(match[2], "Invalid host:port");
  return { host, port, isIpv6: false };
}

export function normalizeHostPort(input: string): string {
  const { host, port, isIpv6 } = parseHostPort(input);
  return isIpv6 ? `[${host}]:${port}` : `${host}:${port}`;
}

type ParsedTcpUrl = Pick<
  URL,
  "protocol" | "hostname" | "port" | "username" | "password" | "searchParams"
>;

const TCP_URI_EXPLICIT_PORT = /^tcp:\/\/(?:[^@/?#]*@)?(?:\[[^\]]*\]|[^/:?#]*):(\d+)/i;

// Some browsers (e.g. HuaweiBrowser on ArkWeb) still parse non-special schemes such as
// `tcp:` as opaque paths, leaving `hostname` and `port` empty. Re-parse the authority through
// `http:`, reading the port from the raw input because `http:` drops its default port 80.
function parseTcpUrl(input: string): ParsedTcpUrl {
  const parsed = new URL(input);
  if (parsed.protocol !== "tcp:" || parsed.hostname) {
    return parsed;
  }

  const reparsed = new URL(`http:${input.slice("tcp:".length)}`);
  return {
    protocol: "tcp:",
    hostname: reparsed.hostname,
    port: reparsed.port || (TCP_URI_EXPLICIT_PORT.exec(input)?.[1] ?? ""),
    username: reparsed.username,
    password: reparsed.password,
    searchParams: reparsed.searchParams,
  };
}

export function parseConnectionUri(input: string): ParsedConnectionUri {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("Connection URI is required");
  }

  let parsed: ParsedTcpUrl;
  try {
    parsed = parseTcpUrl(trimmed);
  } catch {
    throw new Error("Invalid connection URI");
  }

  if (parsed.protocol !== "tcp:") {
    throw new Error("Connection URI protocol must be tcp:");
  }
  if (!parsed.hostname) {
    throw new Error("Connection URI host is required");
  }
  if (!parsed.port) {
    throw new Error("Connection URI port is required");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Connection URI userinfo is not supported");
  }

  const isIpv6 = parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]");
  const host = isIpv6 ? parsed.hostname.slice(1, -1) : parsed.hostname;
  const password = parsed.searchParams.get("password") || undefined;
  const invite = readSingleOptionalInvite(parsed.searchParams, "Connection URI");

  return {
    host,
    port: parsePort(parsed.port, "Invalid connection URI"),
    isIpv6,
    useTls: parsed.searchParams.get("ssl") === "true",
    ...(password ? { password } : {}),
    ...(invite ? { invite } : {}),
  };
}

export function serializeConnectionUri(parts: ConnectionUriParts): string {
  return createConnectionUri(parts).toString();
}

export function serializeConnectionUriForStorage(parts: ParsedConnectionUri): string {
  const url = createConnectionUri(parts);
  if (parts.password) {
    url.searchParams.set("password", parts.password);
  }
  if (parts.invite) {
    url.searchParams.set("invite", parts.invite);
  }
  return url.toString();
}

function createConnectionUri(parts: ConnectionUriParts): URL {
  const hostPart = parts.isIpv6 ? `[${parts.host}]` : parts.host;
  const url = new URL(`tcp://${hostPart}:${parts.port}`);
  if (parts.useTls) {
    url.searchParams.set("ssl", "true");
  }
  return url;
}

const IPV4_LOOPBACK = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
// The URL parser writes `::ffff:127.0.0.1` as `::ffff:7f00:1`.
const IPV4_MAPPED_LOOPBACK = /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/;

/** The hostname of a parsed URL as comparisons want it: lowercase, without IPv6 brackets. */
export function normalizeHostname(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
}

/** True for a host name from {@link normalizeHostname} that never leaves this machine. */
export function isLoopbackHostname(host: string): boolean {
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    IPV4_LOOPBACK.test(host) ||
    IPV4_MAPPED_LOOPBACK.test(host)
  );
}

/** True when a daemon WebSocket URL never leaves this machine: a loopback host or a Unix socket. */
export function isLocalWebSocketUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === "ws+unix:") return true;
  return isLoopbackHostname(normalizeHostname(parsed));
}

export function normalizeLoopbackToLocalhost(endpoint: string): string {
  const { host, port, isIpv6 } = parseHostPort(endpoint);
  if (host === "127.0.0.1" || (!isIpv6 && host === "0.0.0.0")) {
    return `localhost:${port}`;
  }
  if (isIpv6 && (host === "::1" || host === "::")) {
    return `localhost:${port}`;
  }
  return endpoint;
}

export function deriveLabelFromEndpoint(endpoint: string): string {
  try {
    const { host } = parseHostPort(endpoint);
    return host || "Unnamed Host";
  } catch {
    return "Unnamed Host";
  }
}

export interface WebSocketUrlOptions {
  useTls: boolean;
}

export function buildDaemonWebSocketUrl(endpoint: string, opts: WebSocketUrlOptions): string {
  const { host, port, isIpv6 } = parseHostPort(endpoint);
  const protocol = opts.useTls ? "wss" : "ws";
  const hostPart = isIpv6 ? `[${host}]` : host;
  return new URL(`${protocol}://${hostPart}:${port}/ws`).toString();
}

export function buildRelayWebSocketUrl(params: {
  endpoint: string;
  useTls: boolean;
  serverId: string;
  routeId?: string;
  role: RelayRole;
  /**
   * Per-connection routing identifier used by the daemon to open server data sockets.
   * Clients should NOT provide this — the relay assigns a routing ID on connect.
   */
  connectionId?: string;
  version?: RelayProtocolVersion | 1 | 2;
}): string {
  const { host, port, isIpv6 } = parseHostPort(params.endpoint);
  const protocol = params.useTls ? "wss" : "ws";
  const hostPart = isIpv6 ? `[${host}]` : host;
  const url = new URL(`${protocol}://${hostPart}:${port}/ws`);
  url.searchParams.set("serverId", params.routeId ?? params.serverId);
  url.searchParams.set("role", params.role);
  url.searchParams.set("v", normalizeRelayProtocolVersion(params.version));
  if (params.connectionId) {
    url.searchParams.set("connectionId", params.connectionId);
  }
  return url.toString();
}

/**
 * @deprecated Migration fallback for stored relay connections/offers that predate
 * explicit relay useTls. Delete after two release cycles.
 */
export function shouldUseTlsForDefaultHostedRelay(endpoint: string): boolean {
  try {
    const { port } = parseHostPort(endpoint);
    return port === 443;
  } catch {
    return false;
  }
}

export function extractHostPortFromWebSocketUrl(wsUrl: string): string {
  const parsed = new URL(wsUrl);
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error("Invalid WebSocket URL protocol");
  }
  if (parsed.pathname.replace(/\/+$/, "") !== "/ws") {
    throw new Error("Invalid WebSocket URL (expected /ws path)");
  }

  const host = parsed.hostname;
  let port: number;
  if (parsed.port) {
    port = Number(parsed.port);
  } else if (parsed.protocol === "wss:") {
    port = 443;
  } else {
    port = 80;
  }
  if (!host) {
    throw new Error("Invalid WebSocket URL (missing hostname)");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid WebSocket URL (invalid port)");
  }

  const isIpv6 = host.includes(":") && !host.startsWith("[") && !host.endsWith("]");
  return isIpv6 ? `[${host}]:${port}` : `${host}:${port}`;
}

export function isRelayClientWebSocketUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.searchParams.get("role") === "client" && parsed.searchParams.has("serverId");
  } catch {
    return false;
  }
}
