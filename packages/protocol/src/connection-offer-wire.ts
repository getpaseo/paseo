import { parseHostPairingLink, type HostPairingLink } from "./host-pairing-link.js";

/**
 * Zero-Zod wire parser for relay-only pairing offers.
 *
 * `serverId` is a stable daemon identifier scoped to `PASEO_HOME`. On legacy
 * v: 2 offers it is also the relay rendezvous slot; v: 3 offers carry a
 * separate rotatable `relay.routeId` (`rt-<52 base32lower>`).
 */
export const RELAY_ROUTE_ID_PATTERN = /^rt-[a-z2-7]{52}$/;

export function isReservedRelayRouteId(value: string): boolean {
  return /^rt-/i.test(value);
}

export function isRelayPreimageRouteId(value: string): boolean {
  return RELAY_ROUTE_ID_PATTERN.test(value);
}

export interface ConnectionOfferV2 extends HostPairingLink {
  v: 2;
  serverId: string;
  daemonPublicKeyB64: string;
  relay: {
    endpoint: string;
    useTls?: boolean;
  };
  // COMPAT(relayProtectedSecurity): added in v0.13.0. Present when the daemon requires
  // protected endpoint security; clients pin it before their first handshake.
  minimumSecurityMode?: "protected";
  invite?: string;
}

export interface ConnectionOfferV3 extends HostPairingLink {
  v: 3;
  serverId: string;
  daemonPublicKeyB64: string;
  relay: {
    endpoint: string;
    useTls?: boolean;
    routeId: string;
  };
  minimumSecurityMode?: "protected";
  invite?: string;
}

export type ConnectionOffer = ConnectionOfferV2 | ConnectionOfferV3;

function encodeUtf8ToBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]!);
  }
  return globalThis.btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64UrlToUtf8(input: string): string {
  const base64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
  const binary = globalThis.atob(padded);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export function decodeOfferFragmentPayload(encoded: string): unknown {
  const json = decodeBase64UrlToUtf8(encoded);
  return JSON.parse(json) as unknown;
}

const OFFER_FRAGMENT_PREFIX = "#offer=";

function extractOfferFragmentEncoded(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const fragmentIndex = trimmed.indexOf(OFFER_FRAGMENT_PREFIX);
  if (fragmentIndex === -1) return null;
  const encoded = trimmed.slice(fragmentIndex + OFFER_FRAGMENT_PREFIX.length).trim();
  return encoded.length > 0 ? encoded : null;
}

export function buildConnectionOffer(
  input: {
    serverId: string;
    daemonPublicKeyB64: string;
    endpoint: string;
    useTls?: boolean;
    routeId?: string;
    minimumSecurityMode?: "protected";
    invite?: string;
  } & HostPairingLink,
): ConnectionOffer {
  const relay = {
    endpoint: input.endpoint,
    ...(input.useTls !== undefined ? { useTls: input.useTls } : {}),
  };
  const minimumSecurity: { minimumSecurityMode?: "protected" } =
    input.minimumSecurityMode === "protected" ? { minimumSecurityMode: "protected" } : {};
  const inviteField: { invite?: string } =
    typeof input.invite === "string" && input.invite.length > 0 ? { invite: input.invite } : {};
  const pairing = parseHostPairingLink(input);
  if (input.routeId !== undefined) {
    return {
      v: 3,
      serverId: input.serverId,
      daemonPublicKeyB64: input.daemonPublicKeyB64,
      relay: { ...relay, routeId: input.routeId },
      ...minimumSecurity,
      ...inviteField,
      ...pairing,
    };
  }
  return {
    v: 2,
    serverId: input.serverId,
    daemonPublicKeyB64: input.daemonPublicKeyB64,
    relay,
    ...minimumSecurity,
    ...inviteField,
    ...pairing,
  };
}

function parseBaseConnectionOfferRelay(relay: unknown): {
  record: Record<string, unknown>;
  endpoint: string;
  useTls?: boolean;
} {
  if (!relay || typeof relay !== "object" || Array.isArray(relay)) {
    throw new Error("Invalid connection offer relay");
  }
  const relayRecord = relay as Record<string, unknown>;
  if (typeof relayRecord.endpoint !== "string" || relayRecord.endpoint.length === 0) {
    throw new Error("Invalid connection offer relay endpoint");
  }
  if (relayRecord.useTls !== undefined && typeof relayRecord.useTls !== "boolean") {
    throw new Error("Invalid connection offer relay useTls");
  }
  return {
    record: relayRecord,
    endpoint: relayRecord.endpoint,
    ...(relayRecord.useTls !== undefined ? { useTls: relayRecord.useTls } : {}),
  };
}

export function parseConnectionOffer(payload: unknown): ConnectionOffer {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Invalid connection offer payload");
  }
  const record = payload as Record<string, unknown>;
  if (record.v !== 2 && record.v !== 3) {
    throw new Error("Unsupported connection offer version");
  }
  if (typeof record.serverId !== "string" || record.serverId.length === 0) {
    throw new Error("Invalid connection offer serverId");
  }
  if (typeof record.daemonPublicKeyB64 !== "string" || record.daemonPublicKeyB64.length === 0) {
    throw new Error("Invalid connection offer daemonPublicKeyB64");
  }
  if (record.minimumSecurityMode !== undefined && record.minimumSecurityMode !== "protected") {
    throw new Error("Invalid connection offer minimumSecurityMode");
  }
  if (
    record.invite !== undefined &&
    (typeof record.invite !== "string" || record.invite.length === 0)
  ) {
    throw new Error("Invalid connection offer invite");
  }
  const minimumSecurityMode = record.minimumSecurityMode === "protected" ? "protected" : undefined;
  const invite = typeof record.invite === "string" ? record.invite : undefined;
  const relay = parseBaseConnectionOfferRelay(record.relay);
  let routeId: string | undefined;
  if (record.v === 3) {
    if (typeof relay.record.routeId !== "string" || !isRelayPreimageRouteId(relay.record.routeId)) {
      throw new Error("Invalid connection offer relay routeId");
    }
    routeId = relay.record.routeId;
  }

  return buildConnectionOffer({
    serverId: record.serverId,
    daemonPublicKeyB64: record.daemonPublicKeyB64,
    endpoint: relay.endpoint,
    useTls: relay.useTls,
    routeId,
    minimumSecurityMode,
    invite,
    ...parseHostPairingLink(record),
  });
}

export function encodeConnectionOffer(offer: ConnectionOffer): string {
  const normalized = parseConnectionOffer(offer);
  return encodeUtf8ToBase64Url(JSON.stringify(normalized));
}

/**
 * Parse a pairing-offer URL of the form `https://app.paseo.sh/#offer=<base64url>`.
 *
 * Returns `null` if the input has no `#offer=` fragment. Throws if the fragment
 * exists but the payload is malformed or fails validation.
 */
export function parseConnectionOfferFromUrl(input: string): ConnectionOffer | null {
  const encoded = extractOfferFragmentEncoded(input);
  if (!encoded) return null;
  const payload = decodeOfferFragmentPayload(encoded);
  return parseConnectionOffer(payload);
}
