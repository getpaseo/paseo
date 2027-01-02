import { readFile } from "node:fs/promises";
import path from "node:path";
import type pino from "pino";
import {
  generateDeviceKeypair,
  parseDeviceKeypairJson,
  serializeDeviceKeypairJson,
  type DeviceKeypair,
} from "@getpaseo/client/node";
import { ensurePrivateFileAsync, writePrivateFileAtomic } from "./private-files.js";

const SIGNING_KEYPAIR_FILENAME = "daemon-signing-keypair.json";

/**
 * The Ed25519 key this daemon proves itself to other hosts with. Paired hosts pin it, so only a
 * file without a valid key is replaced: one that cannot be read stops the start instead.
 */
export async function loadOrCreateDaemonSigningKeypair(
  paseoHome: string,
  logger?: pino.Logger,
): Promise<DeviceKeypair> {
  const filePath = path.join(paseoHome, SIGNING_KEYPAIR_FILENAME);
  const saved = await readIfPresent(filePath);
  if (saved !== null) {
    await ensurePrivateFileAsync(filePath);
    const keypair = parseDeviceKeypairJson(saved);
    if (keypair) return keypair;
    logger?.warn({ filePath }, "Daemon signing key is invalid, replacing it");
  }
  const keypair = generateDeviceKeypair();
  await writePrivateFileAtomic(filePath, serializeDeviceKeypairJson(keypair));
  return keypair;
}

async function readIfPresent(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
