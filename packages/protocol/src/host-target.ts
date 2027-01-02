import { parseConnectionOfferFromUrl, type ConnectionOffer } from "./connection-offer-wire.js";
import {
  buildDaemonWebSocketUrl,
  buildRelayWebSocketUrl,
  isLocalWebSocketUrl,
  normalizeHostPort,
  parseConnectionUri,
  parseRelayConnectionUri,
  serializeRelayConnectionUri,
  shouldUseTlsForDefaultHostedRelay,
} from "./daemon-endpoints.js";
import {
  parseHostPairingLink,
  HOST_PAIRING_PARAMS,
  readHostPairingParams,
  type HostPairingLink,
} from "./host-pairing-link.js";
import { parseSshTransportUri, type SshTransportTarget } from "./ssh-transport.js";

export type HostTarget = HostPairingLink &
  (
    | { kind: "ssh"; ssh: SshTransportTarget; password?: string; description: string }
    | {
        kind: "socket";
        url: string;
        socketPath?: string;
        password?: string;
        invite?: string;
        offer?: ConnectionOffer;
        description: string;
      }
  );

/**
 * How a Node client reaches a daemon: a host connection string it dials, or a
 * host routed through the daemon that `via` dials. `originPassword` authenticates
 * the client session to that origin daemon.
 */
export type HostTransportSpec =
  | string
  | { via: string; serverId: string; originServerId?: string; originPassword?: string };

/** The shared saved-host and CLI grammar. Errors never echo credential-bearing input. */
export function parseHostTarget(input: string): HostTarget {
  try {
    return parse(input.trim());
  } catch {
    throw Object.assign(
      new Error(
        "Invalid host connection. Use host:port, ws(s)://, tcp://, unix://, pipe://, ssh:// or a pairing URL.",
      ),
      { code: "invalid_connection" },
    );
  }
}
/**
 * True when the connection's bytes never leave this machine. An SSH target dials a
 * loopback tunnel, and a relay forwards elsewhere, so neither is local.
 */
export function isLocalHostTarget(target: HostTarget): boolean {
  return target.kind === "socket" && !target.offer && isLocalWebSocketUrl(target.url);
}

/**
 * The link to keep once its pairing token has been used: without the token, and pinned to the key
 * the host proved. A link without a token comes back unchanged.
 */
export function pinPairedHostLink(connection: string, signingKeyB64: string): string {
  const input = connection.trim();
  const target = parseHostTarget(input);
  if (!target.pair) return connection;
  if (target.kind === "socket" && target.offer) {
    const { pair: _spent, ...offer } = target.offer;
    const url = new URL(
      serializeRelayConnectionUri({
        offer: { ...offer, signingKeyB64 },
        password: target.password,
      }),
    );
    // A relay:// link states TLS outright, where an offer may leave it to the endpoint.
    if (target.url.startsWith("wss:")) url.searchParams.set("ssl", "true");
    return url.toString();
  }
  const url = new URL(input);
  url.searchParams.delete(HOST_PAIRING_PARAMS.pair);
  url.searchParams.set(HOST_PAIRING_PARAMS.signingKey, signingKeyB64);
  return url.toString();
}

