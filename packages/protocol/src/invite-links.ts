import { encodeConnectionOffer, parseConnectionOfferFromUrl } from "./connection-offer.js";
import {
  isLoopbackHostname,
  normalizeHostname,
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

/** A TCP listener is `host:port`; anything else (a socket path) has no address to share. */
const TCP_ADDRESS = /^[^\s/]+:\d+$/;

export interface DaemonEndpointStatus {
  listen: string | null;
  extraListeners?: readonly { address: string; state: string }[];
  tailscale?: { address: string | null; state: string } | null;
}

export interface DaemonDirectEndpoints {
  /** Every TCP address the host serves except Tailscale's, in preference order. */
  directEndpoints: DirectEndpoint[];
  /** The host's address on the tailnet, when Tailscale is on. */
  tailscaleEndpoint: DirectEndpoint | null;
}

function splitMainListenAddresses(listen: string | null): string[] {
  if (!listen) {
    return [];
  }
  const trimmed = listen.trim();
  // Socket and pipe paths may contain commas, so treat the whole string as one non-TCP listener.
  if (
    trimmed.startsWith("\\\\.\\pipe\\") ||
    trimmed.startsWith("pipe://") ||
    trimmed.startsWith("unix://") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("~")
  ) {
    return [];
  }
  return trimmed.split(",");
}

/**
 * Extracts the direct TCP addresses a daemon reports: its main listener(s) (`listen` is comma
 * separated) and active extra listeners. The active Tailscale address is kept separate so callers
 * can show it as its own option or fall back to it after LAN addresses.
 */
export function extractDaemonDirectEndpoints(
  status: DaemonEndpointStatus | undefined,
): DaemonDirectEndpoints {
  if (!status) {
    return { directEndpoints: [], tailscaleEndpoint: null };
  }
  const rawTailscale =
    status.tailscale?.state === "on" && status.tailscale.address
      ? status.tailscale.address.trim()
      : null;
  const tailscaleAddress = rawTailscale && TCP_ADDRESS.test(rawTailscale) ? rawTailscale : null;
  const addresses = [
    ...splitMainListenAddresses(status.listen),
    ...(status.extraListeners ?? [])
      .filter((listener) => listener.state === "listening")
      .map((listener) => listener.address),
  ]
    .map((address) => address.trim())
    .filter((address) => TCP_ADDRESS.test(address) && address !== tailscaleAddress);
  return {
    directEndpoints: [...new Set(addresses)].map((hostPort) => ({ hostPort, useTls: false })),
    tailscaleEndpoint: tailscaleAddress ? { hostPort: tailscaleAddress, useTls: false } : null,
  };
}

/**
 * Turns an invite token into the links a teammate can use, from whichever addresses the daemon
 * can be reached at. An address the teammate could not reach (this machine's loopback) gets no link.
 */
export function composeInviteLinks(input: {
  token: string;
  /** The relay pairing URL the daemon offers, when relay is enabled. */
  relayPairingUrl: string | null;
  /** Candidate direct addresses in preference order. The first shareable address wins. */
  directEndpoints: readonly DirectEndpoint[];
}): InviteLinks {
  const links = composeRelayLinks(input.token, input.relayPairingUrl);
  for (const endpoint of input.directEndpoints) {
    const { direct } = composeDirectLink(input.token, endpoint);
    if (direct) return { ...links, direct };
  }
  return links;
}

function composeRelayLinks(token: string, pairingUrl: string | null): InviteLinks {
  if (!pairingUrl) {
    return {};
  }
  const offer = parseConnectionOfferFromUrl(pairingUrl);
  if (!offer) {
    return {};
  }
  const invited = { ...offer, invite: token };
  // The parser found an offer, so the fragment is in the URL.
  const appBase = pairingUrl.slice(0, pairingUrl.indexOf(OFFER_FRAGMENT));
  return {
    app: `${appBase}${OFFER_FRAGMENT}${encodeConnectionOffer(invited)}`,
    relay: serializeRelayConnectionUri({ offer: invited }),
  };
}

function composeDirectLink(token: string, endpoint: DirectEndpoint): InviteLinks {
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

function isUnreachableFromTeammate(url: URL): boolean {
  const host = normalizeHostname(url);
  return UNSPECIFIED_HOSTS.has(host) || isLoopbackHostname(host);
}
