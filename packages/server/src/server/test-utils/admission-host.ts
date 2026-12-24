import { cp, mkdir } from "node:fs/promises";
import { request } from "node:http";
import { connect } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hashSync } from "bcryptjs";
import pino from "pino";
import { ACCESS_PERMISSION_PRESETS, type AccessPolicy } from "@getpaseo/protocol/access";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import type { DaemonAuthConfig } from "../auth.js";
import { loadConfig } from "../config.js";
import { loadOrCreateDaemonKeyPair } from "../daemon-keypair.js";
import { accessSchema } from "../access/index.js";
import { openDaemonDatabase } from "../database/index.js";
import { loadPersistedConfig, savePersistedConfig } from "../persisted-config.js";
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
export const PASSWORD_HASH = hashPassword(PASSWORD);

/** At the lowest bcrypt cost: these tests verify passwords hundreds of times. */
export function hashPassword(password: string): string {
  return hashSync(password, 4);
}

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

function passwordAuth(source: PasswordSource): DaemonAuthConfig | undefined {
  if (source === "none") return undefined;
  return { password: PASSWORD_HASH, managedByEnv: source === "PASEO_PASSWORD" };
}

export interface RunningHost extends DaemonAddress {
  homeRoot: string;
  paseoHome: string;
  /** A client on the local socket, which is always the Owner, to change the host with. */
  operator(): Promise<DaemonClient>;
  connect(route: Route, credentials?: Credentials): Promise<Connection>;
  /** Connect, report how the daemon answered, and disconnect. */
  admissionOutcome(route: Route, credentials?: Credentials): Promise<string>;
  /** GET /api/status, returning the HTTP status. */
  httpStatus(route: "socket" | "direct", bearer?: string): Promise<number>;
  /** Put a password hash in config.json and have the daemon reload it. */
  reloadConfigPassword(hash: string): Promise<void>;
  stop(): Promise<void>;
}

/** A host over a copy of a seeded home, with the devices and invitations that home holds. */
export interface SeededHost extends RunningHost {
  seed: SeededHome;
}

/** Devices signed in by invitation on a passwordless host with a stored access setting. */
export interface SeededHome {
  homeRoot: string;
  devices: {
    owner: DeviceKey;
    /** A device of a second account, "Teammate", with collaborator permissions. */
    teammate: DeviceKey;
    /** Revoked Teammate devices. Signing one in again restores it, so no two tests share one. */
    revoked: Record<Route, DeviceKey>;
    revokedForPasswordSignIn: Record<Route, DeviceKey>;
  };
  teammate: SignedIn;
  /** One unused collaborator invitation per route, because redeeming consumes it. */
  invitations: Record<Route, string>;
}

export interface SignedIn {
  accountId: string;
  credentialId: string;
}

/** The account and device a connection signed in as. Throws if the daemon did not sign it in. */
export function signedIn(connection: Connection): SignedIn {
  const { accountId, credentialId, outcome } = connection;
  if (!accountId || !credentialId) {
    throw new Error(`Expected a signed-in device, got: ${outcome}`);
  }
  return { accountId, credentialId };
}

/** The two places a password comes from when both are set, as on a Docker install. */
export interface PasswordInputs {
  configFileHash: string;
  environmentPassword: string;
}

/** Write a password hash into config.json, as an edit of the file by hand would. */
function writeConfigPassword(paseoHome: string, hash: string): void {
  const config = loadPersistedConfig(paseoHome);
  savePersistedConfig(paseoHome, {
    ...config,
    // A reload applies the whole file, so it must keep the relay on as `startHost` has it.
    daemon: { ...config.daemon, auth: { password: hash }, relay: { enabled: true } },
  });
}

// The access schema of the last build where a password held access control on.
const PASSWORD_COUPLED_ACCESS_SCHEMA = {
  ...accessSchema,
  migrations: accessSchema.migrations.slice(0, 3),
};

// Parents first, so each row's references are there when it is copied.
const ACCESS_TABLES = ["accounts", "device_credentials", "pairing_invitations", "access_policy"];

/**
 * Leaves a stopped home as that build left it: access tables built by its migrations, holding the
 * rows the home has now. Other modules' tables stay as they are.
 */
