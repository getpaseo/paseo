import { sha256 } from "@noble/hashes/sha2.js";
import { fromByteArray, toByteArray } from "base64-js";

const ROUTE_DOMAIN_PREFIX = new TextEncoder().encode("paseo-relay-route/1");
const BASE32_LOWER_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const PREIMAGE_ROUTE_ID_PATTERN = /^rt-[a-z2-7]{52}$/;
const STRICT_SECRET_B64URL_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const ROUTE_SECRET_BYTES = 32;

export type RelayRouteAuthTier = "anonymous" | "legacy";
export type RelayRouteAuthErrorReason = "missing_auth" | "invalid_auth" | "route_denied";

export type RelayRouteAuthResult =
  | { ok: true; tier: RelayRouteAuthTier }
  | { ok: false; reason: RelayRouteAuthErrorReason };

export function isReservedRelayRouteId(id: string): boolean {
  return id.startsWith("rt-");
}

export function isPreimageRouteId(id: string): boolean {
  return PREIMAGE_ROUTE_ID_PATTERN.test(id);
}

function encodeBase64UrlNoPad(bytes: Uint8Array): string {
  return fromByteArray(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeStrictBase64Url32(input: string): Uint8Array | null {
  if (typeof input !== "string" || !STRICT_SECRET_B64URL_PATTERN.test(input)) {
    return null;
  }
  const standard = `${input.replace(/-/g, "+").replace(/_/g, "/")}=`;
  const bytes = toByteArray(standard);
  if (bytes.byteLength !== ROUTE_SECRET_BYTES) {
    return null;
  }
  if (encodeBase64UrlNoPad(bytes) !== input) {
    return null;
  }
  return bytes;
}

function encodeBase32LowerNoPad(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_LOWER_ALPHABET[(buffer >>> bits) & 0x1f];
    }
  }
  if (bits > 0) {
    out += BASE32_LOWER_ALPHABET[(buffer << (5 - bits)) & 0x1f];
  }
  return out;
}

function deriveRelayRouteIdFromBytes(secretBytes: Uint8Array): string {
  const input = new Uint8Array(ROUTE_DOMAIN_PREFIX.byteLength + secretBytes.byteLength);
  input.set(ROUTE_DOMAIN_PREFIX, 0);
  input.set(secretBytes, ROUTE_DOMAIN_PREFIX.byteLength);
  const digest = sha256(input);
  return `rt-${encodeBase32LowerNoPad(digest)}`;
}

function constantTimeEqualAscii(left: string, right: string): boolean {
  if (left.length !== right.length) {
    return false;
  }
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
}

/** Generate a 32-byte CSPRNG route secret encoded as 43-char unpadded base64url. */
export function generateRelayRouteSecret(): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  if (!cryptoObj?.getRandomValues) {
    throw new Error("No secure PRNG available (missing crypto.getRandomValues)");
  }
  const secret = new Uint8Array(ROUTE_SECRET_BYTES);
  cryptoObj.getRandomValues(secret);
  return encodeBase64UrlNoPad(secret);
}

/** Derive the self-proving `rt-<52>` route ID from a 32-byte unpadded base64url secret. */
export function deriveRelayRouteId(secretB64Url: string): string {
  const secretBytes = decodeStrictBase64Url32(secretB64Url);
  if (!secretBytes) {
    throw new Error("Invalid relay route secret (expected 32-byte unpadded base64url)");
  }
  return deriveRelayRouteIdFromBytes(secretBytes);
}

/** Format the RFC 6750 Bearer header carrying a preimage route secret. */
export function formatRelayPreimageAuthHeader(secretB64Url: string): string {
  const secretBytes = decodeStrictBase64Url32(secretB64Url);
  if (!secretBytes) {
    throw new Error("Invalid relay route secret (expected 32-byte unpadded base64url)");
  }
  return `Bearer preimage.v1.${secretB64Url}`;
}

/** Verify a `role=server` upgrade request against `routeId` and `Authorization` header. */
export function parseAndVerifyRelayPreimageAuth(
  routeId: string,
  authHeader: string | null | undefined,
): RelayRouteAuthResult {
  if (!isReservedRelayRouteId(routeId)) {
    return { ok: true, tier: "legacy" };
  }
  if (!isPreimageRouteId(routeId)) {
    return { ok: false, reason: "route_denied" };
  }
  if (typeof authHeader !== "string" || authHeader.trim().length === 0) {
    return { ok: false, reason: "missing_auth" };
  }
  if (authHeader.length < 7 || authHeader.slice(0, 7).toLowerCase() !== "bearer ") {
    return { ok: false, reason: "invalid_auth" };
  }
  const token = authHeader.slice(7);
  if (token.length === 0 || /[\s,]/.test(token)) {
    return { ok: false, reason: "invalid_auth" };
  }
  const segments = token.split(".");
  if (segments.length !== 3 || segments[0] !== "preimage" || segments[1] !== "v1") {
    return { ok: false, reason: "invalid_auth" };
  }
  const secretBytes = decodeStrictBase64Url32(segments[2]);
  if (!secretBytes) {
    return { ok: false, reason: "invalid_auth" };
  }
  const derivedRouteId = deriveRelayRouteIdFromBytes(secretBytes);
  if (!constantTimeEqualAscii(derivedRouteId, routeId)) {
    return { ok: false, reason: "route_denied" };
  }
  return { ok: true, tier: "anonymous" };
}
