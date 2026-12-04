import { isIP } from "node:net";
import { networkInterfaces } from "node:os";

export const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "[::]"]);
export const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const LOOPBACK_ALIASES = ["127.0.0.1", "localhost", "[::1]"];

export interface KnownOriginsInput {
  listenHost: string;
  port: number;
  tunnelUrl: string | null;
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
  if (LOOPBACK_HOSTS.has(host)) {
    return [host, ...LOOPBACK_ALIASES];
  }
  return [host];
}

function matchOrigin(origins: readonly string[], candidate: string): string | null {
  if (!candidate || /[\s/\\?#@]/u.test(candidate)) return null;
  for (const origin of origins) {
    const originUrl = new URL(origin);
    try {
      const candidateUrl = new URL(`${originUrl.protocol}//${candidate}`);
      if (
        candidateUrl.username === "" &&
        candidateUrl.password === "" &&
        candidateUrl.pathname === "/" &&
        candidateUrl.search === "" &&
        candidateUrl.hash === "" &&
        candidateUrl.host === originUrl.host
      ) {
        return origin;
      }
    } catch {
      // Ignore malformed Host or X-Forwarded-Host candidates.
    }
  }
  return null;
}

/**
 * The origins this server answers as, most public first. OAuth metadata and tokens name one of
 * these, so a request can never make the server claim an address the owner did not set up.
 */
export function knownOrigins(input: KnownOriginsInput): string[] {
  const origins: string[] = [];
  const add = (origin: string | null) => {
    if (origin && !origins.includes(origin)) origins.push(origin);
  };
  if (input.publicUrl) add(originOf(input.publicUrl));
  if (input.tunnelUrl) add(originOf(input.tunnelUrl));
  const host = input.listenHost.trim().toLowerCase();
  const listenerHosts = listenerHostsFor(host);
  for (const listenerHost of listenerHosts) {
    add(originOf(`http://${authority(listenerHost.replace(/^\[|\]$/gu, ""), input.port)}`));
  }
  return origins;
}

/**
 * The known origin a request reached. Tunnels and proxies differ: some (like Tailscale Funnel)
 * rewrite Host to the local listener and set X-Forwarded-Host; others (like Cloudflare quick
 * tunnels) forward the tunnel Host directly without X-Forwarded-Host or rewrite Host with
 * X-Forwarded-Proto: https. Only an origin already in `origins` is ever accepted.
 */
export function resolveRequestOrigin(
  origins: readonly string[],
  headers: {
    host: string | undefined;
    forwardedHost: string | undefined;
    forwardedProto?: string | undefined;
  },
): string | null {
  const forwardedHost = headers.forwardedHost?.split(",")[0]?.trim().toLowerCase();
  if (forwardedHost) {
    const forwardedMatch = matchOrigin(origins, forwardedHost);
    if (forwardedMatch) return forwardedMatch;
  }
  const host = headers.host?.trim().toLowerCase();
  if (!host) return null;
  const hostMatch = matchOrigin(origins, host);
  if (!hostMatch) return null;
  if (!forwardedHost && hostMatch.startsWith("http://")) {
    const proto = headers.forwardedProto?.split(",")[0]?.trim().toLowerCase();
    if (proto === "https") {
      const httpsOrigin = origins.find((origin) => origin.startsWith("https://"));
      if (httpsOrigin) return httpsOrigin;
    }
  }
  return hostMatch;
}
