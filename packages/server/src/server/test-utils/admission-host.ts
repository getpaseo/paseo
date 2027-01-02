import { cp, mkdir, readdir } from "node:fs/promises";
import { request } from "node:http";
import { connect } from "node:net";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { compare, hashSync } from "bcryptjs";
import { ACCESS_PERMISSION_PRESETS, type AccessPolicy } from "@getpaseo/protocol/access";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import type { DaemonAuthConfig } from "../auth.js";
import { DaemonPasswordStore } from "../auth/daemon-password-store.js";
import {
  PasswordAttemptLimiter,
  type PasswordAttemptLimiterOptions,
} from "../auth/password-attempt-limiter.js";
import { loadConfig } from "../config.js";
import { loadOrCreateDaemonKeyPair } from "../daemon-keypair.js";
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

/** A host password whose comparisons are counted, and whose attempt limit records its delays
 * instead of sleeping through them. */
export function createCountingPassword(
  password: string,
  options: {
    limiter?: PasswordAttemptLimiterOptions;
    /** Where a test holds a comparison. */
    beforeCompare?: (candidate: string) => Promise<void>;
    /** Writes a changed password, where a test acts during the write or fails it. */
    persistHash?: (hash: string | null) => Promise<void>;
  } = {},
) {
  const counted = { comparisons: 0, delays: [] as number[] };
  const passwordStore = new DaemonPasswordStore({
    initialHash: hashPassword(password),
    persistHash: options.persistHash,
    limiter: new PasswordAttemptLimiter({
      ...options.limiter,
      sleep: async (ms) => {
        counted.delays.push(ms);
      },
    }),
    comparePassword: async (candidate, hash) => {
      await options.beforeCompare?.(candidate);
      counted.comparisons += 1;
      return compare(candidate, hash);
    },
  });
  const auth: DaemonAuthConfig = {
    password: passwordStore.getPasswordHash(),
    passwordStore,
    getPasswordHash: () => passwordStore.getPasswordHash(),
    verifyPassword: (candidate, verifyOptions) => passwordStore.verify(candidate, verifyOptions),
  };
  return { auth, counted };
}

/** Plugins to load from directories, and the daemon version their manifests require. */
export interface HostPlugins {
  daemonVersion: string;
  directories: Record<string, string>;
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
  /** Put a password hash in config.json, or take it out, and have the daemon reload it. */
  reloadConfigPassword(hash: string | null): Promise<void>;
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
    revokedForKeptPassword: Record<Route, DeviceKey>;
    revokedForInvitation: Record<Route, DeviceKey>;
    /** Devices whose whole account was revoked. */
    revokedAccount: Record<Route, DeviceKey>;
  };
  teammate: SignedIn;
  /** One unused collaborator invitation per route, because redeeming consumes it. */
  invitations: Record<Route, string>;
  invitationsBesideWrongPassword: Record<Route, string>;
  invitationsForRemovedSignIn: Record<Route, string>;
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
function writeConfigPassword(paseoHome: string, hash: string | null): void {
  const config = loadPersistedConfig(paseoHome);
  savePersistedConfig(paseoHome, {
    ...config,
    daemon: { ...config.daemon, auth: hash ? { password: hash } : {} },
  });
}

/** A reload applies the whole file, so it must name the relay this start of the host runs on. */
function writeConfigRelay(paseoHome: string, port: number): void {
  const config = loadPersistedConfig(paseoHome);
  savePersistedConfig(paseoHome, {
    ...config,
    daemon: {
      ...config.daemon,
      relay: { enabled: true, endpoint: `127.0.0.1:${port}`, useTls: false },
    },
  });
}

const SQLITE_HOME_FILES = new Set(["paseo.db", "paseo.db-wal", "paseo.db-shm", "paseo.db-journal"]);
const SNAPSHOT_SQLITE_BUSY_TIMEOUT_MS = 10_000;

/**
 * Clones a stopped seed home into a cold snapshot directory.
 *
 * Copying a recently closed WAL home with recursive `cp` can race SQLite unlinking `paseo.db-wal`
 * or `paseo.db-shm` (for example while the off-thread WAL checkpointer finishes closing under load
 * on Windows) and fail with `ENOENT` on `lstat`. Skipping root SQLite files during the copy and
 * exporting `paseo.db` through SQLite's online backup API produces a self-contained snapshot with
 * all committed WAL frames and no sidecars.
 */
