import {
  generateDeviceKeypair,
  parseDeviceKeypairJson,
  serializeDeviceKeypairJson,
} from "@getpaseo/client";
import { describe, expect, it } from "vitest";
import { createAppDeviceKeyStore, type DeviceKeyStorage } from "./device-key-store";
import { inMemoryDeviceKeyStorage } from "@/test-utils/device-key-storage";

const SHARED_KEY = "@paseo:device-keypair-v1";

function storeSharedKey(items: Map<string, string>) {
  const shared = generateDeviceKeypair();
  items.set(SHARED_KEY, serializeDeviceKeypairJson(shared));
  return shared;
}

/** Cannot write one host's key, and counts how often it was asked to. */
function storageRefusing(serverId: string, storage: DeviceKeyStorage) {
  let refused = 0;
  const refusing: DeviceKeyStorage = {
    ...storage,
    setItem: async (key, value) => {
      if (key.endsWith(serverId)) {
        refused += 1;
        throw new Error("disk full");
      }
      await storage.setItem(key, value);
    },
  };
  return { storage: refusing, refused: () => refused };
}

describe("createAppDeviceKeyStore", () => {
  it("shares one new key between racing connections, and stores it only once saved", async () => {
    const { items, storage } = inMemoryDeviceKeyStorage();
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

    await store.perDaemon.saveKeypair("srv_a", first);

    const reloaded = createAppDeviceKeyStore({ storage });
    expect((await reloaded.getOrCreateKeypair("srv_a")).privateKeyBytes).toEqual(
      first.privateKeyBytes,
    );
  });

  it("gives a saved key to a reconnect that starts before the write finishes", async () => {
    const { storage } = inMemoryDeviceKeyStorage();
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
    const keypair = await store.getOrCreateKeypair();

    const save = store.perDaemon.saveKeypair("srv_a", keypair);
    const reconnect = store.getOrCreateKeypair("srv_a");
    written.resolve();
    await save;

    expect((await reconnect).publicKeyB64).toBe(keypair.publicKeyB64);
  });

  it("writes a new key once, trying again at the next admission if the write fails", async () => {
    const { storage } = inMemoryDeviceKeyStorage();
    let attempts = 0;
    const store = createAppDeviceKeyStore({
      storage: {
        ...storage,
        setItem: async (key, value) => {
          attempts += 1;
          if (attempts === 1) throw new Error("disk full");
          await storage.setItem(key, value);
        },
      },
    });
    const keypair = await store.getOrCreateKeypair("srv_a");

    await expect(store.perDaemon.saveKeypair("srv_a", keypair)).rejects.toThrow("disk full");
    expect((await store.getOrCreateKeypair("srv_a")).publicKeyB64).toBe(keypair.publicKeyB64);
    await store.perDaemon.saveKeypair("srv_a", keypair);
    await store.perDaemon.saveKeypair("srv_a", keypair);

    expect(attempts).toBe(2);
    const reloaded = createAppDeviceKeyStore({ storage });
    expect(await reloaded.peekPublicKeyB64("srv_a")).toBe(keypair.publicKeyB64);
  });

  it("does not write back a key another tab removed while this one was signing in", async () => {
    const { storage } = inMemoryDeviceKeyStorage();
    const thisTab = createAppDeviceKeyStore({ storage });
    const otherTab = createAppDeviceKeyStore({ storage });
    const enrolled = await thisTab.getOrCreateKeypair("srv_a");
    await thisTab.perDaemon.saveKeypair("srv_a", enrolled);
    const inFlight = await thisTab.getOrCreateKeypair("srv_a");

    await otherTab.deleteKeypair("srv_a");
    await thisTab.perDaemon.saveKeypair("srv_a", inFlight);

    expect(await createAppDeviceKeyStore({ storage }).peekPublicKeyB64("srv_a")).toBeNull();
  });

  it("stops using a key that another tab removed", async () => {
    const { storage } = inMemoryDeviceKeyStorage();
    const thisTab = createAppDeviceKeyStore({ storage });
    const otherTab = createAppDeviceKeyStore({ storage });
    const removed = await thisTab.getOrCreateKeypair("srv_a");
    await thisTab.perDaemon.saveKeypair("srv_a", removed);

    await otherTab.deleteKeypair("srv_a");

    expect(await thisTab.perDaemon.getKeypair("srv_a")).toBeNull();
    expect((await thisTab.getOrCreateKeypair("srv_a")).publicKeyB64).not.toBe(removed.publicKeyB64);
  });

  it("never stores a key for a connection that has no real serverId", async () => {
    const { items, storage } = inMemoryDeviceKeyStorage();
    const store = createAppDeviceKeyStore({ storage });

    const unknown = await store.getOrCreateKeypair();
    const placeholder = await store.getOrCreateKeypair("local:direct:localhost:6767");
    await store.perDaemon.saveKeypair("local:direct:localhost:6767", placeholder);

    expect(placeholder.publicKeyB64).not.toBe(unknown.publicKeyB64);
    expect(items.size).toBe(0);
  });

  it("does not let a connection still in flight restore a removed host's key", async () => {
    const { storage } = inMemoryDeviceKeyStorage();
    const store = createAppDeviceKeyStore({ storage });
    const removed = await store.getOrCreateKeypair("srv_a");

    await store.deleteKeypair("srv_a");
    await store.perDaemon.saveKeypair("srv_a", removed);

    expect(await createAppDeviceKeyStore({ storage }).peekPublicKeyB64("srv_a")).toBeNull();
    expect((await store.getOrCreateKeypair("srv_a")).publicKeyB64).not.toBe(removed.publicKeyB64);
  });

  it("treats a corrupted record as no key", async () => {
    const { items, storage } = inMemoryDeviceKeyStorage();
    items.set("@paseo:host-device-keypair-v1:srv_a", "{");
    const store = createAppDeviceKeyStore({ storage });

    expect(await store.peekPublicKeyB64("srv_a")).toBeNull();
    expect((await store.getOrCreateKeypair("srv_a")).privateKeyBytes).toHaveLength(32);
  });

  it("copies the shared key onto saved hosts once, keeping a key a host already has", async () => {
    const { items, storage } = inMemoryDeviceKeyStorage();
    const shared = storeSharedKey(items);
    const store = createAppDeviceKeyStore({ storage });
    const own = await store.getOrCreateKeypair("srv_own");
    await store.perDaemon.saveKeypair("srv_own", own);

    await store.migrateSharedKeypair(async () => ["srv_saved", "srv_own", "local:placeholder"]);
    await createAppDeviceKeyStore({ storage }).migrateSharedKeypair(async () => [
      "srv_saved_later",
    ]);

    expect(await store.peekPublicKeyB64("srv_saved")).toBe(shared.publicKeyB64);
    expect(await store.peekPublicKeyB64("srv_own")).toBe(own.publicKeyB64);
    expect(await store.peekPublicKeyB64("srv_saved_later")).toBeNull();
    expect(await store.peekPublicKeyB64("local:placeholder")).toBeNull();
    // An older build installed over this one can still sign in.
    expect(parseDeviceKeypairJson(items.get(SHARED_KEY)!)?.publicKeyB64).toBe(shared.publicKeyB64);
  });

  it("finishes a migration that stopped partway through the saved hosts", async () => {
    const { items, storage } = inMemoryDeviceKeyStorage();
    const shared = storeSharedKey(items);
    const failing = storageRefusing("srv_second", storage);
    const thisLaunch = createAppDeviceKeyStore({ storage: failing.storage });
    const hosts = ["srv_first", "srv_second", "srv_third"];

    await expect(thisLaunch.migrateSharedKeypair(async () => hosts)).rejects.toThrow("disk full");
    expect(failing.refused()).toBe(1);
    // Every host can sign in this launch, including those after the one that failed.
    for (const serverId of hosts) {
      expect(await thisLaunch.peekPublicKeyB64(serverId)).toBe(shared.publicKeyB64);
    }
    const relaunched = createAppDeviceKeyStore({ storage });
    let retryGetterCalls = 0;
    await relaunched.migrateSharedKeypair(async () => {
      retryGetterCalls += 1;
      return hosts;
    });
    expect(retryGetterCalls).toBe(0);

    for (const serverId of hosts) {
      expect(await relaunched.peekPublicKeyB64(serverId)).toBe(shared.publicKeyB64);
    }
  });

  it("retries only the hosts that were saved at the first attempt", async () => {
    const { items, storage } = inMemoryDeviceKeyStorage();
    storeSharedKey(items);
    const failing = storageRefusing("srv_second", storage);
    await expect(
      createAppDeviceKeyStore({ storage: failing.storage }).migrateSharedKeypair(async () => [
        "srv_second",
      ]),
    ).rejects.toThrow("disk full");
    expect(failing.refused()).toBe(1);

    const relaunched = createAppDeviceKeyStore({ storage });
    await relaunched.migrateSharedKeypair(async () => ["srv_second", "srv_added_since"]);

    expect(await relaunched.peekPublicKeyB64("srv_added_since")).toBeNull();
  });

  it("does not copy the shared key back to a host removed before the migration is retried", async () => {
    const { items, storage } = inMemoryDeviceKeyStorage();
    const shared = storeSharedKey(items);
    const hosts = ["srv_copied", "srv_pending"];
    const failing = storageRefusing("srv_pending", storage);
    const thisLaunch = createAppDeviceKeyStore({ storage: failing.storage });
    await expect(thisLaunch.migrateSharedKeypair(async () => hosts)).rejects.toThrow("disk full");
    expect(failing.refused()).toBe(1);

    for (const serverId of hosts) await thisLaunch.deleteKeypair(serverId);
    // Saved again from links with no invitation: the hosts refuse the new keys, so none is saved.
    const relaunched = createAppDeviceKeyStore({ storage });
    await relaunched.migrateSharedKeypair(async () => hosts);

    for (const serverId of hosts) {
      expect(await relaunched.peekPublicKeyB64(serverId)).toBeNull();
      expect((await relaunched.getOrCreateKeypair(serverId)).publicKeyB64).not.toBe(
        shared.publicKeyB64,
      );
    }
  });

  it("keeps every saved host signed in for the launch when nothing can be written", async () => {
    const { items, storage } = inMemoryDeviceKeyStorage();
    const shared = storeSharedKey(items);
    const store = createAppDeviceKeyStore({
      storage: {
        ...storage,
        setItem: async () => {
          throw new Error("disk full");
        },
      },
    });

    await expect(store.migrateSharedKeypair(async () => ["srv_a", "srv_b"])).rejects.toThrow(
      "disk full",
    );

    expect(await store.peekPublicKeyB64("srv_a")).toBe(shared.publicKeyB64);
    expect(await store.peekPublicKeyB64("srv_b")).toBe(shared.publicKeyB64);
  });

  it("finishes immediately when migration is already done without calling the host ids getter", async () => {
    const { items, storage } = inMemoryDeviceKeyStorage();
    items.set("@paseo:host-device-keypair-migration-v1", "done");
    const store = createAppDeviceKeyStore({ storage });
    let getterCalls = 0;

    await expect(
      store.migrateSharedKeypair(() => {
        getterCalls += 1;
        return new Promise<readonly string[]>(() => {});
      }),
    ).resolves.toBeUndefined();
    expect(getterCalls).toBe(0);
  });

  it("awaits deferred host ids when a shared keypair migration is still needed", async () => {
    const { items, storage } = inMemoryDeviceKeyStorage();
    const shared = storeSharedKey(items);
    const store = createAppDeviceKeyStore({ storage });
    const deferredHosts = Promise.withResolvers<readonly string[]>();

    const migration = store.migrateSharedKeypair(() => deferredHosts.promise);
    deferredHosts.resolve(["srv_deferred"]);
    await migration;

    expect(await store.peekPublicKeyB64("srv_deferred")).toBe(shared.publicKeyB64);
  });
});
