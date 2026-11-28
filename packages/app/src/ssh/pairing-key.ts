import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { fromBase64, toBase64 } from "./base64";
import type { SecretStore } from "./device-key";
import { ed25519SshKey, isEd25519Seed, type SshKeyPair } from "./ed25519-key";
import type { PairingKeySlot, SshDestination } from "./tunnel";

/*
 * A login key that came in a connection link, kept for the one account and daemon it was made
 * for: its `authorized_keys` line is usually limited to that daemon's port, so another daemon on
 * the same account gets its own key rather than replacing this one.
 */

/** A stored pairing key could not be read back. */
export class PairingKeyCorruptError extends Error {
  override name = "PairingKeyCorruptError";
  constructor(destination: SshDestination) {
    super(
      `The stored SSH login key for ${destination.username}@${destination.hostname} cannot be read`,
    );
  }
}

const SECRET_PREFIX = "paseo.ssh.pairing-key.";

/** Secure storage names allow only letters, digits, `.`, `-` and `_`, so the slot is hashed into one. */
export function pairingKeySecretName(slot: PairingKeySlot): string {
  const { username, hostname, port } = slot.destination;
  const id = `${username}@${hostname.toLowerCase()}:${port}/${slot.daemonPort}`;
  return SECRET_PREFIX + bytesToHex(sha256(new TextEncoder().encode(id))).slice(0, 32);
}

/** Keeps a 32-byte Ed25519 seed as the slot's key, replacing any key it had. */
export async function storePairingKey(
  store: SecretStore,
  slot: PairingKeySlot,
  seed: Uint8Array,
): Promise<void> {
  if (!isEd25519Seed(seed)) throw new PairingKeyCorruptError(slot.destination);
  await store.set(pairingKeySecretName(slot), toBase64(seed));
}

export async function loadPairingKey(
  store: SecretStore,
  slot: PairingKeySlot,
): Promise<SshKeyPair | null> {
  const stored = await store.get(pairingKeySecretName(slot));
  if (stored === null) return null;
  const seed = fromBase64(stored);
  if (!isEd25519Seed(seed)) throw new PairingKeyCorruptError(slot.destination);
  return ed25519SshKey(seed);
}
