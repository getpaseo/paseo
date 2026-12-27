export const DEFAULT_RELAY_ENDPOINT = "relay.paseo.sh:443";

export interface RelayEndpoint {
  /** Canonical `host:port`, or `[ipv6]:port`. */
  endpoint: string;
  useTls: boolean;
}

export type RelayEndpointResult = ({ ok: true } & RelayEndpoint) | { ok: false; error: string };

/** Undefined for a scheme that is not a relay's. */
function schemeUsesTls(scheme: string): boolean | undefined {
  switch (scheme) {
    case "wss":
    case "https":
      return true;
    case "ws":
    case "http":
      return false;
    default:
      return undefined;
  }
}

export type RelayAddressResult =
  | { ok: true; endpoint: string; impliedUseTls: boolean | null }
  | { ok: false; error: string };

interface RelayAuthority {
  host: string;
  port: string | null;
}

function splitRelayAuthority(authority: string): RelayAuthority | null {
  const match = authority.startsWith("[")
    ? authority.match(/^(\[[0-9a-f:.]*:[0-9a-f:.]*\])(?::(.*))?$/i)
    : authority.match(/^([^\s:[\]<>^|%\\]+)(?::(.*))?$/);
  if (!match || !isValidUrlHost(match[1])) return null;
  return { host: match[1].toLowerCase(), port: match[2] ?? null };
}

function isValidUrlHost(host: string): boolean {
  try {
    return new URL(`http://${host}/`).hostname.length > 0;
  } catch {
    return false;
  }
}

/** Why the part after the scheme cannot name a relay, before looking at the host itself. */
function findRelayAddressMistake(address: string): string | null {
  if (/[?#]/.test(address)) return "Remove everything after ? or #";
  const [authority] = address.split("/", 1);
  if (authority.includes("@")) return "Remove the username and password";
  if (!["", "/", "/ws", "/ws/"].includes(address.slice(authority.length))) {
    return "Remove the path — use host:port or wss://host";
  }
  if (!authority.startsWith("[") && authority.split(":").length > 2) {
    return "Put brackets around the IPv6 address, like [::1]:443";
  }
  return null;
}

/** `impliedUseTls` is null when neither the scheme nor the port says whether the relay uses TLS. */
export function parseRelayAddress(raw: string): RelayAddressResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "Enter a relay address" };

  const schemeMatch = trimmed.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  const scheme = schemeMatch?.[1].toLowerCase();
  const schemeUseTls = scheme === undefined ? null : schemeUsesTls(scheme);
  if (schemeUseTls === undefined) {
    return { ok: false, error: "Use wss://, https://, ws://, or http://" };
  }

  const address = trimmed.slice(schemeMatch?.[0].length ?? 0);
  const mistake = findRelayAddressMistake(address);
  if (mistake) return { ok: false, error: mistake };

  const authority = splitRelayAuthority(address.split("/", 1)[0]);
  if (!authority) return { ok: false, error: "Enter a valid host, like relay.example.com" };
  const port = parseRelayPort(authority.port, schemeUseTls);
  if (port === null) return { ok: false, error: "Port must be between 1 and 65535" };
  return {
    ok: true,
    endpoint: `${authority.host}:${port}`,
    impliedUseTls: schemeUseTls ?? (port === 443 ? true : null),
  };
}

function parseRelayPort(port: string | null, schemeUseTls: boolean | null): number | null {
  if (port === null) return schemeUseTls === false ? 80 : 443;
  if (!/^\d+$/.test(port)) return null;
  const value = Number(port);
  return value >= 1 && value <= 65535 ? value : null;
}

/**
 * Reads a relay address a person typed or saved. TLS comes from `explicitUseTls`, then the scheme,
 * then the port: 443 means TLS. Loopback and private addresses are valid relays.
 */
export function parseRelayEndpointInput(
  raw: string,
  explicitUseTls?: boolean,
): RelayEndpointResult {
  const address = parseRelayAddress(raw);
  if (!address.ok) return address;
  return {
    ok: true,
    endpoint: address.endpoint,
    useTls: explicitUseTls ?? address.impliedUseTls ?? false,
  };
}

export interface RelayEndpointSettings {
  endpoint?: string;
  useTls?: boolean;
  publicEndpoint?: string;
  publicUseTls?: boolean;
}

export interface ResolvedRelayEndpoints extends RelayEndpoint {
  publicEndpoint: string;
  publicUseTls: boolean;
}

export type RelayEndpointsResult =
  | ({ ok: true } & ResolvedRelayEndpoints)
  | { ok: false; field: "endpoint" | "publicEndpoint"; error: string };

/**
 * Fills in the relay the daemon dials and the one other devices dial. Without a public endpoint,
 * other devices use the daemon's. A public address that implies nothing about TLS follows the daemon's.
 */
export function resolveRelayEndpoints(settings: RelayEndpointSettings): RelayEndpointsResult {
  const daemonSide = parseRelayEndpointInput(
    settings.endpoint ?? DEFAULT_RELAY_ENDPOINT,
    settings.useTls,
  );
  if (!daemonSide.ok) return { ...daemonSide, field: "endpoint" };
  const { endpoint, useTls } = daemonSide;
  if (settings.publicEndpoint === undefined) {
    const publicUseTls = settings.publicUseTls ?? useTls;
    return { ok: true, endpoint, useTls, publicEndpoint: endpoint, publicUseTls };
  }
  const publicSide = parseRelayAddress(settings.publicEndpoint);
  if (!publicSide.ok) return { ...publicSide, field: "publicEndpoint" };
  return {
    ok: true,
    endpoint,
    useTls,
    publicEndpoint: publicSide.endpoint,
    publicUseTls: settings.publicUseTls ?? publicSide.impliedUseTls ?? useTls,
  };
}
