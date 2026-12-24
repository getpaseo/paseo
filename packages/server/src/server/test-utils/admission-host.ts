import { cp } from "node:fs/promises";
import { request } from "node:http";
import { connect } from "node:net";
import path from "node:path";
import { hashSync } from "bcryptjs";
import { ACCESS_PERMISSION_PRESETS, type AccessPolicy } from "@getpaseo/protocol/access";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import type { DaemonAuthConfig } from "../auth.js";
import { loadOrCreateDaemonKeyPair } from "../daemon-keypair.js";
import {
  connectClient,
  createDeviceKey,
  type Connection,
  type Credentials,
  type DaemonAddress,
  type DeviceKey,
  type Route,
} from "./admission-client.js";
import { DaemonClient } from "./daemon-client.js";
import { startLocalRelayBridge } from "./local-relay.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "./paseo-daemon.js";

export const PASSWORD = "correct-password";
// The lowest bcrypt cost: these tests verify passwords hundreds of times.
export const PASSWORD_HASH = hashSync(PASSWORD, 4);

export type StoredAccess = "off" | "relay only" | "everywhere";
export type PasswordSource = "none" | "config.json" | "PASEO_PASSWORD";

const STORED_ACCESS_PATCH: Record<
  Exclude<StoredAccess, "off">,
  Parameters<DaemonClient["setAccessPolicy"]>[0]
> = {
  "relay only": { relayRequiresAuth: true },
  everywhere: { mode: "protected" },
};

export function describePolicy(policy: AccessPolicy): StoredAccess {
  if (policy.mode === "protected") return "everywhere";
  return policy.relayRequiresAuth ? "relay only" : "off";
}

export function passwordAuth(source: PasswordSource): DaemonAuthConfig | undefined {
  if (source === "none") return undefined;
  return { password: PASSWORD_HASH, managedByEnv: source === "PASEO_PASSWORD" };
}

export interface RunningHost extends DaemonAddress {
  daemon: TestPaseoDaemon;
  /** A client on the local socket, which is always the Owner, to change the host with. */
  operator(): Promise<DaemonClient>;
  connect(route: Route, credentials?: Credentials): Promise<Connection>;
  /** GET /api/status, returning the HTTP status. */
  httpStatus(route: "socket" | "direct", bearer?: string): Promise<number>;
  stop(): Promise<void>;
}

export async function startHost(
  homeRoot: string,
  auth: DaemonAuthConfig | undefined,
): Promise<RunningHost> {
  const relay = await startLocalRelayBridge();
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot: homeRoot,
    cleanup: false,
    auth,
    relayEnabled: true,
    relayEndpoint: `127.0.0.1:${relay.port}`,
    relayUseTls: false,
  });
  await relay.waitForServerControl();
  const socketPath = daemon.ownerEndpoint!;
  const keyPair = await loadOrCreateDaemonKeyPair(daemon.paseoHome);
  const clients: Array<{ close(): unknown }> = [];
  const address: DaemonAddress = {
    serverId: daemon.daemon.getServerId(),
    port: daemon.port,
    socketPath,
    relay: { port: relay.port, daemonPublicKeyB64: keyPair.publicKeyB64 },
  };
  let operator: Promise<DaemonClient> | undefined;

  return {
    ...address,
    daemon,
    operator() {
      operator ??= (async () => {
        const client = new DaemonClient({
          url: `ws://127.0.0.1:${daemon.port}/ws`,
          socketPath,
          reconnect: { enabled: false },
        });
        clients.push(client);
        await client.connect();
        return client;
      })();
      return operator;
    },
    async connect(route, credentials = {}) {
      const connection = await connectClient(address, route, credentials);
      clients.push(connection);
      return connection;
    },
    httpStatus(route, bearer) {
      return new Promise((resolve, reject) => {
        const req = request(
          {
            path: "/api/status",
            headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
            ...(route === "socket"
              ? { createConnection: () => connect(socketPath) }
              : { host: "127.0.0.1", port: daemon.port }),
          },
          (res) => {
            res.resume();
            res.once("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.once("error", reject);
        req.end();
      });
    },
    async stop() {
      await Promise.all(clients.map((client) => client.close()));
      await daemon.close();
      await relay.close();
    },
  };
}

/** A passwordless host's home with a stored access setting and devices signed in by invitation. */
export interface SeededHome {
  homeRoot: string;
  devices: {
    owner: DeviceKey;
    /** A device of a second account, "Teammate", with collaborator permissions. */
    teammate: DeviceKey;
    /** One revoked Teammate device per route, because signing one in again restores it. */
    revoked: Record<Route, DeviceKey>;
  };
  /** One unused collaborator invitation per route, because redeeming consumes it. */
  invitations: Record<Route, string>;
}

export async function seedHome(stored: StoredAccess): Promise<SeededHome> {
  const homeRoot = await createTempDir("paseo-admission-seed-", { cleanup: "manual" });
  const host = await startHost(homeRoot, undefined);
  try {
    const operator = await host.operator();

    const signInByInvitation = async (target: { accountId?: string; label: string }) => {
      const invitation = await operator.createAccessInvitation({
        targetKind: target.accountId ? "existing_account" : "new_account",
        targetAccountId: target.accountId,
        targetLabel: target.label,
        targetPermissions: target.accountId
          ? undefined
          : [...ACCESS_PERMISSION_PRESETS.collaborator],
      });
      const key = createDeviceKey();
      const connection = await host.connect("direct", { key, invite: invitation.token });
      return { key, connection };
    };
    const invite = async () => {
      const invitation = await operator.createAccessInvitation({
        targetKind: "new_account",
        targetLabel: "Invitee",
        targetPermissions: [...ACCESS_PERMISSION_PRESETS.collaborator],
      });
      return invitation.token;
    };

    const owner = await signInByInvitation({ accountId: "owner", label: "Owner" });
    const teammate = await signInByInvitation({ label: "Teammate" });
    const revokedDevice = async () => {
      const device = await signInByInvitation({
        accountId: teammate.connection.accountId!,
        label: "Teammate",
      });
      await operator.revokeAccessCredential(device.connection.credentialId!);
      return device.key;
    };
    const revoked = {
      socket: await revokedDevice(),
      direct: await revokedDevice(),
      relay: await revokedDevice(),
    };
    const invitations = { socket: await invite(), direct: await invite(), relay: await invite() };

    if (stored !== "off") {
      await operator.setAccessPolicy(STORED_ACCESS_PATCH[stored]);
    }
    return {
      homeRoot,
      devices: { owner: owner.key, teammate: teammate.key, revoked },
      invitations,
    };
  } finally {
    await host.stop();
  }
}

/** Copy a seeded home, so that what one test's daemon writes is not seen by the next. */
export async function copyHome(seed: SeededHome): Promise<string> {
  const homeRoot = await createTempDir("paseo-admission-home-", { cleanup: "manual" });
  await cp(path.join(seed.homeRoot, ".paseo"), path.join(homeRoot, ".paseo"), {
    recursive: true,
  });
  return homeRoot;
}

export async function removeHome(homeRoot: string): Promise<void> {
  await removeTempDir(homeRoot);
}

/**
 * What the host has stored, read back by restarting it without its password: a configured password
 * overrides the reported setting, so the stored one only shows once the password is gone.
 */
export async function readStoredAccess(homeRoot: string): Promise<StoredAccess> {
  const host = await startHost(homeRoot, undefined);
  try {
    const operator = await host.operator();
    const { policy } = await operator.getAccessStatus();
    return describePolicy(policy);
  } finally {
    await host.stop();
  }
}
