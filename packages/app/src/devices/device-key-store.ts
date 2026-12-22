import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  generateDeviceKeypair,
  parseDeviceKeypairJson,
  serializeDeviceKeypairJson,
  type DeviceKeypair,
  type DeviceKeyStore,
  type PerDaemonDeviceKeys,
} from "@getpaseo/client";
import { isPlaceholderServerId } from "@/types/host-connection";

/**
 * The one key older builds presented to every host. Read only by the migration, and left on disk so
 * an older build can still sign in with it.
 */
const SHARED_KEYPAIR_STORAGE_KEY = "@paseo:device-keypair-v1";
const HOST_KEYPAIR_STORAGE_PREFIX = "@paseo:host-device-keypair-v1:";
const MIGRATION_MARKER_STORAGE_KEY = "@paseo:host-device-keypair-migration-v1";
/** Stands where a removed host's key was, while the migration can still run again. */
const REMOVED_HOST_RECORD = "removed";

export interface DeviceKeyStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface AppDeviceKeyStoreDeps {
  storage: DeviceKeyStorage;
}

/** One key per host. A placeholder serverId names no host, so nothing is ever stored under one. */
export interface AppDeviceKeyStore extends DeviceKeyStore {
  perDaemon: PerDaemonDeviceKeys;
  /** Forgets this device's key on a host, for good. */
  deleteKeypair(serverId: string): Promise<void>;
  /** This device's public key on a host, if it has one. Reading never creates one. */
  peekPublicKeyB64(serverId: string): Promise<string | null>;
  /**
   * Gives every saved host its own copy of the shared key, once. A host saved later, or removed and
   * added again, never sees the shared key.
   */
  migrateSharedKeypair(savedServerIds: readonly string[]): Promise<void>;
}

/** A key storage does not hold: waiting for its host to admit it, or not yet written. */
interface UnsavedKey {
  keypair: DeviceKeypair;
  admitted: boolean;
}

export function createAppDeviceKeyStore(deps: AppDeviceKeyStoreDeps): AppDeviceKeyStore {
  const { storage } = deps;
  // Only what storage lacks, so a key another tab removed is not used again from memory.
  const unsaved = new Map<string, UnsavedKey>();
  // Keys made here and not yet written. Admissions write no others, so none can bring back a key
  // that was removed, in this tab or another.
  const unwritten = new WeakSet<DeviceKeypair>();
  let pending: Promise<unknown> = Promise.resolve();

  const storageKey = (serverId: string) => `${HOST_KEYPAIR_STORAGE_PREFIX}${serverId}`;

  /** Operations run in call order, so a read never misses a save or delete made before it. */
  function inOrder<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  }

  function mintKeypair(): DeviceKeypair {
    const keypair = generateDeviceKeypair();
    unwritten.add(keypair);
    return keypair;
  }

  async function readAdmitted(serverId: string): Promise<DeviceKeypair | null> {
    const held = unsaved.get(serverId);
    if (held?.admitted) return held.keypair;
    const raw = await storage.getItem(storageKey(serverId));
    return raw === null ? null : parseDeviceKeypairJson(raw);
  }

  async function write(serverId: string, keypair: DeviceKeypair): Promise<void> {
    // Held until the write succeeds: the host has this key, so it must not be lost.
    unsaved.set(serverId, { keypair, admitted: true });
    await storage.setItem(storageKey(serverId), serializeDeviceKeypairJson(keypair));
    unsaved.delete(serverId);
    unwritten.delete(keypair);
  }

  function getKeypair(serverId: string): Promise<DeviceKeypair | null> {
    return inOrder(() => readAdmitted(serverId));
  }

  return {
    perDaemon: {
      getKeypair,
      saveKeypair(serverId: string, keypair: DeviceKeypair): Promise<void> {
        return inOrder(async () => {
          if (isPlaceholderServerId(serverId) || !unwritten.has(keypair)) return;
          await write(serverId, keypair);
        });
      },
    },
    getOrCreateKeypair(serverId?: string): Promise<DeviceKeypair> {
      return inOrder(async () => {
        if (serverId === undefined || isPlaceholderServerId(serverId)) return mintKeypair();
        const existing = (await readAdmitted(serverId)) ?? unsaved.get(serverId)?.keypair;
        if (existing) return existing;
        const keypair = mintKeypair();
        unsaved.set(serverId, { keypair, admitted: false });
        return keypair;
      });
    },
    deleteKeypair(serverId: string): Promise<void> {
      return inOrder(async () => {
        const held = unsaved.get(serverId);
        // A connection still in flight may yet be admitted with the key being removed.
        if (held) unwritten.delete(held.keypair);
        unsaved.delete(serverId);
        if ((await storage.getItem(MIGRATION_MARKER_STORAGE_KEY)) === null) {
          await storage.setItem(storageKey(serverId), REMOVED_HOST_RECORD);
        } else {
          await storage.removeItem(storageKey(serverId));
        }
      });
    },
    async peekPublicKeyB64(serverId: string): Promise<string | null> {
      return (await getKeypair(serverId))?.publicKeyB64 ?? null;
    },
    async migrateSharedKeypair(savedServerIds: readonly string[]): Promise<void> {
      if ((await storage.getItem(MIGRATION_MARKER_STORAGE_KEY)) !== null) return;
      const raw = await storage.getItem(SHARED_KEYPAIR_STORAGE_KEY);
      const shared = raw === null ? null : parseDeviceKeypairJson(raw);
      if (shared) {
        const hosts = savedServerIds.filter((serverId) => !isPlaceholderServerId(serverId));
        // Every host is tried, so one failed write does not sign the others out until relaunch.
        const copies = await Promise.allSettled(
          hosts.map((serverId) =>
            inOrder(async () => {
              const removed = (await storage.getItem(storageKey(serverId))) === REMOVED_HOST_RECORD;
              if (!removed && !(await readAdmitted(serverId))) await write(serverId, shared);
            }),
          ),
        );
        const failed = copies.find((copy) => copy.status === "rejected");
        if (failed) throw failed.reason;
      }
      // Written last: a migration that did not finish runs again on the next launch.
      await storage.setItem(MIGRATION_MARKER_STORAGE_KEY, "done");
    },
  };
}

const defaultDeviceKeyStore = createAppDeviceKeyStore({ storage: AsyncStorage });

export function getAppDeviceKeyStore(): AppDeviceKeyStore {
  return defaultDeviceKeyStore;
}
