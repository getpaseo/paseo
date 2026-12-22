import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  generateDeviceKeypair,
  parseDeviceKeypairJson,
  serializeDeviceKeypairJson,
  type DeviceKeypair,
  type DeviceKeyStore,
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
export interface AppDeviceKeyStore extends Required<DeviceKeyStore> {
  /** This device's public key on a host, if it has one. Reading never creates one. */
  peekPublicKeyB64(serverId: string): Promise<string | null>;
  /**
   * Gives every saved host its own copy of the shared key, once. A host saved later, or removed and
   * added again, never sees the shared key.
   */
  migrateSharedKeypair(savedServerIds: readonly string[]): Promise<void>;
}

export function createAppDeviceKeyStore(deps: AppDeviceKeyStoreDeps): AppDeviceKeyStore {
  const { storage } = deps;
  const saved = new Map<string, DeviceKeypair>();
  // Sent to a host that has not admitted it yet. Connections racing to one host share it.
  const minted = new Map<string, DeviceKeypair>();
  // A connection still in flight when its host is removed must not write the key back.
  const forgotten = new Set<string>();

  const storageKey = (serverId: string) => `${HOST_KEYPAIR_STORAGE_PREFIX}${serverId}`;
  const forgottenEntry = (serverId: string, keypair: DeviceKeypair) =>
    `${serverId} ${keypair.publicKeyB64}`;

  async function getKeypair(serverId: string): Promise<DeviceKeypair | null> {
    const cached = saved.get(serverId);
    if (cached) return cached;
    const raw = await storage.getItem(storageKey(serverId));
    // A save made while storage was being read is newer than what the read returned.
    const savedMeanwhile = saved.get(serverId);
    if (savedMeanwhile) return savedMeanwhile;
    const stored = raw === null ? null : parseDeviceKeypairJson(raw);
    if (!stored || forgotten.has(forgottenEntry(serverId, stored))) return null;
    saved.set(serverId, stored);
    return stored;
  }

  async function saveKeypair(serverId: string, keypair: DeviceKeypair): Promise<void> {
    if (isPlaceholderServerId(serverId)) return;
    if (forgotten.has(forgottenEntry(serverId, keypair))) return;
    if (saved.get(serverId)?.publicKeyB64 === keypair.publicKeyB64) return;
    // Memory first: a reconnect that starts before the write finishes must get this key.
    saved.set(serverId, keypair);
    try {
      await storage.setItem(storageKey(serverId), serializeDeviceKeypairJson(keypair));
    } catch (error) {
      // Not on disk, so the next admission has to write it again.
      saved.delete(serverId);
      throw error;
    }
  }

  return {
    getKeypair,
    saveKeypair,
    async getOrCreateKeypair(serverId?: string): Promise<DeviceKeypair> {
      if (serverId === undefined || isPlaceholderServerId(serverId)) {
        return generateDeviceKeypair();
      }
      const existing = await getKeypair(serverId);
      if (existing) return existing;
      // No await between this lookup and the set, so concurrent callers mint once.
      const pending = minted.get(serverId) ?? generateDeviceKeypair();
      minted.set(serverId, pending);
      return pending;
    },
    async deleteKeypair(serverId: string): Promise<void> {
      for (const keypair of [saved.get(serverId), minted.get(serverId)]) {
        if (keypair) forgotten.add(forgottenEntry(serverId, keypair));
      }
      saved.delete(serverId);
      minted.delete(serverId);
      await storage.removeItem(storageKey(serverId));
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
