import path from "node:path";
import { mkdir } from "node:fs/promises";
import pino from "pino";
import { generateDeviceKeypair } from "@getpaseo/client/node";
import type {
  AccessAccountEntry,
  AccessAccountSummary,
  AccessInvitationRequest,
  AccessInvitationSummary,
  AccessPolicy,
} from "@getpaseo/protocol/messages";
import { OWNER_PERMISSIONS } from "../authorization/index.js";
import { openDaemonDatabase } from "../database/index.js";
import { exists } from "../file-backup.js";
import { readPersistedConfig } from "../persisted-config.js";
import { AccessService, type AccessCallerContext } from "./index.js";
import { AccessError } from "./internal/errors.js";
import { accessSchema } from "./internal/schema.js";
import { UNSTORED_POLICY } from "./internal/store.js";

export interface OfflineRevokeTarget {
  kind: "account" | "credential" | "invitation";
  id: string;
}

/**
 * The owner's administration of a stopped daemon's access state, answering with the same shapes
 * a running daemon's `access.*` RPCs do. Failures that a caller can act on are `AccessError`s;
 * recognise them with {@link isAccessError}.
 */
export interface OfflineAccess {
  getStatus(): { policy: AccessPolicy; account: AccessAccountSummary; passwordConfigured: boolean };
  setPolicy(input: { mode?: AccessPolicy["mode"]; relayRequiresAuth?: boolean }): {
    policy: AccessPolicy;
  };
  createInvitation(input: AccessInvitationRequest): {
    invitation: AccessInvitationSummary;
    token: string;
  };
  list(): { accounts: AccessAccountEntry[]; invitations: AccessInvitationSummary[] };
  /** Resolves false when nothing matched the id. */
  revoke(target: OfflineRevokeTarget): Promise<boolean>;
  close(): void;
}

export function isAccessError(error: unknown): error is AccessError {
  return error instanceof AccessError;
}

// A damaged config file must not block recovery; the daemon reports it on its next start.
function hasSavedPassword(paseoHome: string): boolean {
  try {
    return Boolean(readPersistedConfig(paseoHome).daemon?.auth?.password);
  } catch {
    return false;
  }
}

function databasePath(paseoHome: string): string {
  return path.join(paseoHome, "paseo.db");
}

/** The access control a stopped daemon's home has stored. Creates nothing where none is stored. */
export async function readOfflinePolicy(input: {
  paseoHome: string;
}): Promise<Pick<AccessPolicy, "mode" | "relayRequiresAuth">> {
  if (!(await exists(databasePath(input.paseoHome)))) {
    return UNSTORED_POLICY;
  }
  const access = await openOfflineAccess(input);
  try {
    return access.getStatus().policy;
  } finally {
    access.close();
  }
}

/**
 * Opens the access state in `$PASEO_HOME/paseo.db` for a daemon that is not running, so the
 * owner can recover from a lockout. The next daemon start reads whatever this wrote.
 * Callers must not use it while a daemon owns the home.
 *
 * Needs only the database: the daemon's identity matters for challenging connecting clients,
 * which an offline home never does, so a damaged key or server id file cannot block recovery.
 * The stand-ins given for them are never used.
 * A password is reported from config.json alone: the stopped daemon's environment is not known.
 */
export async function openOfflineAccess(input: { paseoHome: string }): Promise<OfflineAccess> {
  await mkdir(input.paseoHome, { recursive: true });
  const logger = pino({ level: "silent" });
  const database = openDaemonDatabase({
    path: databasePath(input.paseoHome),
    modules: [accessSchema],
    logger,
  });
  let service: AccessService;
  try {
    service = new AccessService({
      database,
      paseoHome: input.paseoHome,
      serverId: "",
      daemonPublicKeyB64: "",
      hostSigningKey: generateDeviceKeypair(),
      logger,
    });
  } catch (error) {
    database.close();
    throw error;
  }
  const owner: AccessCallerContext = {
    accountId: "owner",
    permissions: OWNER_PERMISSIONS,
    transport: "local_ipc",
  };
  return {
    getStatus() {
      const status = service.getStatus("owner");
      return {
        policy: status.policy,
        account: status.currentAccount,
        passwordConfigured: hasSavedPassword(input.paseoHome),
      };
    },
    setPolicy: (change) => ({ policy: service.setPolicy(owner, change).policy }),
    createInvitation: (request) => service.createInvitation(owner, request),
    list() {
      const snapshot = service.listAccounts(owner);
      return { accounts: snapshot.accounts, invitations: snapshot.invitations ?? [] };
    },
    async revoke(target) {
      if (target.kind === "account") {
        return (await service.revokeAccount(owner, target.id)).revoked;
      }
      if (target.kind === "credential") {
        return service.revokeCredential(owner, target.id).revoked;
      }
      return service.revokeInvitation(owner, target.id).revoked;
    },
    close: () => database.close(),
  };
}
