import { describe, expect, it } from "vitest";
import { createAppDeviceKeyStore, type DeviceKeyStorage } from "./device-key-store";

function inMemoryStorage(initial: Record<string, string> = {}) {
  const items = new Map<string, string>(Object.entries(initial));
  let setCallCount = 0;
  const storage: DeviceKeyStorage & { items: Map<string, string>; getSetCallCount(): number } = {
    items,
    getSetCallCount: () => setCallCount,
    async getItem(key) {
      return items.get(key) ?? null;
    },
    async setItem(key, value) {
      setCallCount += 1;
      items.set(key, value);
    },
    async removeItem(key) {
      items.delete(key);
    },
  };
  return storage;
}

describe("createAppDeviceKeyStore", () => {
  it("creates, persists under @paseo:device-keypair-v1, and reloads identical Ed25519 keypair", async () => {
    const storage = inMemoryStorage();
    const storeA = createAppDeviceKeyStore({ storage });

    const first = await storeA.getOrCreateKeypair();
    expect(first.alg).toBe("ed25519");
    expect(first.privateKeyBytes).toHaveLength(32);
    expect(storage.items.has("@paseo:device-keypair-v1")).toBe(true);

    const storeB = createAppDeviceKeyStore({ storage });
    const reloaded = await storeB.getOrCreateKeypair();
    expect(reloaded.publicKeyB64).toBe(first.publicKeyB64);
    expect(Array.from(reloaded.privateKeyBytes)).toEqual(Array.from(first.privateKeyBytes));
    expect(storage.getSetCallCount()).toBe(1);
  });

  it("dedupes concurrent calls and regenerates corrupted keypair records", async () => {
    const storage = inMemoryStorage();
    const store = createAppDeviceKeyStore({ storage });
    const [a, b, c] = await Promise.all([
      store.getOrCreateKeypair(),
      store.getOrCreateKeypair(),
      store.getOrCreateKeypair(),
    ]);
    expect(a.publicKeyB64).toBe(b.publicKeyB64);
    expect(b.publicKeyB64).toBe(c.publicKeyB64);
    expect(storage.getSetCallCount()).toBe(1);

    storage.items.set(
      "@paseo:device-keypair-v1",
      JSON.stringify({ v: 1, alg: "ed25519", publicKeyB64: "bad", privateKeyB64: "bad" }),
    );
    const freshStore = createAppDeviceKeyStore({ storage });
    const regenerated = await freshStore.getOrCreateKeypair();
    expect(regenerated.publicKeyB64).not.toBe(a.publicKeyB64);
    expect(regenerated.privateKeyBytes).toHaveLength(32);
  });
});

describe("peekPublicKey", () => {
  it("reads the stored public key without creating a keypair", async () => {
    const storage = inMemoryStorage();
    const store = createAppDeviceKeyStore({ storage });

    expect(await store.peekPublicKeyB64()).toBeNull();
    expect(storage.getSetCallCount()).toBe(0);

    const created = await store.getOrCreateKeypair();
    const reader = createAppDeviceKeyStore({ storage });
    expect(await reader.peekPublicKeyB64()).toBe(created.publicKeyB64);
  });

  it("treats a corrupted record as no key", async () => {
    const storage = inMemoryStorage({ "@paseo:device-keypair-v1": "not json" });
    const store = createAppDeviceKeyStore({ storage });
    expect(await store.peekPublicKeyB64()).toBeNull();
    expect(storage.getSetCallCount()).toBe(0);
  });
});
