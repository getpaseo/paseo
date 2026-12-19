import { encodeConnectionOffer, parseConnectionOfferFromUrl } from "./connection-offer.js";
import {
  isLocalWebSocketUrl,
  parseHostPort,
  serializeConnectionUriForStorage,
  serializeRelayConnectionUri,
} from "./daemon-endpoints.js";

const OFFER_FRAGMENT = "#offer=";

export interface DirectEndpoint {
  /** `host:port`, with IPv6 hosts bracketed. */
  hostPort: string;
  useTls: boolean;
}

export interface InviteLinks {
  /** Opens the Paseo app already paired, through the relay. */
  app?: string;
  /** Pairs a CLI or SDK client through the relay: `paseo --host <this> ...`. */
  relay?: string;
  /** Pairs a client over the daemon's own TCP address, for LAN, Tailscale or another VPN. */
  direct?: string;
}

/**
 * Turns an invite token into the links a teammate can use, from whichever addresses the daemon
 * can be reached at. An address the teammate could not reach (this machine's loopback) gets no link.
 */
export function composeInviteLinks(input: {
  token: string;
  /** The relay pairing URL the daemon offers, when relay is enabled. */
  relayPairingUrl: string | null;
  /** Where the daemon accepts a direct connection, as the teammate would dial it. */
  directEndpoint: DirectEndpoint | null;
}): InviteLinks {
  return {
    ...composeRelayLinks(input.token, input.relayPairingUrl),
    ...composeDirectLink(input.token, input.directEndpoint),
  };
}

function composeRelayLinks(token: string, pairingUrl: string | null): InviteLinks {
  if (!pairingUrl) {
    return {};
  }
  const offer = parseConnectionOfferFromUrl(pairingUrl);
  if (!offer) {
    return {};
  }
  const fragmentIndex = pairingUrl.indexOf(OFFER_FRAGMENT);
  if (fragmentIndex === -1) {
    return {};
  }
  const invited = { ...offer, invite: token };
  const appBase = pairingUrl.slice(0, fragmentIndex);
  return {
    app: `${appBase}${OFFER_FRAGMENT}${encodeConnectionOffer(invited)}`,
    relay: serializeRelayConnectionUri({ offer: invited }),
  };
}

function composeDirectLink(token: string, endpoint: DirectEndpoint | null): InviteLinks {
  if (!endpoint) {
    return {};
  }
  try {
    const parts = parseHostPort(endpoint.hostPort);
    const host = parts.isIpv6 ? `[${parts.host}]` : parts.host;
    // The URL parser canonicalizes every spelling of an address (`0:0:0:0:0:0:0:0` is `::`).
    const dialable = new URL(`ws://${host}:${parts.port}/ws`);
    if (isUnreachableFromTeammate(dialable)) {
      return {};
    }
    return {
      direct: serializeConnectionUriForStorage({
        ...parts,
        useTls: endpoint.useTls,
        invite: token,
      }),
    };
  } catch {
    // Not an address a teammate could dial, such as an unbracketed IPv6 address.
    return {};
  }
}

const UNSPECIFIED_HOSTS = new Set(["0.0.0.0", "::", "::ffff:0:0"]);
const IPV4_MAPPED_LOOPBACK = /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/;

function isUnreachableFromTeammate(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    UNSPECIFIED_HOSTS.has(host) || IPV4_MAPPED_LOOPBACK.test(host) || isLocalWebSocketUrl(url.href)
  );
}
