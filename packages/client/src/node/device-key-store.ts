import { randomUUID } from "node:crypto";
import { chmod, link, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  generateDeviceKeypair,
  parseDeviceKeypairJson,
  serializeDeviceKeypairJson,
  type DeviceKeypair,
  type DeviceKeyStore,
} from "../device-auth.js";

export const CLIENT_KEYPAIR_FILENAME = "client-keypair.json";

const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

/** Makes private only the directories this call created; an existing parent keeps its mode. */
async function ensurePrivateDirectory(directory: string): Promise<void> {
  const firstCreated = await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  if (!firstCreated || process.platform === "win32") {
    return;
  }
  for (
    let current = directory;
    current !== path.dirname(current);
    current = path.dirname(current)
  ) {
    await chmod(current, PRIVATE_DIRECTORY_MODE).catch(() => {});
    if (current === firstCreated) {
      return;
    }
  }
}

/**
 * Publishes a fully written private file. `create` fails with EEXIST when another writer
 * got there first, so the first enrolled key always wins; `replace` overwrites unconditionally.
 */
async function publishPrivateFile(
  filePath: string,
  data: string,
  mode: "create" | "replace",
): Promise<"published" | "exists"> {
  await ensurePrivateDirectory(path.dirname(filePath));
  const destination = await realpath(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return filePath;
    throw error;
  });
  const temporary = path.join(
    path.dirname(destination),
    `.${path.basename(destination)}.${process.pid}.${randomUUID()}`,
  );
  try {
    await writeFile(temporary, data, { encoding: "utf8", mode: PRIVATE_FILE_MODE });
    if (mode === "create") {
      await link(temporary, destination);
    } else {
      await rename(temporary, destination);
    }
    if (process.platform !== "win32") {
      await chmod(destination, PRIVATE_FILE_MODE).catch(() => {});
    }
    return "published";
  } catch (error) {
    if (mode === "create" && (error as NodeJS.ErrnoException).code === "EEXIST") {
      return "exists";
    }
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readExistingKeypair(filePath: string): Promise<DeviceKeypair | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  const parsed = parseDeviceKeypairJson(raw);
  if (parsed && process.platform !== "win32") {
    await chmod(filePath, PRIVATE_FILE_MODE).catch(() => {});
  }
  return parsed;
}

export type FileDeviceKeyStoreInput = { paseoHome: string } | { filePath: string };

export function createFileDeviceKeyStore(input: FileDeviceKeyStoreInput): DeviceKeyStore {
  const filePath =
    "filePath" in input ? input.filePath : path.join(input.paseoHome, CLIENT_KEYPAIR_FILENAME);
  let cached: DeviceKeypair | null = null;
  let inFlight: Promise<DeviceKeypair> | null = null;

  return {
    async getOrCreateKeypair(): Promise<DeviceKeypair> {
      if (cached) {
        return cached;
      }
      if (inFlight) {
        return inFlight;
      }

      inFlight = (async () => {
        const existing = await readExistingKeypair(filePath);
        if (existing) {
          cached = existing;
          return existing;
        }

        const created = generateDeviceKeypair();
        const data = serializeDeviceKeypairJson(created);
        if ((await publishPrivateFile(filePath, data, "create")) === "published") {
          cached = created;
          return created;
        }

        // Another writer created the file first: its key may already be enrolled, so keep it.
        const winner = await readExistingKeypair(filePath);
        if (winner) {
          cached = winner;
          return winner;
        }

        // The file exists but holds no usable key; replace it.
        await publishPrivateFile(filePath, data, "replace");
        cached = created;
        return created;
      })();

      try {
        return await inFlight;
      } finally {
        inFlight = null;
      }
    },
  };
}
