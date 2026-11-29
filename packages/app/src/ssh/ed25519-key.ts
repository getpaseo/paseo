import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import type { PrivateKey } from "@workeryard/undershell";
import { toBase64 } from "./base64";

/** An SSH login key, with what a host needs to know to accept it. */
export interface SshKeyPair {
  privateKey: PrivateKey;
  /** The line to add to `~/.ssh/authorized_keys` on a host. */
  authorizedKey: string;
  /** As `ssh-keygen -lf` prints it. */
  fingerprint: string;
}

const KEY_TYPE = "ssh-ed25519";
const KEY_COMMENT = "paseo";
const SEED_BYTES = 32;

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

export function isEd25519Seed(seed: Uint8Array): boolean {
  return seed.length === SEED_BYTES;
}

export function generateEd25519Seed(): Uint8Array {
  return ed25519.utils.randomSecretKey();
}

/** The Ed25519 key with this 32-byte seed, signing in software with @noble. */
export function ed25519SshKey(seed: Uint8Array): SshKeyPair {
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
