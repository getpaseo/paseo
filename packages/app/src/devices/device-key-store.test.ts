import {
  generateDeviceKeypair,
  parseDeviceKeypairJson,
  serializeDeviceKeypairJson,
} from "@getpaseo/client";
import { describe, expect, it } from "vitest";
import { createAppDeviceKeyStore, type DeviceKeyStorage } from "./device-key-store";

const SHARED_KEY = "@paseo:device-keypair-v1";

function inMemoryStorage() {
  const items = new Map<string, string>();
  const storage: DeviceKeyStorage = {
    async getItem(key) {
      return items.get(key) ?? null;
    },
    async setItem(key, value) {
      items.set(key, value);
    },
    async removeItem(key) {
      items.delete(key);
    },
  };
  return { items, storage };
}

function storeSharedKey(items: Map<string, string>) {
  const shared = generateDeviceKeypair();
  items.set(SHARED_KEY, serializeDeviceKeypairJson(shared));
  return shared;
}

describe("createAppDeviceKeyStore", () => {
  it("shares one new key between racing connections, and stores it only once saved", async () => {
    const { items, storage } = inMemoryStorage();
    const store = createAppDeviceKeyStore({ storage });

    const [first, second, other] = await Promise.all([
      store.getOrCreateKeypair("srv_a"),
      store.getOrCreateKeypair("srv_a"),
      store.getOrCreateKeypair("srv_b"),
    ]);

    expect(second.publicKeyB64).toBe(first.publicKeyB64);
    expect(other.publicKeyB64).not.toBe(first.publicKeyB64);
    expect(await store.peekPublicKeyB64("srv_a")).toBeNull();
    expect(items.size).toBe(0);

    await store.saveKeypair("srv_a", first);

    const reloaded = createAppDeviceKeyStore({ storage });
    expect((await reloaded.getOrCreateKeypair("srv_a")).privateKeyBytes).toEqual(
      first.privateKeyBytes,
    );
  });

  it("gives a saved key to a reconnect that starts before the write finishes", async () => {
    const { storage } = inMemoryStorage();
    const store = createAppDeviceKeyStore({
      storage: { ...storage, setItem: () => new Promise<void>(() => {}) },
    });
    const keypair = generateDeviceKeypair();

    void store.saveKeypair("srv_a", keypair);

    expect((await store.getOrCreateKeypair("srv_a")).publicKeyB64).toBe(keypair.publicKeyB64);
  });

  it("never stores a key for a connection that has no real serverId", async () => {
    const { items, storage } = inMemoryStorage();
    const store = createAppDeviceKeyStore({ storage });

    const unknown = await store.getOrCreateKeypair();
    const placeholder = await store.getOrCreateKeypair("local:direct:localhost:6767");
    await store.saveKeypair("local:direct:localhost:6767", placeholder);

    expect(placeholder.publicKeyB64).not.toBe(unknown.publicKeyB64);
    expect(items.size).toBe(0);
  });

  it("does not let a connection still in flight restore a removed host's key", async () => {
    const { items, storage } = inMemoryStorage();
    const store = createAppDeviceKeyStore({ storage });
    const removed = await store.getOrCreateKeypair("srv_a");
    await store.saveKeypair("srv_a", removed);

    await store.deleteKeypair("srv_a");
    await store.saveKeypair("srv_a", removed);

    expect(items.size).toBe(0);
    expect((await store.getOrCreateKeypair("srv_a")).publicKeyB64).not.toBe(removed.publicKeyB64);
  });

  it("treats a corrupted record as no key", async () => {
    const { items, storage } = inMemoryStorage();
    items.set("@paseo:host-device-keypair-v1:srv_a", "{");
    const store = createAppDeviceKeyStore({ storage });

    expect(await store.peekPublicKeyB64("srv_a")).toBeNull();
    expect((await store.getOrCreateKeypair("srv_a")).privateKeyBytes).toHaveLength(32);
  });

  it("copies the shared key onto saved hosts once, keeping a key a host already has", async () => {
    const { items, storage } = inMemoryStorage();
    const shared = storeSharedKey(items);
    const own = generateDeviceKeypair();
    const store = createAppDeviceKeyStore({ storage });
    await store.saveKeypair("srv_own", own);

    await store.migrateSharedKeypair(["srv_saved", "srv_own", "local:placeholder"]);
    await createAppDeviceKeyStore({ storage }).migrateSharedKeypair(["srv_saved_later"]);

    expect(await store.peekPublicKeyB64("srv_saved")).toBe(shared.publicKeyB64);
    expect(await store.peekPublicKeyB64("srv_own")).toBe(own.publicKeyB64);
    expect(await store.peekPublicKeyB64("srv_saved_later")).toBeNull();
    expect(await store.peekPublicKeyB64("local:placeholder")).toBeNull();
    // An older build installed over this one can still sign in.
    expect(parseDeviceKeypairJson(items.get(SHARED_KEY)!)?.publicKeyB64).toBe(shared.publicKeyB64);
  });

  it("runs an interrupted migration again", async () => {
    const { items, storage } = inMemoryStorage();
    const shared = storeSharedKey(items);
    const failing = createAppDeviceKeyStore({
      storage: {
        ...storage,
        setItem: async () => {
          throw new Error("disk full");
        },
      },
    });

    await expect(failing.migrateSharedKeypair(["srv_saved"])).rejects.toThrow("disk full");
    const relaunched = createAppDeviceKeyStore({ storage });
    await relaunched.migrateSharedKeypair(["srv_saved"]);

    expect(await relaunched.peekPublicKeyB64("srv_saved")).toBe(shared.publicKeyB64);
  });
});