export async function snapshotSeededHome(source: string, destination: string): Promise<void> {
  await mkdir(destination, { recursive: true });
  for (const name of await readdir(source)) {
    if (SQLITE_HOME_FILES.has(name)) continue;
    await cp(path.join(source, name), path.join(destination, name), { recursive: true });
  }
  const database = new DatabaseSync(path.join(source, "paseo.db"), {
    readOnly: true,
    timeout: SNAPSHOT_SQLITE_BUSY_TIMEOUT_MS,
  });
  try {
    await backup(database, path.join(destination, "paseo.db"));
  } finally {
    database.close();
  }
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

  async function boot(
    homeRoot: string,
    auth: DaemonAuthConfig | undefined,
    plugins?: HostPlugins,
  ): Promise<RunningHost> {
    const host = await startHost(homeRoot, auth, plugins);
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
        let home: SeededHome;
        try {
          home = await seedDevices(host, stored);
        } finally {
          await stop(host);
        }
        const snapshotRoot = await createHome();
        await snapshotSeededHome(host.paseoHome, path.join(snapshotRoot, ".paseo"));
        return { ...home, homeRoot: snapshotRoot };
      })();
      seeds.set(stored, seeded);
      void seeded.catch(() => {
        if (seeds.get(stored) === seeded) seeds.delete(stored);
      });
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
    /** A host over an empty home. */
    async startEmpty(setup: {
      auth?: DaemonAuthConfig;
      plugins?: HostPlugins;
    }): Promise<RunningHost> {
      return boot(await createHome(), setup.auth, setup.plugins);
    },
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
    /** Stop the host, then start it again over what it left on disk. */
    async restart(host: RunningHost, password: PasswordSource): Promise<RunningHost> {
      await stop(host);
      return boot(host.homeRoot, passwordAuth(password));
    },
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
  plugins: HostPlugins | undefined,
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
      ...(plugins ? pluginOptions(plugins) : {}),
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
        writeConfigRelay(paseoHome, relay.port);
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

function pluginOptions({ daemonVersion, directories }: HostPlugins) {
  const entries = Object.entries(directories).map(([id, directory]) => [
    id,
    { source: "directory" as const, path: directory, enabled: true },
  ]);
  return { daemonVersion, pluginsEnabled: true, plugins: Object.fromEntries(entries) };
}

/** Each route gets its own: what one route's case does with it must not reach the next. */
async function perRoute<T>(create: () => Promise<T>): Promise<Record<Route, T>> {
  return { socket: await create(), direct: await create(), relay: await create() };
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

  async function revokedDevice(): Promise<DeviceKey> {
    const device = await signInByInvitation({ existingAccount: teammate.accountId });
    await operator.revokeAccessCredential(device.credentialId);
    return device.key;
  }

  async function revokedAccountDevice(): Promise<DeviceKey> {
    const device = await signInByInvitation({ newAccount: "Former teammate" });
    await operator.revokeAccessAccount(device.accountId);
    return device.key;
  }

  async function unusedInvitation(): Promise<string> {
    const created = await operator.createAccessInvitation({
      targetKind: "new_account",
      targetLabel: "Invitee",
      targetPermissions: permissions,
    });
    return created.token;
  }

  const revoked = await perRoute(revokedDevice);
  const revokedForPasswordSignIn = await perRoute(revokedDevice);
  const revokedForKeptPassword = await perRoute(revokedDevice);
  const revokedForInvitation = await perRoute(revokedDevice);
  const revokedAccount = await perRoute(revokedAccountDevice);
  const invitations = await perRoute(unusedInvitation);
  const invitationsBesideWrongPassword = await perRoute(unusedInvitation);
  const invitationsForRemovedSignIn = await perRoute(unusedInvitation);

  if (stored !== "off") {
    await operator.setAccessPolicy(STORED_ACCESS_PATCH[stored]);
  }
  return {
    homeRoot: host.homeRoot,
    devices: {
      owner: owner.key,
      teammate: teammate.key,
      revoked,
      revokedForPasswordSignIn,
      revokedForKeptPassword,
      revokedForInvitation,
      revokedAccount,
    },
    teammate: { accountId: teammate.accountId, credentialId: teammate.credentialId },
    invitations,
    invitationsBesideWrongPassword,
    invitationsForRemovedSignIn,
  };
}