function rewindBeforePasswordPolicyAdoption(paseoHome: string): void {
  const databasePath = path.join(paseoHome, "paseo.db");
  const current = new DatabaseSync(databasePath, { enableForeignKeyConstraints: false });
  const saved = ACCESS_TABLES.map((table) => ({
    table,
    rows: current.prepare(`SELECT * FROM ${table}`).all(),
  }));
  for (const table of ACCESS_TABLES.toReversed()) current.exec(`DROP TABLE ${table}`);
  current.exec("DELETE FROM schema_versions WHERE module = 'access'");
  current.close();

  const earlier = openDaemonDatabase({
    path: databasePath,
    modules: [PASSWORD_COUPLED_ACCESS_SCHEMA],
    logger: pino({ level: "silent" }),
  });
  earlier.write((sql) => {
    // The migrations seed an Owner and a policy row; the home's own rows replace them.
    for (const table of ACCESS_TABLES.toReversed()) sql.run(`DELETE FROM ${table}`);
    for (const { table, rows } of saved) {
      const columns = sql.all<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name);
      const placeholders = columns.map(() => "?").join(", ");
      const insert = `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${placeholders})`;
      for (const row of rows) sql.run(insert, ...columns.map((column) => row[column]));
    }
  });
  earlier.close();
}

/** Owns every home and daemon a suite creates. Call `dispose` when the suite is done. */
export function createAdmissionHosts() {
  const homes: string[] = [];
  const seeds = new Map<StoredAccess, Promise<SeededHome>>();
  const running = new Set<RunningHost>();

  async function createHome(): Promise<string> {
    const homeRoot = await createTempDir("paseo-admission-", { cleanup: "manual" });
    homes.push(homeRoot);
    return homeRoot;
  }

  async function boot(homeRoot: string, auth: DaemonAuthConfig | undefined): Promise<RunningHost> {
    const host = await startHost(homeRoot, auth);
    running.add(host);
    return host;
  }

  async function stop(host: RunningHost): Promise<void> {
    if (running.delete(host)) await host.stop();
  }

  async function stopAll(): Promise<void> {
    await Promise.all([...running].map(stop));
  }

  function seed(stored: StoredAccess): Promise<SeededHome> {
    let seeded = seeds.get(stored);
    if (!seeded) {
      seeded = (async () => {
        const host = await boot(await createHome(), undefined);
        const home = await seedDevices(host, stored);
        await stop(host);
        return home;
      })();
      seeds.set(stored, seeded);
    }
    return seeded;
  }

  async function startSeeded(
    stored: StoredAccess,
    resolveAuth: (paseoHome: string) => DaemonAuthConfig | undefined,
  ): Promise<SeededHost> {
    const home = await seed(stored);
    const homeRoot = await createHome();
    const paseoHome = path.join(homeRoot, ".paseo");
    await cp(path.join(home.homeRoot, ".paseo"), paseoHome, { recursive: true });
    const host = await boot(homeRoot, resolveAuth(paseoHome));
    return Object.assign(host, { seed: home });
  }

  return {
    /** A host over a fresh copy of the home seeded with `stored`. */
    start(stored: StoredAccess, password: PasswordSource): Promise<SeededHost> {
      return startSeeded(stored, () => passwordAuth(password));
    },
    /** Like `start`, but the daemon's own config loading decides which password applies. */
    async startFromPasswordInputs(
      stored: StoredAccess,
      inputs: PasswordInputs,
    ): Promise<{ host: SeededHost; managedByEnv: boolean | undefined }> {
      let managedByEnv: boolean | undefined;
      const host = await startSeeded(stored, (paseoHome) => {
        writeConfigPassword(paseoHome, inputs.configFileHash);
        const env = { PASEO_PASSWORD: inputs.environmentPassword };
        const { auth } = loadConfig(paseoHome, { env });
        managedByEnv = auth?.managedByEnv;
        return auth;
      });
      return { host, managedByEnv };
    },
    /** A host over an empty home, as a first install or a Stable host upgraded has it. */
    async startFresh(password: PasswordSource): Promise<RunningHost> {
      return boot(await createHome(), passwordAuth(password));
    },
    /** Stop the host, then start this build over the home an earlier one would have left. */
    async upgrade(
      host: RunningHost,
      password: PasswordSource,
      beforeStart?: (paseoHome: string) => Promise<void>,
    ): Promise<RunningHost> {
      await stop(host);
      rewindBeforePasswordPolicyAdoption(host.paseoHome);
      await beforeStart?.(host.paseoHome);
      return boot(host.homeRoot, passwordAuth(password));
    },
    /** Stop the host, then start it again over what it left on disk. */
    async restart(host: RunningHost, password: PasswordSource): Promise<RunningHost> {
      await stop(host);
      return boot(host.homeRoot, passwordAuth(password));
    },
    stop,
    stopAll,
    async dispose(): Promise<void> {
      await stopAll();
      await Promise.all(homes.splice(0).map((homeRoot) => removeTempDir(homeRoot)));
    },
  };
}

