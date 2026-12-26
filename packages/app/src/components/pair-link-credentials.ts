import { parseConnectionOfferFromUrl } from "@getpaseo/protocol/connection-offer";
import {
  directEndpoint,
  parseRelayConnectionUri,
  readDirectInviteLink,
} from "@/utils/daemon-endpoints";
import {
  isPairingLink,
  parseDirectConnectionAddress,
  resolveDirectSchemeTls,
} from "./direct-connection-host";

/**
 * What a typed link connects to, as far as a password or a refusal is concerned: a pairing link is
 * its server, key and invitation, anything else is its endpoint, TLS setting and invitation. A
 * password typed for a TLS host must not be sent over plaintext to the same address, and another
 * invitation is another attempt. Null while the text is incomplete.
 */
export function connectionLinkTarget(url: string): string | null {
  try {
    const trimmed = url.trim();
    if (isPairingLink(trimmed)) {
      const offer = trimmed.includes("#offer=")
        ? parseConnectionOfferFromUrl(trimmed)
        : parseRelayConnectionUri(trimmed).offer;
      return offer ? `${offer.serverId}:${offer.daemonPublicKeyB64}:${offer.invite ?? ""}` : null;
    }
    const address = parseDirectConnectionAddress(trimmed);
    if (!address.host || !address.port) return null;
    const tls = resolveDirectSchemeTls(address.scheme, address.sslParam) === true;
    const direct = readDirectInviteLink(trimmed);
    const invite = direct.status === "valid" ? direct.invite : "";
    return `direct:${directEndpoint({ ...address, port: address.port })}:${tls ? "tls" : "plain"}:${invite}`;
  } catch {
    // Keep the last valid target while the user edits an incomplete URI.
    return null;
  }
}

/** The target after typing `url`. An incomplete URL keeps the last one. */
export function targetAfterEdit(current: string | null, url: string): string | null {
  return connectionLinkTarget(url) ?? current;
}

/** Whether what was typed or said for `previous` no longer applies. */
export function leavesTarget(previous: string | null, next: string | null): boolean {
  return previous !== null && previous !== next;
}

/** Tracks the last valid target so harmless edits never clear what was typed for it. */
export class PairingTargetTracker {
  private currentTarget: string | null;

  constructor(initialUrl = "") {
    this.currentTarget = connectionLinkTarget(initialUrl);
  }

  changeUrl(nextUrl: string): boolean {
    const previous = this.currentTarget;
    this.currentTarget = targetAfterEdit(previous, nextUrl);
    return leavesTarget(previous, this.currentTarget);
  }
}
