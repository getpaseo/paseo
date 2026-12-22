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
    const written = Promise.withResolvers<void>();
    const store = createAppDeviceKeyStore({
      storage: {
        ...storage,
        setItem: async (key, value) => {
          await written.promise;
          await storage.setItem(key, value);
        },
      },
    });
    const keypair = generateDeviceKeypair();

    const save = store.saveKeypair("srv_a", keypair);
    const reconnect = store.getOrCreateKeypair("srv_a");
    written.resolve();
    await save;

    expect((await reconnect).publicKeyB64).toBe(keypair.publicKeyB64);
  });

  it("keeps a key whose write failed, and writes it at the next admission", async () => {
    const { storage } = inMemoryStorage();
    let failures = 1;
    const store = createAppDeviceKeyStore({
      storage: {
        ...storage,
        setItem: async (key, value) => {
          if (failures-- > 0) throw new Error("disk full");
          await storage.setItem(key, value);
        },
      },
    });
    const keypair = generateDeviceKeypair();

    await expect(store.saveKeypair("srv_a", keypair)).rejects.toThrow("disk full");
    expect((await store.getOrCreateKeypair("srv_a")).publicKeyB64).toBe(keypair.publicKeyB64);
    await store.saveKeypair("srv_a", keypair);

    const reloaded = createAppDeviceKeyStore({ storage });
    expect(await reloaded.peekPublicKeyB64("srv_a")).toBe(keypair.publicKeyB64);
  });

  it("stops using a key that another tab removed", async () => {
    const { storage } = inMemoryStorage();
    const thisTab = createAppDeviceKeyStore({ storage });
    const otherTab = createAppDeviceKeyStore({ storage });
    const removed = await thisTab.getOrCreateKeypair("srv_a");
    await thisTab.saveKeypair("srv_a", removed);

    await otherTab.deleteKeypair("srv_a");

    expect(await thisTab.getKeypair("srv_a")).toBeNull();
    expect((await thisTab.getOrCreateKeypair("srv_a")).publicKeyB64).not.toBe(removed.publicKeyB64);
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

  it("finishes a migration that stopped partway through the saved hosts", async () => {
    const { items, storage } = inMemoryStorage();
    const shared = storeSharedKey(items);
    const failing = createAppDeviceKeyStore({
      storage: {
        ...storage,
        setItem: async (key, value) => {
          if (key.endsWith("srv_second")) throw new Error("disk full");
          await storage.setItem(key, value);
        },
      },
    });

    await expect(failing.migrateSharedKeypair(["srv_first", "srv_second"])).rejects.toThrow(
      "disk full",
    );
    const relaunched = createAppDeviceKeyStore({ storage });
    await relaunched.migrateSharedKeypair(["srv_first", "srv_second"]);

    expect(await relaunched.peekPublicKeyB64("srv_first")).toBe(shared.publicKeyB64);
    expect(await relaunched.peekPublicKeyB64("srv_second")).toBe(shared.publicKeyB64);
  });
});
