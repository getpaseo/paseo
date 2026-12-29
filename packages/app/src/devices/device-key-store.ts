import { startupAsyncStorage } from "@/runtime/startup-storage";
import {
  generateDeviceKeypair,
  parseDeviceKeypairJson,
  serializeDeviceKeypairJson,
  type DeviceKeypair,
  type DeviceKeyStore,
  type PerDaemonDeviceKeys,
} from "@getpaseo/client";
import { z } from "zod";
import { isPlaceholderServerId } from "@/types/host-connection";

/**
 * The one key older builds presented to every host. Read only by the migration, and left on disk so
 * an older build can still sign in with it.
 */
const SHARED_KEYPAIR_STORAGE_KEY = "@paseo:device-keypair-v1";
const HOST_KEYPAIR_STORAGE_PREFIX = "@paseo:host-device-keypair-v1:";
/** Absent until the first attempt, then the hosts still to copy, then `MIGRATION_DONE`. */
export const DEVICE_KEYPAIR_MIGRATION_STORAGE_KEY = "@paseo:host-device-keypair-migration-v1";
const MIGRATION_STORAGE_KEY = DEVICE_KEYPAIR_MIGRATION_STORAGE_KEY;
const MIGRATION_DONE = "done";
const PendingHostsSchema = z.array(z.string());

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
  /** False while a key the host admitted is held in memory only, so a relaunch would not have it. */
  isAdmittedKeyStored(serverId: string): Promise<boolean>;
  /**
   * Gives every saved host its own copy of the shared key, once. A host saved later, or removed and
   * added again, never sees the shared key.
   */
  migrateSharedKeypair(
    savedServerIds: readonly string[] | (() => Promise<readonly string[]>),
  ): Promise<void>;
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

  /** The hosts still to copy, or null before the first attempt. */
  async function readPendingHosts(): Promise<string[] | null> {
    const record = await storage.getItem(MIGRATION_STORAGE_KEY);
    if (record === null) return null;
    return record === MIGRATION_DONE ? [] : parsePendingHosts(record);
  }

  function writePendingHosts(serverIds: readonly string[]): Promise<void> {
    const record = serverIds.length > 0 ? JSON.stringify(serverIds) : MIGRATION_DONE;
    return storage.setItem(MIGRATION_STORAGE_KEY, record);
  }

  async function copySharedKeypair(
    savedServerIds: readonly string[] | (() => Promise<readonly string[]>),
  ): Promise<void> {
    const listed = await readPendingHosts();
    if (listed?.length === 0) return;
    const raw = await storage.getItem(SHARED_KEYPAIR_STORAGE_KEY);
    const shared = raw === null ? null : parseDeviceKeypairJson(raw);
    if (!shared) return writePendingHosts([]);

    const resolvedServerIds =
      typeof savedServerIds === "function" ? await savedServerIds() : savedServerIds;
    const hosts =
      listed ?? resolvedServerIds.filter((serverId) => !isPlaceholderServerId(serverId));
    // Listed before copying, so a retry cannot reach a host added after this attempt. A failure
    // must not stop the copies, and the write after them reports it.
    await writePendingHosts(hosts).catch(() => {});
    // Every host is tried, so one failed write does not sign the others out until relaunch.
    const copies = await Promise.allSettled(
      hosts.map(async (serverId) => {
        if (!(await readAdmitted(serverId))) await write(serverId, shared);
      }),
    );
    await writePendingHosts(hosts.filter((_, index) => copies[index]?.status === "rejected"));
    const failed = copies.find((copy) => copy.status === "rejected");
    if (failed) throw failed.reason;
  }

  function getKeypair(serverId: string): Promise<DeviceKeypair | null> {
    return inOrder(() => readAdmitted(serverId));
  }

  return {
    perDaemon: {
      createKeypair: mintKeypair,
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
        // Off the migration's list first, so a retry cannot copy the shared key back.
        const listed = await readPendingHosts();
        if (listed?.includes(serverId)) {
          await writePendingHosts(listed.filter((id) => id !== serverId));
        }
        await storage.removeItem(storageKey(serverId));
      });
    },
    async peekPublicKeyB64(serverId: string): Promise<string | null> {
      return (await getKeypair(serverId))?.publicKeyB64 ?? null;
    },
    isAdmittedKeyStored(serverId: string): Promise<boolean> {
      return inOrder(async () => !unsaved.get(serverId)?.admitted);
    },
    migrateSharedKeypair(
      savedServerIds: readonly string[] | (() => Promise<readonly string[]>),
    ): Promise<void> {
      return inOrder(() => copySharedKeypair(savedServerIds));
    },
  };
}

function parsePendingHosts(record: string): string[] {
  try {
    return PendingHostsSchema.parse(JSON.parse(record));
  } catch {
    // Unreadable is finished: listing the saved hosts again could reach one added since.
    return [];
  }
}

const defaultDeviceKeyStore = createAppDeviceKeyStore({ storage: startupAsyncStorage });

export function getAppDeviceKeyStore(): AppDeviceKeyStore {
  return defaultDeviceKeyStore;
}
