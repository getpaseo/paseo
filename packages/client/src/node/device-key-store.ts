import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  generateDeviceKeypair,
  parseDeviceKeypairJson,
  serializeDeviceKeypairJson,
  type DeviceKeypair,
  type DeviceKeyStore,
  type PerDaemonDeviceKeys,
} from "../device-auth.js";

export const CLIENT_KEYPAIR_FILENAME = "client-keypair.json";

const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

/** What an admitted key does to a host's saved one: `create` keeps a usable key already there. */
type WriteMode = "create" | "replace";

function makePrivate(target: string, mode: number): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(target, mode);
  } catch {
    // Best effort: some filesystems have no modes to set.
  }
}

/** Makes private only the directories this call created; an existing parent keeps its mode. */
function ensurePrivateDirectory(directory: string): void {
  const firstCreated = mkdirSync(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  if (!firstCreated) return;
  for (
    let current = directory;
    current !== path.dirname(current);
    current = path.dirname(current)
  ) {
    makePrivate(current, PRIVATE_DIRECTORY_MODE);
    if (current === firstCreated) return;
  }
}

/** The key in a file, or null when there is no file or it holds no usable key. */
function readKeypair(filePath: string): DeviceKeypair | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const keypair = parseDeviceKeypairJson(raw);
  if (keypair) makePrivate(filePath, PRIVATE_FILE_MODE);
  return keypair;
}

/** Hands `publish` a private file that already holds the whole key, and removes what it leaves. */
function withStagedKeypair(
  filePath: string,
  keypair: DeviceKeypair,
  publish: (stagedPath: string) => void,
): void {
  ensurePrivateDirectory(path.dirname(filePath));
  const stagedPath = `${filePath}.${process.pid}.${randomUUID()}`;
  try {
    writeFileSync(stagedPath, serializeDeviceKeypairJson(keypair), { mode: PRIVATE_FILE_MODE });
    makePrivate(stagedPath, PRIVATE_FILE_MODE);
    publish(stagedPath);
  } finally {
    rmSync(stagedPath, { force: true });
  }
}

/** Publishes a fully written private file, so a reader never sees part of a key. */
function writeKeypair(filePath: string, keypair: DeviceKeypair, mode: WriteMode): void {
  withStagedKeypair(filePath, keypair, (stagedPath) => {
    if (mode === "create") {
      try {
        // Unlike rename, link fails when another writer got there first.
        linkSync(stagedPath, filePath);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (readKeypair(filePath)) return;
      }
    }
    renameSync(stagedPath, filePath);
  });
}

/** Throws unless a key can be written in `directory`. */
function assertCanSaveKeypair(directory: string, keypair: DeviceKeypair): void {
  try {
    withStagedKeypair(path.join(directory, "probe"), keypair, () => {});
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot save a device key in ${directory}: ${reason}`, { cause: error });
  }
}

export type FileDeviceKeyStoreInput = { paseoHome: string } | { filePath: string };

type PerDaemonDeviceKeyStore = DeviceKeyStore & { perDaemon: PerDaemonDeviceKeys };

/**
 * `filePath` names one key file, and the store holds that one key for every daemon.
 * `paseoHome` is a client's home, where the store holds one key per daemon.
 */
export function createFileDeviceKeyStore(input: {
  paseoHome: string;
  // `filePath` wins when both are given, and that store is not per-daemon.
  filePath?: never;
}): PerDaemonDeviceKeyStore;
export function createFileDeviceKeyStore(input: FileDeviceKeyStoreInput): DeviceKeyStore;
export function createFileDeviceKeyStore(input: FileDeviceKeyStoreInput): DeviceKeyStore {
  return "filePath" in input
    ? createSingleKeyStore(path.resolve(input.filePath))
    : createPerDaemonKeyStore(path.resolve(input.paseoHome, CLIENT_KEYPAIR_FILENAME));
}

function createSingleKeyStore(filePath: string): DeviceKeyStore {
  let cached: DeviceKeypair | null = null;

  function loadOrCreate(): DeviceKeypair {
    const existing = readKeypair(filePath);
    if (existing) return existing;
    const created = generateDeviceKeypair();
    writeKeypair(filePath, created, "create");
    // Another writer may have got there first: its key may already be enrolled.
    return readKeypair(filePath) ?? created;
  }

  return {
    async getOrCreateKeypair(): Promise<DeviceKeypair> {
      cached ??= loadOrCreate();
      return cached;
    },
  };
}

/**
 * Keys are in `client-keypair.json.hosts/`. `client-keypair.json` is the one key older builds
 * presented to every daemon: a daemon without a key of its own is offered it, and it is never
 * written, so an older build can still sign in.
 *
 * File access is synchronous: a key is on disk when `saveKeypair` returns, so a command that exits
 * the process right after connecting cannot lose it.
 */
function createPerDaemonKeyStore(sharedKeyPath: string): PerDaemonDeviceKeyStore {
  // Named after the shared key, a prefix daemons already refuse to serve to their clients.
  const hostKeyDirectory = `${sharedKeyPath}.hosts`;
  // The serverId comes from the remote daemon, so it is hashed and never chooses a path.
  const hostKeyPath = (serverId: string) =>
    path.join(hostKeyDirectory, `${createHash("sha256").update(serverId).digest("hex")}.json`);

  // Only these are written on admission, so admitting a key read from a host's file writes nothing.
  const unwritten = new WeakMap<DeviceKeypair, WriteMode>();
  // New keys waiting for admission, so concurrent callers for a host get the same one.
  const unadmitted = new Map<string, DeviceKeypair>();

  function pending(keypair: DeviceKeypair, mode: WriteMode): DeviceKeypair {
    unwritten.set(keypair, mode);
    return keypair;
  }

  return {
    async getOrCreateKeypair(serverId?: string): Promise<DeviceKeypair> {
      const saved = serverId === undefined ? null : readKeypair(hostKeyPath(serverId));
      if (saved) return saved;
      const shared = readKeypair(sharedKeyPath);
      if (shared) return pending(shared, "create");
      // An unknown daemon gets its own new key, never one meant for another.
      if (serverId === undefined) return pending(generateDeviceKeypair(), "create");
      const keypair = unadmitted.get(serverId) ?? pending(generateDeviceKeypair(), "create");
      unadmitted.set(serverId, keypair);
      return keypair;
    },
    perDaemon: {
      createKeypair() {
        const keypair = generateDeviceKeypair();
        // The daemon spends the invite before the key is saved, so fail while it is still unused.
        assertCanSaveKeypair(hostKeyDirectory, keypair);
        return pending(keypair, "replace");
      },
      async getKeypair(serverId: string): Promise<DeviceKeypair | null> {
        return readKeypair(hostKeyPath(serverId));
      },
      async saveKeypair(serverId: string, keypair: DeviceKeypair): Promise<void> {
        const mode = unwritten.get(keypair);
        if (!mode) return;
        writeKeypair(hostKeyPath(serverId), keypair, mode);
        unwritten.delete(keypair);
        unadmitted.delete(serverId);
      },
    },
  };
}
