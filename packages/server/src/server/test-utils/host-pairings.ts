import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseDeviceKeypairJson, type DeviceKeypair } from "@getpaseo/client/node";
import type { DaemonPermission } from "@getpaseo/protocol/messages";
import pino from "pino";
import { AccessService, accessSchema, type HostPairings } from "../access/index.js";
import { OWNER_PERMISSIONS } from "../authorization/index.js";
import { openDaemonDatabase } from "../database/index.js";

interface DaemonHome {
  paseoHome: string;
  serverId: string;
}

export async function readSigningKeypair(paseoHome: string): Promise<DeviceKeypair> {
  const keypair = parseDeviceKeypairJson(
    await readFile(path.join(paseoHome, "daemon-signing-keypair.json"), "utf8"),
  );
  if (!keypair) throw new Error("The daemon has no usable signing key");
  return keypair;
}

/** Changes the pairings in a daemon's database directly, as no RPC does so yet. */
export async function withHostPairings<T>(
  { paseoHome, serverId }: DaemonHome,
  run: (pairings: HostPairings) => T | Promise<T>,
): Promise<T> {
  const database = openDaemonDatabase({
    path: path.join(paseoHome, "paseo.db"),
    modules: [accessSchema],
    logger: pino({ level: "silent" }),
  });
  try {
    const access = new AccessService({
      database,
      paseoHome,
      serverId,
      daemonPublicKeyB64: "",
      hostSigningKey: await readSigningKeypair(paseoHome),
    });
    return await run(access.hostPairings);
  } finally {
    database.close();
  }
}

export async function createPairingToken(
  home: DaemonHome,
  permissions: readonly DaemonPermission[],
): Promise<string> {
  return withHostPairings(
    home,
    (pairings) =>
      pairings.createToken(
        { accountId: "owner", permissions: OWNER_PERMISSIONS },
        { permissions, expiresInMs: 60 * 60 * 1000 },
      ).token,
  );
}
