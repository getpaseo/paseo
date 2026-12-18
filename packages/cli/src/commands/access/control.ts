import type {
  AccessAccountEntry,
  AccessInvitationSummary,
  AccessInvitationTargetKind,
  AccessPolicy,
} from "@getpaseo/protocol/access";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import { parseHostTarget } from "@getpaseo/protocol/host-target";
import { DaemonRpcError } from "@getpaseo/client";
import type { DaemonClientCore } from "@getpaseo/client/node/lean";
import {
  getMainListenAddress,
  readPersistedConfig,
  resolveConfigFromPersisted,
} from "@getpaseo/server/configuration";
import { readDaemonInstance } from "@getpaseo/server/daemon-control";
import { connectToDaemon } from "../../utils/client.js";
import type { DaemonTarget } from "../../utils/daemon-target.js";
import type { CommandError } from "../../output/index.js";

const ACCESS_RPC_TIMEOUT_MS = 5_000;

export interface AccessSnapshot {
  accounts: AccessAccountEntry[];
  invitations: AccessInvitationSummary[];
}

export interface AccessInvitationRequest {
  targetKind: AccessInvitationTargetKind;
  targetAccountId?: string;
  targetLabel?: string;
  targetPermissions?: DaemonPermission[];
  expiresInMs?: number;
}

export interface RevokeTarget {
  kind: "account" | "credential" | "invitation";
  id: string;
}

/**
 * The owner's view of one daemon's access state, whether the daemon is running (reached over its
 * socket or a `--host` address) or stopped (read straight from `paseo.db`).
 */
export interface AccessControl {
  /** True when the daemon is stopped and these operations edit `paseo.db` directly. */
  readonly offline: boolean;
  getStatus(): Promise<{ policy: AccessPolicy; account: { id: string; label: string } }>;
  setPolicy(input: {
    mode?: AccessPolicy["mode"];
    relayRequiresAuth?: boolean;
  }): Promise<{ policy: AccessPolicy; disconnectedSessionCount: number }>;
  createInvitation(
    input: AccessInvitationRequest,
  ): Promise<{ invitation: AccessInvitationSummary; token: string }>;
  list(): Promise<AccessSnapshot>;
  /** Resolves false when nothing matched the id. */
  revoke(target: RevokeTarget): Promise<boolean>;
  /** The relay pairing URL the daemon offers, or null when relay is off or unavailable. */
  getRelayPairingUrl(): Promise<string | null>;
  /** The daemon's TCP `host:port` as best known, for composing a direct invite link. */
  getTcpEndpoint(): string | null;
  close(): Promise<void>;
}

export function parseRevokeTarget(id: string): RevokeTarget {
  if (id === "owner" || id.startsWith("acc_")) {
    return { kind: "account", id };
  }
  if (id.startsWith("cred_")) {
    return { kind: "credential", id };
  }
  if (id.startsWith("inv_")) {
    return { kind: "invitation", id };
  }
  throw accessCommandError(
    "INVALID_ID",
    `Cannot tell what "${id}" is`,
    "Use an account id (acc_...), device id (cred_...), or invitation id (inv_...) from paseo access ls.",
  );
}

export function accessCommandError(code: string, message: string, details?: string): CommandError {
  return { code, message, ...(details ? { details } : {}) };
}

/** What the daemon refused, in the CLI's error vocabulary: `permission_denied` → `PERMISSION_DENIED`. */
function toAccessCommandError(error: unknown): unknown {
  if (isAccessError(error)) {
    return accessCommandError(error.code.toUpperCase(), error.message);
  }
  if (error instanceof DaemonRpcError && error.code) {
    return accessCommandError(error.code.toUpperCase(), error.userMessage);
  }
  return error;
}

// The daemon's AccessError class is only loaded for offline use, so recognise it by shape.
function isAccessError(error: unknown): error is Error & { code: string } {
  return (
    error instanceof Error &&
    error.name === "AccessError" &&
    typeof (error as { code?: unknown }).code === "string"
  );
}

async function translateErrors<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw toAccessCommandError(error);
  }
}

