import { parseConnectionOfferFromUrl } from "@getpaseo/protocol/connection-offer";
import { directEndpoint, parseRelayConnectionUri } from "@/utils/daemon-endpoints";
import {
  isPairingLink,
  parseDirectConnectionAddress,
  resolveDirectSchemeTls,
} from "./direct-connection-host";

/**
 * The host a link or address connects to, as far as a password typed for it is concerned: a pairing
 * link is its server and key, anything else is its endpoint and TLS setting. A password typed for a
 * TLS host must not be sent over plaintext to the same address. Null while the text is incomplete.
 */
export function connectionLinkTarget(url: string): string | null {
  try {
    const trimmed = url.trim();
    if (isPairingLink(trimmed)) {
      const offer = trimmed.includes("#offer=")
        ? parseConnectionOfferFromUrl(trimmed)
        : parseRelayConnectionUri(trimmed).offer;
      return offer ? `${offer.serverId}:${offer.daemonPublicKeyB64}` : null;
    }
    const address = parseDirectConnectionAddress(trimmed);
    if (!address.host || !address.port) return null;
    const tls = resolveDirectSchemeTls(address.scheme, address.sslParam) === true;
    return `direct:${directEndpoint({ ...address, port: address.port })}:${tls ? "tls" : "plain"}`;
  } catch {
    // Keep the last valid target while the user edits an incomplete URI.
    return null;
  }
}

/** Tracks the last valid host so harmless edits never clear its password. */
export class PairingTargetTracker {
  private currentTarget: string | null;

  constructor(initialUrl = "") {
    this.currentTarget = connectionLinkTarget(initialUrl);
  }

  changeUrl(nextUrl: string): boolean {
    const nextTarget = connectionLinkTarget(nextUrl);
    if (!nextTarget) return false;
    const changed = this.currentTarget !== null && this.currentTarget !== nextTarget;
    this.currentTarget = nextTarget;
    return changed;
  }
}
