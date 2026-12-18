import path from "node:path";
import { mkdir } from "node:fs/promises";
import pino from "pino";
import { OWNER_PERMISSIONS } from "../authorization/index.js";
import { loadOrCreateDaemonKeyPair } from "../daemon-keypair.js";
import { openDaemonDatabase } from "../database/index.js";
import { getOrCreateServerId } from "../server-id.js";
import { AccessService, type AccessCallerContext } from "./index.js";

export { AccessError } from "./index.js";
import { accessSchema } from "./internal/schema.js";

export interface OfflineAccess {
  service: AccessService;
  /** The home's owner, acting directly on its database the way the daemon's local socket does. */
  caller: AccessCallerContext;
  close(): void;
}

/**
 * Opens the access state in `$PASEO_HOME/paseo.db` for a daemon that is not running, so the
 * owner can recover from a lockout. The next daemon start reads whatever this wrote.
 * Callers must not use it while a daemon owns the home.
 */
export async function openOfflineAccess(input: { paseoHome: string }): Promise<OfflineAccess> {
  await mkdir(input.paseoHome, { recursive: true });
  const logger = pino({ level: "silent" });
  const database = openDaemonDatabase({
    path: path.join(input.paseoHome, "paseo.db"),
    modules: [accessSchema],
    logger,
  });
  try {
    const service = new AccessService({
      database,
      paseoHome: input.paseoHome,
      serverId: getOrCreateServerId(input.paseoHome),
      daemonPublicKeyB64: (await loadOrCreateDaemonKeyPair(input.paseoHome)).publicKeyB64,
      logger,
    });
    return {
      service,
      caller: { accountId: "owner", permissions: OWNER_PERMISSIONS, isLocalIpc: true },
      close: () => database.close(),
    };
  } catch (error) {
    database.close();
    throw error;
  }
}
