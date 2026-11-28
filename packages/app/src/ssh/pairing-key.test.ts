import { describe, expect, it } from "vitest";
import { fromBase64 } from "./base64";
import type { SecretStore } from "./device-key";
import { ed25519SshKey } from "./ed25519-key";
import {
  loadPairingKey,
  pairingKeySecretName,
  PairingKeyCorruptError,
  storePairingKey,
} from "./pairing-key";

function createMemorySecretStore() {
  const values = new Map<string, string>();
  const store: SecretStore = {
    get: async (name) => values.get(name) ?? null,
    set: async (name, value) => {
      values.set(name, value);
    },
  };
  return { store, values };
}

const DESTINATION = { username: "deploy", hostname: "Build.Example.com", port: 22 };
// A link carries the seed as base64url, which uses `-` and `_`.
const LINK_SEED = "q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRW-_A";

describe("pairing keys", () => {
  it("keeps a link's key for its account and daemon, and gives it back as that key", async () => {
    const { store } = createMemorySecretStore();
    const seed = fromBase64(LINK_SEED);
    await storePairingKey(store, { destination: DESTINATION, daemonPort: 6767 }, seed);

    const key = await loadPairingKey(store, {
      destination: { ...DESTINATION, hostname: "build.example.com" },
      daemonPort: 6767,
    });
    expect(key?.authorizedKey).toBe(ed25519SshKey(seed).authorizedKey);
    expect(await loadPairingKey(store, { destination: DESTINATION, daemonPort: 7777 })).toBeNull();
  });

  it("names each slot apart, in characters secure storage accepts", () => {
    const names = [6767, 7777].map((daemonPort) =>
      pairingKeySecretName({ destination: DESTINATION, daemonPort }),
    );

    expect(new Set(names).size).toBe(2);
    for (const name of names) expect(name).toMatch(/^[A-Za-z0-9._-]+$/);
  });

  it("refuses a stored key it cannot read", async () => {
    const { store, values } = createMemorySecretStore();
    const slot = { destination: DESTINATION, daemonPort: 6767 };
    values.set(pairingKeySecretName(slot), "c2hvcnQ=");

    await expect(loadPairingKey(store, slot)).rejects.toBeInstanceOf(PairingKeyCorruptError);
  });
});