export async function openAccessControl(target: DaemonTarget): Promise<AccessControl> {
  if (target.kind === "instance") {
    const instance = await readDaemonInstance(target.home);
    if (!instance) {
      return openOfflineControl(target.home);
    }
    const client = await connectToDaemon({ target, instance, timeout: ACCESS_RPC_TIMEOUT_MS });
    return createOnlineControl(client, {
      tcpEndpoint: instance.listen ? getMainListenAddress(instance.listen) : null,
    });
  }
  const client = await connectToDaemon({ target, timeout: ACCESS_RPC_TIMEOUT_MS });
  return createOnlineControl(client, { tcpEndpoint: tcpEndpointOfHost(target.host) });
}

function tcpEndpointOfHost(host: string): string | null {
  const parsed = parseHostTarget(host);
  if (parsed.kind !== "socket" || parsed.offer || parsed.socketPath) {
    return null;
  }
  const url = new URL(parsed.url);
  const port = url.port || (url.protocol === "wss:" ? "443" : "80");
  return `${url.hostname.includes(":") ? `[${url.hostname}]` : url.hostname}:${port}`;
}

function createOnlineControl(
  client: DaemonClientCore,
  daemon: { tcpEndpoint: string | null },
): AccessControl {
  return {
    offline: false,
    getStatus: () =>
      translateErrors(async () => {
        const status = await client.getAccessStatus();
        return { policy: status.policy, account: status.currentAccount };
      }),
    setPolicy: (input) =>
      translateErrors(async () => {
        const result = await client.setAccessPolicy(input);
        return {
          policy: result.policy,
          disconnectedSessionCount: result.disconnectedSessionCount,
        };
      }),
    createInvitation: (input) => translateErrors(() => client.createAccessInvitation(input)),
    list: () =>
      translateErrors(async () => {
        const snapshot = await client.listAccessAccounts();
        return { accounts: snapshot.accounts, invitations: snapshot.invitations ?? [] };
      }),
    revoke: (target) =>
      translateErrors(async () => {
        if (target.kind === "account") {
          return (await client.revokeAccessAccount(target.id)).revoked;
        }
        if (target.kind === "credential") {
          return (await client.revokeAccessCredential(target.id)).revoked;
        }
        return (await client.revokeAccessInvitation(target.id)).revoked;
      }),
    getRelayPairingUrl: async () => {
      if (client.getLastServerInfoMessage()?.features?.daemonStatusRpc !== true) {
        return null;
      }
      const offer = await client.getDaemonPairingOffer({ timeout: ACCESS_RPC_TIMEOUT_MS });
      return offer.relayEnabled ? offer.url || null : null;
    },
    getTcpEndpoint: () => daemon.tcpEndpoint,
    close: () => client.close().catch(() => undefined),
  };
}

async function openOfflineControl(home: string): Promise<AccessControl> {
  // Loaded only here: the database and crypto behind it are not needed to talk to a running daemon.
  const { openOfflineAccess } = await import("@getpaseo/server/access-offline");
  const { service, caller, close } = await openOfflineAccess({ paseoHome: home });
  const config = resolveConfigFromPersisted(
    home,
    readPersistedConfig(home, { defaultsIfMissing: true }),
    { env: {} },
  );
  return {
    offline: true,
    getStatus: () =>
      translateErrors(async () => {
        const status = service.getStatus(caller.accountId!);
        return { policy: status.policy, account: status.currentAccount };
      }),
    setPolicy: (input) =>
      translateErrors(async () => {
        const result = service.setPolicy(caller, input);
        return { policy: result.policy, disconnectedSessionCount: 0 };
      }),
    createInvitation: (input) =>
      translateErrors(async () => service.createInvitation(caller, input)),
    list: () =>
      translateErrors(async () => {
        const snapshot = service.listAccounts(caller);
        return { accounts: snapshot.accounts, invitations: snapshot.invitations ?? [] };
      }),
    revoke: (target) =>
      translateErrors(async () => {
        if (target.kind === "account") {
          return (await service.revokeAccount(caller, target.id)).revoked;
        }
        if (target.kind === "credential") {
          return service.revokeCredential(caller, target.id).revoked;
        }
        return service.revokeInvitation(caller, target.id).revoked;
      }),
    getRelayPairingUrl: async () => {
      const { resolveLocalPairingOffer } = await import("../daemon/pair.js");
      return (await resolveLocalPairingOffer({ paseoHome: home })).url;
    },
    getTcpEndpoint: () => getMainListenAddress(config.listen),
    close: async () => close(),
  };
}
