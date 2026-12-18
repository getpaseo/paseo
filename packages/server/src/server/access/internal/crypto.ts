import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";

export const DEVICE_AUTH_TRANSCRIPT_PREFIX = "paseo-device-auth/1";
export const ED25519_PUBLIC_KEY_BYTES = 32;
export const ED25519_SIGNATURE_BYTES = 64;

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function buildDeviceAuthTranscript(input: {
  serverId: string;
  daemonPublicKeyB64: string;
  nonce: string;
}): Uint8Array {
  return Buffer.from(
    `${DEVICE_AUTH_TRANSCRIPT_PREFIX}\0${input.serverId}\0${input.daemonPublicKeyB64}\0${input.nonce}`,
    "utf8",
  );
}

/**
 * Decodes standard canonical Base64 to an exact byte length. Rejects whitespace,
 * non-canonical padding/bits, and wrong lengths.
 */
export function decodeCanonicalBase64(b64: string, expectedLength: number): Uint8Array | null {
  if (typeof b64 !== "string" || b64.length === 0 || b64.length % 4 !== 0) {
    return null;
  }
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(b64)) {
    return null;
  }
  const decoded = Buffer.from(b64, "base64");
  if (decoded.length !== expectedLength || decoded.toString("base64") !== b64) {
    return null;
  }
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
}

export function isValidEd25519PublicKeyB64(publicKeyB64: string): boolean {
  const bytes = decodeCanonicalBase64(publicKeyB64, ED25519_PUBLIC_KEY_BYTES);
  if (!bytes) return false;
  try {
    ed25519.Point.fromBytes(bytes);
    return true;
  } catch {
    return false;
  }
}

export function verifyEd25519DeviceSignature(input: {
  publicKeyB64: string;
  signatureB64: string;
  transcript: Uint8Array;
}): boolean {
  const publicKey = decodeCanonicalBase64(input.publicKeyB64, ED25519_PUBLIC_KEY_BYTES);
  const signature = decodeCanonicalBase64(input.signatureB64, ED25519_SIGNATURE_BYTES);
  if (!publicKey || !signature) {
    return false;
  }
  try {
    return ed25519.verify(signature, input.transcript, publicKey, { zip215: false });
  } catch {
    return false;
  }
}
