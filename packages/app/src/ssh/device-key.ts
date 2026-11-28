import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import type { PrivateKey } from "@workeryard/undershell";
import { fromBase64, toBase64 } from "./base64";

/** Where the device's private key is kept: the platform's secure storage. */
export interface SecretStore {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
}

/** The key this device logs in to SSH hosts with, one for every host. */
export interface DeviceSshKey {
  privateKey: PrivateKey;
  /** The line to add to `~/.ssh/authorized_keys` on a host. */
  authorizedKey: string;
  /** As `ssh-keygen -lf` prints it. */
  fingerprint: string;
}

/** The stored key could not be read back, so a new one would lock out every host it was added to. */
export class DeviceSshKeyCorruptError extends Error {
  override name = "DeviceSshKeyCorruptError";
  constructor() {
    super("The stored SSH key of this device cannot be read");
  }
}

const SECRET_NAME = "paseo.ssh.device-key.ed25519";
const KEY_TYPE = "ssh-ed25519";
const KEY_COMMENT = "paseo";

const encoder = new TextEncoder();

/** SSH's `string` (RFC 4251 §5): a 32-bit length, then the bytes. */
function sshStrings(...values: (string | Uint8Array)[]): Uint8Array<ArrayBuffer> {
  const parts = values.map((value) => (typeof value === "string" ? encoder.encode(value) : value));
  const out = new Uint8Array(parts.reduce((total, part) => total + 4 + part.length, 0));
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const part of parts) {
    view.setUint32(offset, part.length);
    out.set(part, offset + 4);
    offset += 4 + part.length;
  }
  return out;
}

export function deviceSshKeyFromSeed(seed: Uint8Array): DeviceSshKey {
  const publicKeyBlob = sshStrings(KEY_TYPE, ed25519.getPublicKey(seed));
  return {
    privateKey: {
      type: KEY_TYPE,
      publicKeyBlob,
      algorithms: [KEY_TYPE],
      async sign(_algorithm, data) {
        return sshStrings(KEY_TYPE, ed25519.sign(data, seed));
      },
    },
    authorizedKey: `${KEY_TYPE} ${toBase64(publicKeyBlob)} ${KEY_COMMENT}`,
    fingerprint: `SHA256:${toBase64(sha256(publicKeyBlob)).replace(/=+$/, "")}`,
  };
}

/** The device's key, made and stored the first time it is asked for. */
export async function loadDeviceSshKey(store: SecretStore): Promise<DeviceSshKey> {
  const stored = await store.get(SECRET_NAME);
  if (stored !== null) {
    const seed = fromBase64(stored);
    if (seed.length !== 32) throw new DeviceSshKeyCorruptError();
    return deviceSshKeyFromSeed(seed);
  }
  const seed = ed25519.utils.randomSecretKey();
  await store.set(SECRET_NAME, toBase64(seed));
  return deviceSshKeyFromSeed(seed);
}
