import { ed25519 } from "@noble/curves/ed25519.js";
import { z } from "zod";

export const DEVICE_AUTH_TRANSCRIPT_PREFIX = "paseo-device-auth/1";
export const ED25519_PRIVATE_KEY_BYTES = 32;

export interface DeviceKeypair {
  readonly alg: "ed25519";
  readonly publicKeyB64: string;
  readonly privateKeyBytes: Uint8Array;
}

export interface DeviceKeyStore {
  getOrCreateKeypair(): Promise<DeviceKeypair>;
}

export function encodeBytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]!);
  }
  return globalThis.btoa(binary);
}

/**
 * Decodes standard canonical Base64 to an exact byte length. Rejects whitespace,
 * non-canonical padding/bits, and wrong lengths.
 */
export function decodeBase64ToExactBytes(b64: string, expectedLength: number): Uint8Array | null {
  if (typeof b64 !== "string" || b64.length === 0 || b64.length % 4 !== 0) {
    return null;
  }
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(b64)) {
    return null;
  }
  let binary: string;
  try {
    binary = globalThis.atob(b64);
  } catch {
    return null;
  }
  if (binary.length !== expectedLength) {
    return null;
  }
  const bytes = new Uint8Array(expectedLength);
  for (let index = 0; index < expectedLength; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  if (encodeBytesToBase64(bytes) !== b64) {
    return null;
  }
  return bytes;
}

export function deriveEd25519PublicKeyB64(privateKeyBytes: Uint8Array): string {
  if (privateKeyBytes.byteLength !== ED25519_PRIVATE_KEY_BYTES) {
    throw new Error(`Expected ${ED25519_PRIVATE_KEY_BYTES}-byte Ed25519 private key`);
  }
  const publicKey = ed25519.getPublicKey(privateKeyBytes);
  return encodeBytesToBase64(publicKey);
}

export function generateDeviceKeypair(): DeviceKeypair {
  const { secretKey, publicKey } = ed25519.keygen();
  return {
    alg: "ed25519",
    publicKeyB64: encodeBytesToBase64(publicKey),
    privateKeyBytes: secretKey,
  };
}

const StoredDeviceKeypairSchema = z.object({
  v: z.literal(1),
  alg: z.literal("ed25519"),
  publicKeyB64: z.string().min(1),
  privateKeyB64: z.string().min(1),
});

export function serializeDeviceKeypairJson(keypair: DeviceKeypair): string {
  return `${JSON.stringify(
    {
      v: 1,
      alg: keypair.alg,
      publicKeyB64: keypair.publicKeyB64,
      privateKeyB64: encodeBytesToBase64(keypair.privateKeyBytes),
    },
    null,
    2,
  )}\n`;
}

export function parseDeviceKeypairJson(raw: string): DeviceKeypair | null {
  try {
    const parsed = StoredDeviceKeypairSchema.parse(JSON.parse(raw));
    const privateKeyBytes = decodeBase64ToExactBytes(
      parsed.privateKeyB64,
      ED25519_PRIVATE_KEY_BYTES,
    );
    if (!privateKeyBytes) {
      return null;
    }
    const derivedPublicKeyB64 = deriveEd25519PublicKeyB64(privateKeyBytes);
    if (derivedPublicKeyB64 !== parsed.publicKeyB64) {
      return null;
    }
    return {
      alg: "ed25519",
      publicKeyB64: parsed.publicKeyB64,
      privateKeyBytes,
    };
  } catch {
    return null;
  }
}

export function createMemoryDeviceKeyStore(initial?: DeviceKeypair): DeviceKeyStore {
  let cached: DeviceKeypair | null = initial
    ? {
        alg: initial.alg,
        publicKeyB64: initial.publicKeyB64,
        privateKeyBytes: new Uint8Array(initial.privateKeyBytes),
      }
    : null;
  return {
    async getOrCreateKeypair(): Promise<DeviceKeypair> {
      cached ??= generateDeviceKeypair();
      return cached;
    },
  };
}

export function buildDeviceAuthTranscript(input: {
  serverId: string;
  daemonPublicKeyB64: string;
  nonce: string;
}): Uint8Array {
  return new TextEncoder().encode(
    `${DEVICE_AUTH_TRANSCRIPT_PREFIX}\0${input.serverId}\0${input.daemonPublicKeyB64}\0${input.nonce}`,
  );
}

export function signDeviceAuthChallenge(input: {
  privateKeyBytes: Uint8Array;
  serverId: string;
  daemonPublicKeyB64: string;
  nonce: string;
}): string {
  const transcript = buildDeviceAuthTranscript({
    serverId: input.serverId,
    daemonPublicKeyB64: input.daemonPublicKeyB64,
    nonce: input.nonce,
  });
  const signature = ed25519.sign(transcript, input.privateKeyBytes);
  return encodeBytesToBase64(signature);
}
