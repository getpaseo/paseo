import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  generateDeviceKeypair,
  parseDeviceKeypairJson,
  serializeDeviceKeypairJson,
  type DeviceKeypair,
  type PerDaemonDeviceKeyStore,
} from "@getpaseo/client";
import { isPlaceholderServerId } from "@/types/host-connection";

/**
 * The one key older builds presented to every host. Read only by the migration, and left on disk so
 * an older build can still sign in with it.
 */
const SHARED_KEYPAIR_STORAGE_KEY = "@paseo:device-keypair-v1";
const HOST_KEYPAIR_STORAGE_PREFIX = "@paseo:host-device-keypair-v1:";
const MIGRATION_MARKER_STORAGE_KEY = "@paseo:host-device-keypair-migration-v1";

export interface DeviceKeyStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface AppDeviceKeyStoreDeps {
  storage: DeviceKeyStorage;
}

/** One key per host. A placeholder serverId names no host, so nothing is ever stored under one. */
export interface AppDeviceKeyStore extends PerDaemonDeviceKeyStore {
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
  // A connection still in flight when its host is removed must not write the key back.
  const forgotten = new Set<string>();
  let pending: Promise<unknown> = Promise.resolve();

  const storageKey = (serverId: string) => `${HOST_KEYPAIR_STORAGE_PREFIX}${serverId}`;
  const forgottenEntry = (serverId: string, keypair: DeviceKeypair) =>
    `${serverId} ${keypair.publicKeyB64}`;

  /** Operations run in call order, so a read never misses a save or delete made before it. */
  function inOrder<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  }

  async function readAdmitted(serverId: string): Promise<DeviceKeypair | null> {
    const held = unsaved.get(serverId);
    if (held?.admitted) return held.keypair;
    const raw = await storage.getItem(storageKey(serverId));
    return raw === null ? null : parseDeviceKeypairJson(raw);
  }

  function getKeypair(serverId: string): Promise<DeviceKeypair | null> {
    return inOrder(() => readAdmitted(serverId));
  }

  function saveKeypair(serverId: string, keypair: DeviceKeypair): Promise<void> {
    return inOrder(async () => {
      if (isPlaceholderServerId(serverId)) return;
      if (forgotten.has(forgottenEntry(serverId, keypair))) return;
      // Held until the write succeeds: the host has admitted this key, so it must not be lost.
      unsaved.set(serverId, { keypair, admitted: true });
      await storage.setItem(storageKey(serverId), serializeDeviceKeypairJson(keypair));
      unsaved.delete(serverId);
    });
  }

  return {
    getKeypair,
    saveKeypair,
    getOrCreateKeypair(serverId?: string): Promise<DeviceKeypair> {
      return inOrder(async () => {
        if (serverId === undefined || isPlaceholderServerId(serverId)) {
          return generateDeviceKeypair();
        }
        const existing = (await readAdmitted(serverId)) ?? unsaved.get(serverId)?.keypair;
        if (existing) return existing;
        const keypair = generateDeviceKeypair();
        unsaved.set(serverId, { keypair, admitted: false });
        return keypair;
      });
    },
    deleteKeypair(serverId: string): Promise<void> {
      return inOrder(async () => {
        const held = unsaved.get(serverId)?.keypair;
        const stored = await readAdmitted(serverId);
        for (const keypair of [held, stored]) {
          if (keypair) forgotten.add(forgottenEntry(serverId, keypair));
        }
        unsaved.delete(serverId);
        await storage.removeItem(storageKey(serverId));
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
        for (const serverId of savedServerIds) {
          if (!(await getKeypair(serverId))) await saveKeypair(serverId, shared);
        }
      }
      // Written last: an interrupted migration runs again on the next launch.
      await storage.setItem(MIGRATION_MARKER_STORAGE_KEY, "done");
    },
  };
}

const defaultDeviceKeyStore = createAppDeviceKeyStore({ storage: AsyncStorage });

export function getAppDeviceKeyStore(): AppDeviceKeyStore {
  return defaultDeviceKeyStore;
}
