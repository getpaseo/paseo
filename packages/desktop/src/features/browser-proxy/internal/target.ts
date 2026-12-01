import {
  buildDaemonWebSocketUrl,
  serializeRelayConnectionUri,
  shouldUseTlsForDefaultHostedRelay,
} from "@getpaseo/protocol/daemon-endpoints";

/** A daemon the desktop dials directly and sends `tunnel_hello` to. */
export type BrowserProxyDaemonTarget =
  | {
      type: "directTcp";
      endpoint: string;
      useTls?: boolean;
    }
  | {
      type: "remoteSsh";
      host: string;
      sshPort?: number;
      daemonPort?: number;
    }
  | {
      type: "relay";
      serverId: string;
      relayEndpoint: string;
      useTls?: boolean;
      daemonPublicKeyB64: string;
      minimumSecurityMode?: "protected";
    };

/**
 * The daemon a routed host is reached through. Desktop main opens a full client
 * session to it, so it carries the origin's own credentials.
 */
export type BrowserProxyOriginTarget = (
  | BrowserProxyDaemonTarget
  | { type: "directSocket"; path: string }
  | { type: "directPipe"; path: string }
) & { password?: string };

export type BrowserProxyTarget =
  | BrowserProxyDaemonTarget
  | {
      type: "routed";
      serverId: string;
      originServerId: string;
      origin: BrowserProxyOriginTarget;
    };

/** The `@getpaseo/client/node` host connection string that dials this daemon. */
export function hostConnectionOf(
  target: BrowserProxyDaemonTarget | BrowserProxyOriginTarget,
): string {
  switch (target.type) {
    case "directSocket":
      return `unix://${target.path}`;
    case "directPipe":
      return `pipe://${target.path}`;
    case "directTcp":
      return buildDaemonWebSocketUrl(target.endpoint, { useTls: target.useTls ?? false });
    case "remoteSsh":
      return sshConnectionOf(target);
    case "relay":
      return serializeRelayConnectionUri({
        offer: {
          v: 2,
          serverId: target.serverId,
          daemonPublicKeyB64: target.daemonPublicKeyB64,
          relay: {
            endpoint: target.relayEndpoint,
            useTls: target.useTls ?? shouldUseTlsForDefaultHostedRelay(target.relayEndpoint),
          },
          ...(target.minimumSecurityMode
            ? { minimumSecurityMode: target.minimumSecurityMode }
            : {}),
        },
      });
  }
}

function sshConnectionOf(target: Extract<BrowserProxyDaemonTarget, { type: "remoteSsh" }>): string {
  const at = target.host.lastIndexOf("@");
  const user = at >= 0 ? target.host.slice(0, at) : "";
  const hostname = at >= 0 ? target.host.slice(at + 1) : target.host;
  const authority = `${user ? `${encodeURIComponent(user)}@` : ""}${
    hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname
  }${target.sshPort !== undefined ? `:${target.sshPort}` : ""}`;
  const query = target.daemonPort !== undefined ? `?daemonPort=${target.daemonPort}` : "";
  return `ssh://${authority}${query}`;
}

/** The listen address a desktop-managed local daemon would record, if the origin can be local. */
export function localListenOf(origin: BrowserProxyOriginTarget): string | null {
  switch (origin.type) {
    case "directTcp":
      return origin.endpoint;
    case "directSocket":
      return `unix://${origin.path}`;
    case "directPipe":
      return `pipe://${origin.path}`;
    case "remoteSsh":
    case "relay":
      return null;
  }
}

/** Two targets are equal when they dial the same daemon with the same credentials. */
export function targetsEqual(left: BrowserProxyTarget, right: BrowserProxyTarget): boolean {
  return targetIdentity(left) === targetIdentity(right);
}

function targetIdentity(target: BrowserProxyTarget): string {
  if (target.type !== "routed") return JSON.stringify([hostConnectionOf(target)]);
  return JSON.stringify([
    target.serverId,
    target.originServerId,
    hostConnectionOf(target.origin),
    target.origin.password ?? null,
  ]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseDaemonTarget(raw: Record<string, unknown>): BrowserProxyDaemonTarget | null {
  if (raw.type === "directTcp") {
    const endpoint = readNonEmptyString(raw.endpoint);
    if (!endpoint) return null;
    return {
      type: "directTcp",
      endpoint,
      ...(typeof raw.useTls === "boolean" ? { useTls: raw.useTls } : {}),
    };
  }
  if (raw.type === "remoteSsh") {
    const host = readNonEmptyString(raw.host);
    if (!host) return null;
    return {
      type: "remoteSsh",
      host,
      ...(typeof raw.sshPort === "number" ? { sshPort: raw.sshPort } : {}),
      ...(typeof raw.daemonPort === "number" ? { daemonPort: raw.daemonPort } : {}),
    };
  }
  if (raw.type === "relay") {
    const serverId = readNonEmptyString(raw.serverId);
    const relayEndpoint = readNonEmptyString(raw.relayEndpoint);
    const daemonPublicKeyB64 = readNonEmptyString(raw.daemonPublicKeyB64);
    if (!serverId || !relayEndpoint || !daemonPublicKeyB64) return null;
    return {
      type: "relay",
      serverId,
      relayEndpoint,
      ...(typeof raw.useTls === "boolean" ? { useTls: raw.useTls } : {}),
      daemonPublicKeyB64,
      ...(raw.minimumSecurityMode === "protected" ? { minimumSecurityMode: "protected" } : {}),
    };
  }
  return null;
}

function parseOriginTarget(raw: unknown): BrowserProxyOriginTarget | null {
  if (!isRecord(raw)) return null;
  // Daemon passwords are compared verbatim, so surrounding whitespace is significant.
  const password =
    typeof raw.password === "string" && raw.password.length > 0 ? raw.password : null;
  const credentials = password ? { password } : {};
  if (raw.type === "directSocket" || raw.type === "directPipe") {
    const path = readNonEmptyString(raw.path);
    return path ? { type: raw.type, path, ...credentials } : null;
  }
  const daemon = parseDaemonTarget(raw);
  return daemon ? { ...daemon, ...credentials } : null;
}

/** Validates a target received over IPC from the renderer. */
export function parseBrowserProxyTarget(raw: unknown): BrowserProxyTarget | null {
  if (!isRecord(raw)) return null;
  if (raw.type !== "routed") return parseDaemonTarget(raw);
  const serverId = readNonEmptyString(raw.serverId);
  const originServerId = readNonEmptyString(raw.originServerId);
  const origin = parseOriginTarget(raw.origin);
  if (!serverId || !originServerId || !origin) return null;
  return { type: "routed", serverId, originServerId, origin };
}
