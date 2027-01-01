import type {
  AccessAccountEntry,
  AccessAccountSummary,
  AccessInvitationRequest,
  AccessInvitationSummary,
  AccessPolicy,
} from "@getpaseo/protocol/access";
import { parseHostTarget } from "@getpaseo/protocol/host-target";
import { extractDaemonDirectEndpoints, type DirectEndpoint } from "@getpaseo/protocol/invite-links";
import { DaemonRpcError } from "@getpaseo/client";
import type { DaemonClientCore } from "@getpaseo/client/node/lean";
import {
  splitListen,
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

export interface AccessStatus {
  policy: AccessPolicy;
  account: Pick<AccessAccountSummary, "id" | "service" | "label">;
  /**
   * Set when the host password and access control do not change each other: on a stopped host,
   * and by a running daemon that says so. Absent from a daemon that ties them together.
   */
  independentHostPassword?: { configured: boolean };
}

export interface AccessPolicyChange {
  policy: AccessPolicy;
  disconnectedSessionCount: number;
}

export interface CreatedInvitation {
  invitation: AccessInvitationSummary;
  token: string;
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
  getStatus(): Promise<AccessStatus>;
  setPolicy(input: {
    mode?: AccessPolicy["mode"];
    relayRequiresAuth?: boolean;
  }): Promise<AccessPolicyChange>;
  createInvitation(input: AccessInvitationRequest): Promise<CreatedInvitation>;
  list(): Promise<AccessSnapshot>;
  /** Resolves false when nothing matched the id. */
  revoke(target: RevokeTarget): Promise<boolean>;
  /** The relay pairing URL the daemon offers, or null when relay is off or unavailable. */
  getRelayPairingUrl(): Promise<string | null>;
  /** Where the daemon accepts plain direct connections, for composing a direct invite link. */
  getDirectEndpoints(): Promise<DirectEndpoint[]>;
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
    "Use an account id (acc_...), device id (cred_...), or invite id (inv_...) from paseo access ls.",
  );
}

export function accessCommandError(code: string, message: string, details?: string): CommandError {
  return { code, message, ...(details ? { details } : {}) };
}

/** What the daemon refused, in the CLI's error vocabulary: `permission_denied` → `PERMISSION_DENIED`. */
function toAccessCommandError(error: unknown): unknown {
  if (error instanceof DaemonRpcError && error.code) {
    return accessCommandError(error.code.toUpperCase(), error.userMessage);
  }
  return error;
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
    const client = await connectToDaemon({ target, instance });
    return createOnlineControl(client, async () => {
      const status = await client
        .getDaemonStatus({ includeProviders: false, timeout: ACCESS_RPC_TIMEOUT_MS })
        .catch(() => null);
      // Prefer the local instance record's listen address so a failed status call still falls back to it.
      const { directEndpoints, tailscaleEndpoint } = extractDaemonDirectEndpoints({
        listen: instance.listen ?? status?.listen ?? null,
        extraListeners: status?.extraListeners,
        tailscale: status?.tailscale,
      });
      return tailscaleEndpoint ? [...directEndpoints, tailscaleEndpoint] : directEndpoints;
    });
  }
  const client = await connectToDaemon({ target });
  const endpoint = directEndpointOfHost(target.host);
  return createOnlineControl(client, async () => (endpoint ? [endpoint] : []));
}

function plainEndpoint(hostPort: string): DirectEndpoint {
  return { hostPort, useTls: false };
}

// A direct invite link carries a host, a port and whether TLS is used. An address that also has
// a path, such as one behind a reverse proxy, cannot be written that way, so it gets no link.
function directEndpointOfHost(host: string): DirectEndpoint | null {
  const parsed = parseHostTarget(host);
  if (parsed.kind !== "socket" || parsed.offer || parsed.socketPath) {
    return null;
  }
  const url = new URL(parsed.url);
  if (url.pathname !== "/ws") {
    return null;
  }
  const useTls = url.protocol === "wss:";
  // `hostname` keeps the brackets of an IPv6 address.
  return { hostPort: `${url.hostname}:${url.port || (useTls ? "443" : "80")}`, useTls };
}

function createOnlineControl(
  client: DaemonClientCore,
  getDirectEndpoints: AccessControl["getDirectEndpoints"],
): AccessControl {
  return {
    offline: false,
    getStatus: () =>
      translateErrors(async () => {
        const status = await client.getAccessStatus();
        const serverInfo = client.getLastServerInfoMessage();
        return {
          policy: status.policy,
          account: status.currentAccount,
          // COMPAT(independentHostPassword): added in v0.23.0, remove gate after 2027-06-25.
          ...(serverInfo?.features?.independentHostPassword === true
            ? { independentHostPassword: { configured: serverInfo.passwordConfigured === true } }
            : {}),
        };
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
    getDirectEndpoints,
    close: () => client.close().catch(() => undefined),
  };
}

async function openOfflineControl(home: string): Promise<AccessControl> {
  // Loaded only here: the database and crypto behind it are not needed to talk to a running daemon.
  const { openOfflineAccess, isAccessError } = await import("@getpaseo/server/access-offline");
  const access = await openOfflineAccess({ paseoHome: home });
  const toCommandError = (error: unknown): unknown =>
    isAccessError(error) ? accessCommandError(error.code.toUpperCase(), error.message) : error;
  const run = async <T>(operation: () => T | Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      throw toCommandError(error);
    }
  };
  return {
    offline: true,
    getStatus: () =>
      run(() => {
        const { policy, account, passwordConfigured } = access.getStatus();
        return { policy, account, independentHostPassword: { configured: passwordConfigured } };
      }),
    setPolicy: (input) =>
      run(() => ({ policy: access.setPolicy(input).policy, disconnectedSessionCount: 0 })),
    createInvitation: (input) => run(() => access.createInvitation(input)),
    list: () => run(() => access.list()),
    revoke: (target) => run(() => access.revoke(target)),
    getRelayPairingUrl: async () => {
      const { resolveLocalPairingOffer } = await import("../daemon/pair.js");
      return (await resolveLocalPairingOffer({ paseoHome: home })).url;
    },
    getDirectEndpoints: async () => {
      // Read only to compose an invite link: a damaged config must not block recovery.
      try {
        const config = resolveConfigFromPersisted(
          home,
          readPersistedConfig(home, { defaultsIfMissing: true }),
          { env: {} },
        );
        return splitListen(config.listen).map(plainEndpoint);
      } catch {
        return [];
      }
    },
    close: async () => access.close(),
  };
}
