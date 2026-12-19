import { parseConnectionOfferFromUrl } from "@getpaseo/protocol/connection-offer";
import { parseConnectionUri, parseRelayConnectionUri } from "@/utils/daemon-endpoints";
import { isInvitedDirectUri } from "./direct-connection-host";

function pairingTarget(url: string): string | null {
  try {
    const trimmed = url.trim();
    if (isInvitedDirectUri(trimmed)) {
      const { host, port, useTls } = parseConnectionUri(trimmed);
      // A password typed for a TLS host must not be sent over plaintext to the same address.
      return `direct:${host}:${port}:${useTls ? "tls" : "plain"}`;
    }
    const offer =
      trimmed.startsWith("relay://") || trimmed.includes("#connect=")
        ? parseRelayConnectionUri(trimmed).offer
        : parseConnectionOfferFromUrl(trimmed);
    return offer ? `${offer.serverId}:${offer.daemonPublicKeyB64}` : null;
  } catch {
    // Keep the last valid target while the user edits an incomplete URI.
    return null;
  }
}

/** Tracks the last valid host so harmless edits never clear its password. */
export class PairingTargetTracker {
  private currentTarget: string | null;

  constructor(initialUrl = "") {
    this.currentTarget = pairingTarget(initialUrl);
  }

  changeUrl(nextUrl: string): boolean {
    const nextTarget = pairingTarget(nextUrl);
    if (!nextTarget) return false;
    const changed = this.currentTarget !== null && this.currentTarget !== nextTarget;
    this.currentTarget = nextTarget;
    return changed;
  }
}
