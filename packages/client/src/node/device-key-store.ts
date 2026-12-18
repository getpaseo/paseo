import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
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

async function writePrivateFileAtomic(filePath: string, data: string): Promise<void> {
  const directory = path.dirname(filePath);
  await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  if (process.platform !== "win32") {
    await chmod(directory, PRIVATE_DIRECTORY_MODE).catch(() => {});
  }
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
    await rename(temporary, destination);
    if (process.platform !== "win32") {
      await chmod(destination, PRIVATE_FILE_MODE).catch(() => {});
    }
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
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
        await writePrivateFileAtomic(filePath, serializeDeviceKeypairJson(created));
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