async function startHost(
  homeRoot: string,
  auth: DaemonAuthConfig | undefined,
): Promise<RunningHost> {
  const relay = await startLocalRelayBridge();
  let daemon: TestPaseoDaemon | undefined;
  let address: DaemonAddress;
  const clients: Array<{ close(): unknown }> = [];

  async function connectTracked(route: Route, credentials: Credentials): Promise<Connection> {
    const connection = await connectClient(address, route, credentials);
    clients.push(connection);
    return connection;
  }

  async function stop(): Promise<void> {
    await Promise.all(clients.map((client) => client.close()));
    await daemon?.close();
    await relay.close();
  }

  try {
    const workDir = path.join(homeRoot, "work");
    await mkdir(workDir, { recursive: true });
    daemon = await createTestPaseoDaemon({
      paseoHomeRoot: homeRoot,
      workDir,
      // The home outlives the daemon so it can be restarted; `dispose` removes it.
      cleanup: false,
      auth,
      relayEnabled: true,
      relayEndpoint: `127.0.0.1:${relay.port}`,
      relayUseTls: false,
    });
    await relay.waitForServerControl();
    const { port, paseoHome, ownerEndpoint: socketPath } = daemon;
    // Without it the operator would silently use TCP, the path under test.
    if (!socketPath) throw new Error("The test daemon started without its local owner socket");
    const keyPair = await loadOrCreateDaemonKeyPair(paseoHome);
    address = {
      serverId: daemon.daemon.getServerId(),
      port,
      socketPath,
      relay: { port: relay.port, daemonPublicKeyB64: keyPair.publicKeyB64 },
    };
    let operator: Promise<DaemonClient> | undefined;

    const connectOperator = () => {
      operator ??= (async () => {
        const client = new DaemonClient({
          url: `ws://127.0.0.1:${port}/ws`,
          socketPath,
          reconnect: { enabled: false },
        });
        clients.push(client);
        await client.connect();
        return client;
      })();
      return operator;
    };

    return {
      ...address,
      homeRoot,
      paseoHome,
      operator: connectOperator,
      connect: (route, credentials = {}) => connectTracked(route, credentials),
      async admissionOutcome(route, credentials = {}) {
        const connection = await connectTracked(route, credentials);
        connection.close();
        return connection.outcome;
      },
      httpStatus(route, bearer) {
        return new Promise((resolve, reject) => {
          const req = request(
            {
              path: "/api/status",
              headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
              ...(route === "socket"
                ? { createConnection: () => connect(socketPath) }
                : { host: "127.0.0.1", port }),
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
      async reloadConfigPassword(hash) {
        writeConfigPassword(paseoHome, hash);
        await (await connectOperator()).reloadDaemonConfig();
      },
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function seedDevices(host: RunningHost, stored: StoredAccess): Promise<SeededHome> {
  const operator = await host.operator();
  const permissions = [...ACCESS_PERMISSION_PRESETS.collaborator];

  async function signInByInvitation(
    target: { existingAccount: string } | { newAccount: string },
  ): Promise<SignedIn & { key: DeviceKey }> {
    const invitation = await operator.createAccessInvitation(
      "existingAccount" in target
        ? { targetKind: "existing_account", targetAccountId: target.existingAccount }
        : {
            targetKind: "new_account",
            targetLabel: target.newAccount,
            targetPermissions: permissions,
          },
    );
    const key = createDeviceKey();
    const connection = await host.connect("direct", { key, invite: invitation.token });
    return { key, ...signedIn(connection) };
  }

  const owner = await signInByInvitation({ existingAccount: "owner" });
  const teammate = await signInByInvitation({ newAccount: "Teammate" });

  async function revokedDevices(): Promise<Record<Route, DeviceKey>> {
    const revoked = async () => {
      const device = await signInByInvitation({ existingAccount: teammate.accountId });
      await operator.revokeAccessCredential(device.credentialId);
      return device.key;
    };
    return { socket: await revoked(), direct: await revoked(), relay: await revoked() };
  }

  async function unusedInvitation(): Promise<string> {
    const created = await operator.createAccessInvitation({
      targetKind: "new_account",
      targetLabel: "Invitee",
      targetPermissions: permissions,
    });
    return created.token;
  }

  const revoked = await revokedDevices();
  const revokedForPasswordSignIn = await revokedDevices();
  const invitations = {
    socket: await unusedInvitation(),
    direct: await unusedInvitation(),
    relay: await unusedInvitation(),
  };

  if (stored !== "off") {
    await operator.setAccessPolicy(STORED_ACCESS_PATCH[stored]);
  }
  return {
    homeRoot: host.homeRoot,
    devices: { owner: owner.key, teammate: teammate.key, revoked, revokedForPasswordSignIn },
    teammate: { accountId: teammate.accountId, credentialId: teammate.credentialId },
    invitations,
  };
}
