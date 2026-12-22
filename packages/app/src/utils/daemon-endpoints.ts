import {
  buildDaemonWebSocketUrl,
  buildRelayWebSocketUrl as buildSharedRelayWebSocketUrl,
  deriveLabelFromEndpoint,
  extractHostPortFromWebSocketUrl,
  normalizeHostPort,
  parseConnectionUri,
  parseRelayConnectionUri,
  serializeRelayConnectionUri,
  parseHostPort,
  serializeConnectionUri,
  serializeConnectionUriForStorage,
  shouldUseTlsForDefaultHostedRelay,
  type HostPortParts,
} from "@getpaseo/protocol/daemon-endpoints";

export { decodeOfferFragmentPayload } from "@getpaseo/protocol/connection-offer";

export type { HostPortParts };

export {
  buildDaemonWebSocketUrl,
  deriveLabelFromEndpoint,
  extractHostPortFromWebSocketUrl,
  normalizeHostPort,
  parseConnectionUri,
  parseRelayConnectionUri,
  serializeRelayConnectionUri,
  parseHostPort,
  serializeConnectionUri,
  serializeConnectionUriForStorage,
  shouldUseTlsForDefaultHostedRelay,
};

export function buildRelayWebSocketUrl(params: {
  endpoint: string;
  serverId: string;
  routeId?: string;
  useTls: boolean;
}): string {
  return buildSharedRelayWebSocketUrl({ ...params, role: "client" });
}

/** The `host:port` a connection dials, with IPv6 hosts bracketed. */
export function directEndpoint(address: {
  host: string;
  port: number | string;
  isIpv6: boolean;
}): string {
  return address.isIpv6 ? `[${address.host}]:${address.port}` : `${address.host}:${address.port}`;
}

/**
 * What a text is as an invited `tcp://` link, as Pair or invite prints for Direct and Tailscale
 * hosts. `invalid` is a link that asks to redeem an invite but cannot: the Direct form keeps it as a
 * link so it fails with a message instead of connecting without the invite.
 */
export type DirectInviteLink =
  | { status: "none" }
  | { status: "invalid"; reason: "empty" | "malformed" }
  | { status: "valid"; endpoint: string; useTls: boolean; invite: string; password?: string };

// The query of a `tcp://` link, up to its `#fragment`.
const TCP_LINK_QUERY = /^tcp:\/\/[^?#]*(?:\?([^#]*))?/i;

export function readDirectInviteLink(input: string): DirectInviteLink {
  const trimmed = input.trim();
  if (/[\r\n]/.test(trimmed)) return { status: "none" };
  const query = TCP_LINK_QUERY.exec(trimmed);
  // `has` reads keys the way the connection URI parser does, so `?%69nvite=` and `?invite=` count.
  if (!query || !new URLSearchParams(query[1] ?? "").has("invite")) return { status: "none" };
  try {
    const parsed = parseConnectionUri(trimmed);
    if (!parsed.invite) return { status: "invalid", reason: "empty" };
    return {
      status: "valid",
      endpoint: directEndpoint(parsed),
      useTls: parsed.useTls,
      invite: parsed.invite,
      ...(parsed.password ? { password: parsed.password } : {}),
    };
  } catch {
    return { status: "invalid", reason: "malformed" };
  }
}
