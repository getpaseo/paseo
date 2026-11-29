import { fromBase64, toBase64 } from "./base64";
import { ed25519SshKey, generateEd25519Seed, isEd25519Seed, type SshKeyPair } from "./ed25519-key";

/** Where private keys are kept: the platform's secure storage. */
export interface SecretStore {
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
}

/** The stored key could not be read back, so a new one would lock out every host it was added to. */
export class DeviceSshKeyCorruptError extends Error {
  override name = "DeviceSshKeyCorruptError";
  constructor() {
    super("The stored SSH key of this device cannot be read");
  }
}

const SECRET_NAME = "paseo.ssh.device-key.ed25519";

/** The key this device logs in to every SSH host with, made the first time it is asked for. */
export async function loadDeviceSshKey(store: SecretStore): Promise<SshKeyPair> {
  const stored = await store.get(SECRET_NAME);
  if (stored !== null) {
    const seed = fromBase64(stored);
    if (!isEd25519Seed(seed)) throw new DeviceSshKeyCorruptError();
    return ed25519SshKey(seed);
  }
  const seed = generateEd25519Seed();
  await store.set(SECRET_NAME, toBase64(seed));
  return ed25519SshKey(seed);
}