function parse(input: string): HostTarget {
  if (!input) throw new Error("empty");
  if (input.startsWith("ssh://")) {
    return sshTarget(input);
  }

  if (input.startsWith("relay://") || input.includes("#connect=")) {
    const relay = parseRelayConnectionUri(input);
    return relayTarget(relay.offer, relay.password);
  }
  const offer = parseConnectionOfferFromUrl(input);
  if (offer) return relayTarget(offer);
  if (
    input.startsWith("unix://") ||
    input.startsWith("pipe://") ||
    input.startsWith("/") ||
    input.startsWith("~") ||
    input.startsWith("\\\\.\\pipe\\")
  ) {
    const socketPath = input.replace(/^(unix|pipe):\/\//, "");
    if (!socketPath || socketPath === "~") throw new Error("empty socket");
    const pipe = input.startsWith("pipe://") || input.startsWith("\\\\.\\pipe\\");
    return {
      kind: "socket",
      socketPath,
      url: pipe ? "ws://localhost/ws" : `ws+unix://${socketPath}:/ws`,
      description: `${pipe ? "pipe" : "unix"}://${socketPath}`,
    };
  }
  if (input.startsWith("tcp://")) return tcpTarget(input);
  if (/^wss?:\/\//.test(input)) return websocketTarget(input);
  const endpoint = validatedEndpoint(/^\d+$/.test(input) ? `127.0.0.1:${input}` : input);
  return {
    kind: "socket",
    url: buildDaemonWebSocketUrl(endpoint, { useTls: false }),
    description: `tcp://${endpoint}`,
  };
}
function relayTarget(offer: ConnectionOffer, password?: string): HostTarget {
  const endpoint = validatedEndpoint(offer.relay.endpoint);
  return {
    kind: "socket",
    url: buildRelayWebSocketUrl({
      endpoint,
      serverId: offer.serverId,
      ...(offer.v === 3 ? { routeId: offer.relay.routeId } : {}),
      role: "client",
      useTls: offer.relay.useTls ?? shouldUseTlsForDefaultHostedRelay(offer.relay.endpoint),
    }),
    offer,
    password,
    ...(offer.invite ? { invite: offer.invite } : {}),
    ...parseHostPairingLink(offer),
    description: `relay://${endpoint}/${encodeURIComponent(offer.serverId)}`,
  };
}

function tcpTarget(input: string): HostTarget {
  const uri = new URL(input);
  if (uri.pathname && uri.pathname !== "/") throw new Error("Unexpected TCP path");
  if (uri.hash) throw new Error("Unexpected TCP fragment");
  const parts = parseConnectionUri(input);
  const endpoint = validatedEndpoint(
    `${parts.isIpv6 ? `[${parts.host}]` : parts.host}:${parts.port}`,
  );
  return {
    kind: "socket",
    url: buildDaemonWebSocketUrl(endpoint, { useTls: parts.useTls }),
    password: parts.password,
    ...(parts.invite ? { invite: parts.invite } : {}),
    ...parseHostPairingLink(parts),
    description: `tcp://${endpoint}`,
  };
}
function websocketTarget(input: string): HostTarget {
  const url = new URL(input);
  if (!url.hostname || url.username || url.password || url.hash) throw new Error("invalid url");
  const password = url.searchParams.get("password") ?? undefined;
  const invite = url.searchParams.get("invite") || undefined;
  // Unknown query parameters may themselves contain credentials; discovery shows only the origin.
  if (url.pathname === "/") url.pathname = "/ws";
  url.searchParams.delete("password");
  url.searchParams.delete("invite");
  const pairing = readHostPairingParams(url.searchParams);
  for (const name of Object.values(HOST_PAIRING_PARAMS)) url.searchParams.delete(name);
  return {
    kind: "socket",
    url: url.toString(),
    password,
    ...(invite ? { invite } : {}),
    ...pairing,
    description: url.origin,
  };
}

function sshTarget(input: string): HostTarget {
  const uri = new URL(input);
  if (uri.searchParams.getAll("password").length > 1) throw new Error("Duplicate daemon password");
  const password = uri.searchParams.get("password") || undefined;
  uri.searchParams.delete("password");
  const { pair, signingKeyB64, ...ssh } = parseSshTransportUri(uri.toString());
  return {
    kind: "ssh",
    ssh,
    ...(password ? { password } : {}),
    ...parseHostPairingLink({ pair, signingKeyB64 }),
    description: `ssh://${uri.hostname}${ssh.sshPort ? `:${ssh.sshPort}` : ""} (daemon port ${ssh.daemonPort})`,
  };
}

/** A bare endpoint has exactly one authority; URL syntax must use an explicit supported scheme. */
function validatedEndpoint(input: string): string {
  if (!/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*|\[[0-9a-fA-F:.]+\]):[0-9]{1,5}$/.test(input))
    throw new Error("Invalid endpoint");
  // URL parsing validates IPv6 literals and rejects invalid authority/port encodings.
  const url = new URL(`http://${input}`);
  if (!url.hostname) throw new Error("Missing endpoint host");
  return normalizeHostPort(input);
}
