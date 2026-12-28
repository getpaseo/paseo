import { isIP } from "node:net";
import { networkInterfaces } from "node:os";

const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "[::]"]);
const LOOPBACK_ALIASES = ["127.0.0.1", "localhost", "[::1]"];

/**
 * Whether traffic to `url` is protected in transit: HTTPS, or plain HTTP that never leaves this
 * computer.
 */
export function isHttpsOrLoopback(url: URL): boolean {
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && LOOPBACK_ALIASES.includes(url.hostname))
  );
}

export interface KnownOriginsInput {
  /** The daemon's TCP listen address, or null when it listens on a Unix socket. */
  daemon: { host: string; port: number } | null;
  publicUrl: string | null;
}

function authority(host: string, port: number): string {
  const bracketed = isIP(host) === 6 ? `[${host}]` : host;
  return `${bracketed}:${port}`;
}

function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

function interfaceAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .map((entry) => entry.address.replace(/%.*$/u, ""));
}

function listenerHostsFor(host: string): string[] {
  if (WILDCARD_HOSTS.has(host)) return [...LOOPBACK_ALIASES, ...interfaceAddresses()];
  if (host === "127.0.0.1" || host === "localhost" || host === "::1") {
    return [host, ...LOOPBACK_ALIASES];
  }
  return [host];
}

/**
 * The origins the daemon port answers as for sign-in, most public first. OAuth metadata and
 * redirects name one of these, so a request can never make the server claim an address the owner
 * did not set up. A tunnel is not among them: it reaches Paseo through its own listener, which
 * answers as the tunnel.
 */
export function knownOrigins(input: KnownOriginsInput): string[] {
  const origins: string[] = [];
  const add = (origin: string | null) => {
    if (origin && !origins.includes(origin)) origins.push(origin);
  };
  if (input.publicUrl) add(originOf(input.publicUrl));
  if (!input.daemon) return origins;
  const host = input.daemon.host.trim().toLowerCase();
  for (const listenerHost of listenerHostsFor(host)) {
    add(originOf(`http://${authority(listenerHost.replace(/^\[|\]$/gu, ""), input.daemon.port)}`));
  }
  return origins;
}

/**
 * The known origin a request reached. A reverse proxy that rewrites Host still names the public
 * host in X-Forwarded-Host, so that is tried first, but only a value that is already a known
 * origin is accepted. Anything else is a misdirected request.
 */
export function resolveRequestOrigin(
  origins: readonly string[],
  headers: { host: string | undefined; forwardedHost: string | undefined },
): string | null {
  const candidates = [headers.forwardedHost?.split(",")[0], headers.host]
    .map((value) => value?.trim().toLowerCase())
    .filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    const match = origins.find((origin) => new URL(origin).host === candidate);
    if (match) return match;
  }
  return null;
}
