import { ed25519 } from "@noble/curves/ed25519.js";
import { buildDeviceAuthTranscript } from "@getpaseo/protocol/device-auth-transcript";

export {
  buildDeviceAuthTranscript,
  DEVICE_AUTH_TRANSCRIPT_PREFIX,
} from "@getpaseo/protocol/device-auth-transcript";
export const ED25519_PRIVATE_KEY_BYTES = 32;

export interface DeviceKeypair {
  readonly alg: "ed25519";
  readonly publicKeyB64: string;
  readonly privateKeyBytes: Uint8Array;
}

/** The saved keys of a store that keeps one per daemon. */
export interface PerDaemonDeviceKeys {
  /** A new key for one enrollment. It is stored once `saveKeypair` is given it. */
  createKeypair(): DeviceKeypair;
  /** The saved key for a daemon. Never creates one. */
  getKeypair(serverId: string): Promise<DeviceKeypair | null>;
  /**
   * Called each time a daemon admits the client. Write only a key this store made and has not yet
   * written, so an admission cannot bring back a removed one. A `getKeypair` made after that call
   * returns the key, even before the returned promise settles.
   */
  saveKeypair(serverId: string, keypair: DeviceKeypair): Promise<void>;
}

/** Where a client keeps the key it proves itself with. A refusal never removes it. */
export interface DeviceKeyStore {
  /**
   * The key to send to `serverId`. A per-daemon store may return a new, unsaved key, and returns the
   * same one to concurrent callers. `serverId` is absent when the client does not know it yet.
   */
  getOrCreateKeypair(serverId?: string): Promise<DeviceKeypair>;
  /** Absent on a store that keeps one key for every daemon. */
  perDaemon?: PerDaemonDeviceKeys;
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

interface StoredDeviceKeypair {
  v: 1;
  alg: "ed25519";
  publicKeyB64: string;
  privateKeyB64: string;
}

// Hand-rolled so lean CLI commands do not load Zod through the key store boundary.
function isStoredDeviceKeypair(value: unknown): value is StoredDeviceKeypair {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record.v === 1 &&
    record.alg === "ed25519" &&
    typeof record.publicKeyB64 === "string" &&
    record.publicKeyB64.length > 0 &&
    typeof record.privateKeyB64 === "string" &&
    record.privateKeyB64.length > 0
  );
}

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
    const parsed: unknown = JSON.parse(raw);
    if (!isStoredDeviceKeypair(parsed)) {
      return null;
    }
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
