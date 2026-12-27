/**
 * Which key this device presents to which host, against a real daemon: its own SQLite, its relay
 * admission, and the app's real host runtime and storage.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  createMemoryDeviceKeyStore,
  generateDeviceKeypair,
  serializeDeviceKeypairJson,
} from "@getpaseo/client";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { DaemonClient, type DaemonClientConfig } from "@getpaseo/client/internal/daemon-client";
import { startDaemonBridge } from "../../../server/src/server/test-utils/daemon-bridge";
import type { DaemonProcessOptions } from "../../../server/src/server/test-utils/daemon-process-contract";
import {
  startHeldDaemonBridge,
  type HeldFrame,
} from "../../../server/src/server/test-utils/held-daemon-bridge";
import { startLegacyDaemonBridge } from "../../../server/src/server/test-utils/legacy-daemon-bridge";
import { startLocalRelayBridge } from "../../../server/src/server/test-utils/local-relay";
import { HostRuntimeStore } from "@/runtime/host-runtime";
import { startDaemonProcess } from "@/test-utils/daemon-process";
import type { ReplicaRowStore } from "@/runtime/replica-cache/row-store";
import { useSessionStore } from "@/stores/session-store";
import { defaultHostAppearance } from "@/hosts/appearance";
import { readHostRegistry, writeHostRegistry, type HostConnection } from "@/types/host-connection";
import {
  connectToDaemon,
  defaultDaemonConnectionDependencies,
  getConnectionHelloRejection,
} from "@/utils/test-daemon-connection";
import {
  createAppDeviceKeyStore,
  type AppDeviceKeyStore,
  type DeviceKeyStorage,
} from "./device-key-store";
import { changeDaemonPassword } from "./daemon-password-form-model";

const REGISTRY_KEY = "@paseo:daemon-registry";
const LEGACY_KEY = "@paseo:device-keypair-v1";
const HOST_KEY_PREFIX = "@paseo:host-device-keypair-v1:";
const TIMEOUT_MS = 120_000;
/** Everything a test started, closed newest first. */
const cleanups: (() => unknown)[] = [];

beforeEach(async () => {
  await AsyncStorage.clear();
  // Boot loads saved hosts without also dialing the developer's own localhost daemon.
  await AsyncStorage.setItem("@paseo:e2e", "1");
});

afterEach(async () => {
  const failures: unknown[] = [];
  // One that fails must not leave the rest running into the next test.
  for (const cleanup of cleanups.splice(0).toReversed()) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "Teardown failed");
});

const noReplica: ReplicaRowStore = {
  open: async () => {},
  read: async () => [],
  readIndex: async () => [],
  apply: async () => {},
  deleteHost: async () => {},
  renameHost: async () => {},
  clear: async () => {},
};

/** One launch of the app over whatever is in storage, holding nothing from an earlier launch. */
async function launchApp(
  deviceKeys: AppDeviceKeyStore = createAppDeviceKeyStore({ storage: AsyncStorage }),
): Promise<HostRuntimeStore> {
  const app = new HostRuntimeStore({
    deviceKeys,
    replicaRowStore: noReplica,
    revokePushNotifications: async () => {},
  });
  cleanups.push(() => quit(app));
  await app.boot();
  return app;
}

function quit(app: HostRuntimeStore): void {
  app.syncHosts([]);
  app.dispose();
}

async function bootDaemon(options?: DaemonProcessOptions) {
  const { daemon, close } = await startDaemonProcess(options);
  cleanups.push(close);
  return daemon;
}

async function connectClient(
  port: number,
  config: Pick<
    DaemonClientConfig,
    "deviceKeyStore" | "serverId" | "clientId" | "invite" | "password"
  >,
): Promise<DaemonClient> {
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${port}/ws`,
    reconnect: { enabled: false },
    ...config,
  });
  cleanups.push(() => client.close());
  await client.connect();
  return client;
}

function relayConnection(
  relayPort: number,
  daemon: { daemonPublicKeyB64: string },
): HostConnection {
  return {
    id: `relay:127.0.0.1:${relayPort}`,
    type: "relay",
    relayEndpoint: `127.0.0.1:${relayPort}`,
    useTls: false,
    daemonPublicKeyB64: daemon.daemonPublicKeyB64,
  };
}

/** Leaves a saved host with this one way in, for the next launch. */
async function keepOnlyConnection(serverId: string, connection: HostConnection): Promise<void> {
  const { hosts, unreadable } = await savedRegistry();
  const host = hosts.find((entry) => entry.serverId === serverId)!;
  host.connections = [connection];
  host.preferredConnectionId = connection.id;
  await AsyncStorage.setItem(REGISTRY_KEY, JSON.stringify(writeHostRegistry(hosts, unreadable)));
}

async function saveHost(serverId: string, connections: HostConnection[]): Promise<void> {
  const now = new Date().toISOString();
  const registry = writeHostRegistry(
    [
      {
        serverId,
        label: serverId,
        appearance: defaultHostAppearance(),
        lifecycle: {},
        connections,
        preferredConnectionId: connections[0]!.id,
        createdAt: now,
        updatedAt: now,
      },
    ],
    { hosts: [], connectionsByServerId: new Map() },
  );
  await AsyncStorage.setItem(REGISTRY_KEY, JSON.stringify(registry));
}

function directConnection(endpoint: string): HostConnection {
  return { id: `direct:${endpoint}`, type: "directTcp", endpoint, useTls: false };
}

async function onlineClient(app: HostRuntimeStore, serverId: string): Promise<DaemonClient> {
  await vi.waitFor(
    () => {
      expect(app.getSnapshot(serverId)?.connectionStatus).toBe("online");
      expect(app.getClient(serverId)?.isConnected).toBe(true);
    },
    { timeout: 20_000 },
  );
  return app.getClient(serverId)!;
}

/** What the next launch of the app would read, bypassing this launch's memory. */
function persistedPublicKey(serverId: string): Promise<string | null> {
  return createAppDeviceKeyStore({ storage: AsyncStorage }).peekPublicKeyB64(serverId);
}

async function ownerDeviceKeys(client: DaemonClient): Promise<string[]> {
  const directory = await client.listAccessAccounts();
  const owner = directory.accounts.find((account) => account.id === "owner");
  return (owner?.credentials ?? []).flatMap((credential) =>
    credential.publicKeyB64 ? [credential.publicKeyB64] : [],
  );
}

async function deviceCredentials(client: DaemonClient) {
  const directory = await client.listAccessAccounts();
  return directory.accounts.flatMap((account) => account.credentials ?? []);
}

async function activeKeys(client: DaemonClient): Promise<string[]> {
  const credentials = await deviceCredentials(client);
  return credentials.flatMap((credential) =>
    credential.revokedAt ? [] : [credential.publicKeyB64],
  );
}

async function credentialIdOf(
  client: DaemonClient,
  publicKeyB64: string | null,
): Promise<string | undefined> {
  const credentials = await deviceCredentials(client);
  return credentials.find((credential) => credential.publicKeyB64 === publicKeyB64)?.id;
}

async function rejectionReason(connecting: Promise<unknown>): Promise<string | undefined> {
  try {
    await connecting;
  } catch (error) {
    return getConnectionHelloRejection(error)?.reason;
  }
  return undefined;
}

async function savedRegistry() {
  return readHostRegistry(JSON.parse((await AsyncStorage.getItem(REGISTRY_KEY)) ?? "[]"));
}

async function persistedPassword(serverId: string): Promise<string | undefined> {
  const { hosts } = await savedRegistry();
  return hosts.find((host) => host.serverId === serverId)?.password;
}

/** Waits for the registry write, so the next launch of the app would read `password`. */
async function expectSavedPassword(serverId: string, password: string | undefined): Promise<void> {
  await vi.waitFor(async () => expect(await persistedPassword(serverId)).toBe(password));
}

/** Saves a password without signing in with it, as an earlier launch would have left it. */
async function seedSavedPassword(serverId: string, password: string): Promise<void> {
  const { hosts, unreadable } = await savedRegistry();
  Object.assign(hosts.find((host) => host.serverId === serverId)!, { password });
  await AsyncStorage.setItem(REGISTRY_KEY, JSON.stringify(writeHostRegistry(hosts, unreadable)));
}

/** The password sheet's submit. */
async function changePasswordFromSheet(
  app: HostRuntimeStore,
  serverId: string,
  input: { password: string | null; currentPassword?: string },
): Promise<void> {
  const client = await onlineClient(app, serverId);
  await changeDaemonPassword({
    client,
    payload: input,
    connections: app.getHosts().find((host) => host.serverId === serverId)!.connections,
    savedPassword: app.getHosts().find((host) => host.serverId === serverId)!.password,
    saveHostPassword: (password) => app.setHostPassword(serverId, password),
  });
}

async function bootPasswordDaemon(password: string) {
  return (await bootAdministeredPasswordDaemon(password)).daemon;
}

/** The admin is the Owner device that set the password. */
async function bootAdministeredPasswordDaemon(password: string) {
  const daemon = await bootDaemon();
  const admin = await connectClient(daemon.port, {
    clientId: "cid_admin",
    deviceKeyStore: createMemoryDeviceKeyStore(),
  });
  await admin.setDaemonPassword({ password });
  return { daemon, admin };
}

async function signInWithPassword(
  app: HostRuntimeStore,
  serverId: string,
  password: string,
): Promise<DaemonClient> {
  await vi.waitFor(() => expect(app.getSnapshot(serverId)?.helloRejection).toBeTruthy(), {
    timeout: 20_000,
  });
  expect(await app.submitHostPassword(serverId, password)).toEqual({ status: "online" });
  return onlineClient(app, serverId);
}

/** Every status this connection goes through from now on. */
function statusesOf(client: DaemonClient): string[] {
  const statuses: string[] = [];
  cleanups.push(client.subscribeConnectionStatus((state) => statuses.push(state.status)));
  return statuses;
}

function currentAccountId(client: DaemonClient): string | undefined {
  return client.getLastServerInfoMessage()?.currentAccount?.id;
}

/** An app signed in as Owner to a protected daemon, and an unused invitation to a demo account. */
async function enrollOwnerBeforeDemoInvite(storage: DeviceKeyStorage = AsyncStorage) {
  const daemon = await bootDaemon();
  const admin = await connectClient(daemon.port, {
    clientId: "cid_admin",
    deviceKeyStore: createMemoryDeviceKeyStore(),
  });
  await admin.setAccessPolicy({ mode: "protected" });
  const ownerInvitation = await admin.createAccessInvitation({
    targetKind: "existing_account",
    targetAccountId: "owner",
  });
  const app = await launchApp(createAppDeviceKeyStore({ storage }));
  await app.probeAndUpsertDirectConnection({
    endpoint: daemon.endpoint,
    invite: ownerInvitation.token,
  });
  const asOwner = await onlineClient(app, daemon.serverId);
  const ownerKey = await persistedPublicKey(daemon.serverId);
  const demoInvitation = await admin.createAccessInvitation({
    targetKind: "new_account",
    targetLabel: "demo",
    targetPermissions: ["daemon.read", "workspace.read"],
  });
  return { daemon, admin, app, asOwner, ownerKey, demoInvitation };
}

describe("per-host device credentials", () => {
  it(
    "keeps a key for an open host, so turning access control on does not lock this device out",
    async () => {
      const daemon = await bootDaemon();
      const app = await launchApp();
      await app.probeAndUpsertDirectConnection({ endpoint: daemon.endpoint });
      const client = await onlineClient(app, daemon.serverId);

      await client.setAccessPolicy({ mode: "protected" });

      const persisted = await persistedPublicKey(daemon.serverId);
      expect(await ownerDeviceKeys(client)).toEqual([persisted]);
      expect(await persistedPublicKey("srv_never_seen")).toBeNull();

      const relaunched = await connectClient(daemon.port, {
        clientId: "cid_next_launch",
        serverId: daemon.serverId,
        deviceKeyStore: createAppDeviceKeyStore({ storage: AsyncStorage }),
      });
      expect(relaunched.getLastServerInfoMessage()?.currentAccount?.id).toBe("owner");
    },
    TIMEOUT_MS,
  );

  it(
    "keeps the key when the relay refuses it while the direct connection admits it",
    async () => {
      const relay = await startLocalRelayBridge();
      cleanups.push(() => relay.close());
      const daemon = await bootDaemon({
        relayEnabled: true,
        relayEndpoint: `127.0.0.1:${relay.port}`,
        relayUseTls: false,
      });
      await relay.waitForServerControl();
      const admin = await connectClient(daemon.port, {
        clientId: "cid_admin",
        deviceKeyStore: createMemoryDeviceKeyStore(),
      });
      await admin.setAccessPolicy({ relayRequiresAuth: true });
      const direct = directConnection(daemon.endpoint);
      const relayed = relayConnection(relay.port, daemon);
      await saveHost(daemon.serverId, [direct, relayed]);

      const keys = createAppDeviceKeyStore({ storage: AsyncStorage });
      const app = await launchApp(keys);
      /** A probe of its own, holding the same keys as the running app. */
      const probeRelay = () =>
        connectToDaemon(
          relayed,
          { serverId: daemon.serverId },
          { ...defaultDaemonConnectionDependencies, getDeviceKeyStore: () => keys },
        );
      const client = await onlineClient(app, daemon.serverId);
      await vi.waitFor(
        () =>
          expect(
            app.getSnapshot(daemon.serverId)?.probeByConnectionId.get(relayed.id)?.status,
          ).toBe("unavailable"),
        { timeout: 20_000 },
      );
      const admitted = await persistedPublicKey(daemon.serverId);
      expect(admitted).not.toBeNull();
      expect(await rejectionReason(probeRelay())).toBe("auth_required");
      expect(await persistedPublicKey(daemon.serverId)).toBe(admitted);
      expect(await persistedPublicKey("srv_never_seen")).toBeNull();

      await client.setAccessPolicy({ mode: "protected" });

      expect(await ownerDeviceKeys(client)).toContain(admitted);
      const overRelay = await probeRelay();
      cleanups.push(() => overRelay.client.close());
      expect(overRelay.client.getLastServerInfoMessage()?.currentAccount?.id).toBe("owner");
    },
    TIMEOUT_MS,
  );

  it(
    "reaches a saved protected host again from a bare host:port",
    async () => {
      const daemon = await bootDaemon();
      const app = await launchApp();
      await app.probeAndUpsertDirectConnection({ endpoint: daemon.endpoint });
      const client = await onlineClient(app, daemon.serverId);
      await client.setAccessPolicy({ mode: "protected" });
      const enrolled = await persistedPublicKey(daemon.serverId);

      const readded = await app.probeAndUpsertDirectConnection({ endpoint: daemon.endpoint });

      expect(readded.serverId).toBe(daemon.serverId);
      expect(await persistedPublicKey(daemon.serverId)).toBe(enrolled);
      expect(await ownerDeviceKeys(await onlineClient(app, daemon.serverId))).toEqual([enrolled]);
    },
    TIMEOUT_MS,
  );

  it(
    "signs in as the invited account at once, and revokes each credential it stops using",
    async () => {
      const { daemon, admin, app, ownerKey, demoInvitation } = await enrollOwnerBeforeDemoInvite();
      expect(await activeKeys(admin)).toContain(ownerKey);

      await app.probeAndUpsertDirectConnection({
        endpoint: daemon.endpoint,
        invite: demoInvitation.token,
      });

      const signedIn = () => useSessionStore.getState().sessions[daemon.serverId]?.serverInfo;
      await vi.waitFor(() => expect(signedIn()?.currentAccount?.label).toBe("demo"), {
        timeout: 20_000,
      });
      const demoKey = await persistedPublicKey(daemon.serverId);
      expect(demoKey).not.toBe(ownerKey);
      expect(signedIn()?.currentCredentialId).toBe(await credentialIdOf(admin, demoKey));
      await vi.waitFor(async () => expect(await activeKeys(admin)).not.toContain(ownerKey), {
        timeout: 20_000,
      });
      expect(await activeKeys(admin)).toContain(demoKey);

      await app.removeHost(daemon.serverId);

      expect(await activeKeys(admin)).not.toContain(demoKey);
      expect(await persistedPublicKey(daemon.serverId)).toBeNull();
    },
    TIMEOUT_MS,
  );

  it(
    "leaves the replaced credential working when the new key never reaches storage",
    async () => {
      let storageFull = false;
      const { daemon, admin, app, asOwner, ownerKey, demoInvitation } =
        await enrollOwnerBeforeDemoInvite({
          getItem: (key) => AsyncStorage.getItem(key),
          removeItem: (key) => AsyncStorage.removeItem(key),
          setItem: async (key, value) => {
            if (storageFull && key.startsWith(HOST_KEY_PREFIX)) throw new Error("disk full");
            await AsyncStorage.setItem(key, value);
          },
        });
      storageFull = true;

      await app.probeAndUpsertDirectConnection({
        endpoint: daemon.endpoint,
        invite: demoInvitation.token,
      });
      // The app closes the connection it replaced only after it is done with its credential.
      await vi.waitFor(() => expect(asOwner.getConnectionState().status).toBe("disposed"), {
        timeout: 20_000,
      });
      quit(app);

      const relaunched = await launchApp();
      const client = await onlineClient(relaunched, daemon.serverId);
      expect(client.getLastServerInfoMessage()?.currentAccount?.id).toBe("owner");
      expect(await activeKeys(admin)).toContain(ownerKey);
    },
    TIMEOUT_MS,
  );

  it(
    "keeps a redeemed invitation usable when the first write of its key fails",
    async () => {
      const daemon = await bootDaemon();
      const admin = await connectClient(daemon.port, {
        clientId: "cid_admin",
        deviceKeyStore: createMemoryDeviceKeyStore(),
      });
      await admin.setAccessPolicy({ mode: "protected" });
      const invitation = await admin.createAccessInvitation({
        targetKind: "new_account",
        targetLabel: "Alice",
        targetPermissions: ["daemon.read", "workspace.read"],
      });
      let rejectedWrites = 0;
      const failingOnce: DeviceKeyStorage = {
        getItem: (key) => AsyncStorage.getItem(key),
        removeItem: (key) => AsyncStorage.removeItem(key),
        setItem: async (key, value) => {
          if (key.startsWith(HOST_KEY_PREFIX) && rejectedWrites === 0) {
            rejectedWrites += 1;
            throw new Error("disk full");
          }
          await AsyncStorage.setItem(key, value);
        },
      };
      const app = await launchApp(createAppDeviceKeyStore({ storage: failingOnce }));

      await app.probeAndUpsertDirectConnection({
        endpoint: daemon.endpoint,
        invite: invitation.token,
      });
      await vi.waitFor(() => expect(rejectedWrites).toBe(1));
      await app.probeAndUpsertDirectConnection({ endpoint: daemon.endpoint });

      const client = await onlineClient(app, daemon.serverId);
      expect(client.getLastServerInfoMessage()?.currentAccount?.label).toBe("Alice");
      await vi.waitFor(async () =>
        expect(await persistedPublicKey(daemon.serverId)).not.toBeNull(),
      );
    },
    TIMEOUT_MS,
  );

  it(
    "moves the old shared key onto saved hosts once, and forgets it when a host is removed",
    async () => {
      const daemon = await bootDaemon();
      const legacy = generateDeviceKeypair();
      const enrollingClient = await connectClient(daemon.port, {
        clientId: "cid_old_build",
        deviceKeyStore: createMemoryDeviceKeyStore(legacy),
      });
      await enrollingClient.setAccessPolicy({ mode: "protected" });
      await enrollingClient.close();
      await AsyncStorage.setItem(LEGACY_KEY, serializeDeviceKeypairJson(legacy));
      await saveHost(daemon.serverId, [directConnection(daemon.endpoint)]);

      const app = await launchApp();
      await onlineClient(app, daemon.serverId);
      expect(await persistedPublicKey(daemon.serverId)).toBe(legacy.publicKeyB64);
      expect(await persistedPublicKey("srv_never_seen")).toBeNull();

      await app.removeHost(daemon.serverId);
      expect(await persistedPublicKey(daemon.serverId)).toBeNull();
      expect(
        await rejectionReason(app.probeAndUpsertDirectConnection({ endpoint: daemon.endpoint })),
      ).toBe("auth_required");

      // The next launch must not copy the old key back.
      quit(app);
      await saveHost(daemon.serverId, [directConnection(daemon.endpoint)]);
      const relaunched = await launchApp();
      await vi.waitFor(
        () =>
          expect(relaunched.getSnapshot(daemon.serverId)?.helloRejection?.reason).toBe(
            "auth_required",
          ),
        { timeout: 20_000 },
      );
      expect(await persistedPublicKey(daemon.serverId)).toBeNull();
    },
    TIMEOUT_MS,
  );
});

describe("the daemon password as an Owner login", () => {
  it(
    "keeps every enrolled device connected when the password is set and then changed",
    async () => {
      const { daemon, admin, app, demoInvitation } = await enrollOwnerBeforeDemoInvite();
      const ownerInvitation = await admin.createAccessInvitation({
        targetKind: "existing_account",
        targetAccountId: "owner",
      });
      const collaboratorKeys = createMemoryDeviceKeyStore();
      const secondDeviceKeys = createMemoryDeviceKeyStore();
      const collaborator = await connectClient(daemon.port, {
        clientId: "cid_collaborator",
        deviceKeyStore: collaboratorKeys,
        invite: demoInvitation.token,
      });
      const secondDevice = await connectClient(daemon.port, {
        clientId: "cid_second_device",
        deviceKeyStore: secondDeviceKeys,
        invite: ownerInvitation.token,
      });
      const collaboratorStatuses = statusesOf(collaborator);
      const secondDeviceStatuses = statusesOf(secondDevice);

      await changePasswordFromSheet(app, daemon.serverId, { password: "first" });
      await expectSavedPassword(daemon.serverId, "first");
      await changePasswordFromSheet(app, daemon.serverId, {
        password: "second",
        currentPassword: "first",
      });
      await expectSavedPassword(daemon.serverId, "second");
      await collaborator.ping();
      await secondDevice.ping();

      expect(new Set(collaboratorStatuses)).toEqual(new Set(["connected"]));
      expect(new Set(secondDeviceStatuses)).toEqual(new Set(["connected"]));

      await collaborator.close();
      await secondDevice.close();
      const collaboratorAgain = await connectClient(daemon.port, {
        clientId: "cid_collaborator",
        deviceKeyStore: collaboratorKeys,
      });
      const secondDeviceAgain = await connectClient(daemon.port, {
        clientId: "cid_second_device",
        deviceKeyStore: secondDeviceKeys,
      });
      expect(collaboratorAgain.getLastServerInfoMessage()?.currentAccount?.label).toBe("demo");
      expect(currentAccountId(secondDeviceAgain)).toBe("owner");
      quit(app);
      const relaunched = await launchApp();
      expect(currentAccountId(await onlineClient(relaunched, daemon.serverId))).toBe("owner");
    },
    TIMEOUT_MS,
  );

  it(
    "keeps an enrolled device's key when it adds the host again while the host is open",
    async () => {
      const { daemon, admin, app, ownerKey } = await enrollOwnerBeforeDemoInvite();
      await admin.setAccessPolicy({ mode: "open" });

      await app.probeAndUpsertDirectConnection({ endpoint: daemon.endpoint, password: "typed" });

      expect(await persistedPublicKey(daemon.serverId)).toBe(ownerKey);
      await admin.setAccessPolicy({ mode: "protected" });
      quit(app);
      const relaunched = await launchApp();
      expect(currentAccountId(await onlineClient(relaunched, daemon.serverId))).toBe("owner");
    },
    TIMEOUT_MS,
  );

  it(
    "lets a signed-out device back in from its saved password, storing nothing, until the password changes",
    async () => {
      const { daemon, admin, app, ownerKey } = await enrollOwnerBeforeDemoInvite();
      await admin.setDaemonPassword({ password: "first" });
      quit(app);
      await seedSavedPassword(daemon.serverId, "first");
      await admin.revokeAccessCredential((await credentialIdOf(admin, ownerKey))!);

      const relaunched = await launchApp();

      const client = await onlineClient(relaunched, daemon.serverId);
      expect(currentAccountId(client)).toBe("owner");
      expect(client.getLastServerInfoMessage()?.currentCredentialId).toBeNull();
      expect(await activeKeys(admin)).not.toContain(ownerKey);
      quit(relaunched);

      await admin.setDaemonPassword({ password: "second", currentPassword: "first" });
      const afterChange = await launchApp();
      await vi.waitFor(
        () =>
          expect(afterChange.getSnapshot(daemon.serverId)?.helloRejection?.reason).toBe(
            "incorrect_password",
          ),
        { timeout: 20_000 },
      );
    },
    TIMEOUT_MS,
  );

  it.each([
    [
      "signs in with the password",
      async (app: HostRuntimeStore, daemon: { serverId: string }, password: string) => {
        expect(await app.submitHostPassword(daemon.serverId, password)).toEqual({
          status: "online",
        });
      },
    ],
    [
      "adds the host again with the password",
      async (app: HostRuntimeStore, daemon: { endpoint: string }, password: string) => {
        await app.probeAndUpsertDirectConnection({ endpoint: daemon.endpoint, password });
      },
    ],
  ])(
    "keeps an invited device on its account and key when it %s",
    async (_door, enterPassword) => {
      const { daemon, admin, app, demoInvitation } = await enrollOwnerBeforeDemoInvite();
      await admin.setDaemonPassword({ password: "first" });
      await app.probeAndUpsertDirectConnection({
        endpoint: daemon.endpoint,
        invite: demoInvitation.token,
      });
      await vi.waitFor(
        () =>
          expect(
            app.getClient(daemon.serverId)?.getLastServerInfoMessage()?.currentAccount?.label,
          ).toBe("demo"),
        { timeout: 20_000 },
      );
      const demoKey = await persistedPublicKey(daemon.serverId);

      await enterPassword(app, daemon, "first");

      // Admitted by its saved sign-in, so the host never verified the password and nothing overwrites it.
      await expectSavedPassword(daemon.serverId, undefined);
      const client = await onlineClient(app, daemon.serverId);
      expect(client.getLastServerInfoMessage()?.currentAccount?.label).toBe("demo");
      expect(await persistedPublicKey(daemon.serverId)).toBe(demoKey);
      expect(await activeKeys(admin)).toContain(demoKey);

      const statuses = statusesOf(client);
      await admin.setDaemonPassword({ password: "second", currentPassword: "first" });
      await client.ping();
      expect(new Set(statuses)).toEqual(new Set(["connected"]));
      quit(app);
      const relaunched = await launchApp();
      const again = await onlineClient(relaunched, daemon.serverId);
      expect(again.getLastServerInfoMessage()?.currentAccount?.label).toBe("demo");
    },
    TIMEOUT_MS,
  );

  it(
    "keeps a working saved password when a stale relay link carries an old password for a registered device",
    async () => {
      const relay = await startLocalRelayBridge();
      cleanups.push(() => relay.close());
      const daemon = await bootDaemon({
        relayEnabled: true,
        relayEndpoint: `127.0.0.1:${relay.port}`,
        relayUseTls: false,
      });
      await relay.waitForServerControl();
      const admin = await connectClient(daemon.port, {
        clientId: "cid_admin",
        deviceKeyStore: createMemoryDeviceKeyStore(),
      });
      await admin.setDaemonPassword({ password: "working-password" });
      const ownerInvitation = await admin.createAccessInvitation({
        targetKind: "existing_account",
        targetAccountId: "owner",
      });
      const app = await launchApp();
      await app.probeAndUpsertDirectConnection({
        endpoint: daemon.endpoint,
        password: "working-password",
      });
      await app.probeAndUpsertDirectConnection({
        endpoint: daemon.endpoint,
        invite: ownerInvitation.token,
      });
      const savedKey = await persistedPublicKey(daemon.serverId);
      await expectSavedPassword(daemon.serverId, "working-password");

      // Open a stale relay link with an outdated password and no invite; saved sign-in admits it,
      // so the unverified link password must not overwrite the working saved copy.
      const unsubscribeConfirmation = app.subscribeHostConfirmation(() => {
        const pending = app.getPendingHostConfirmation();
        if (pending) app.answerHostConfirmation(pending.id, true);
      });
      cleanups.push(unsubscribeConfirmation);
      const staleRelayLink = `relay://127.0.0.1:${relay.port}/${daemon.serverId}?key=${encodeURIComponent(daemon.daemonPublicKeyB64)}&ssl=false&password=stale-old-password`;
      await expect(app.beginLinkPairing().submitExternal(staleRelayLink)).resolves.toMatchObject({
        status: "connected",
        serverId: daemon.serverId,
      });

      await expectSavedPassword(daemon.serverId, "working-password");
      quit(app);

      // Once the saved sign-in is revoked, the surviving working password still lets this device in.
      await admin.revokeAccessCredential((await credentialIdOf(admin, savedKey))!);
      const relaunched = await launchApp();
      const client = await onlineClient(relaunched, daemon.serverId);
      expect(currentAccountId(client)).toBe("owner");
      expect(client.getLastServerInfoMessage()?.currentCredentialId).toBeNull();
    },
    TIMEOUT_MS,
  );

  it(
    "keeps saving the password for a host from before accounts",
    async () => {
      const daemon = await bootPasswordDaemon("first");
      const bridge = await startLegacyDaemonBridge(daemon.port);
      cleanups.push(bridge.close);
      await saveHost(daemon.serverId, [directConnection(bridge.endpoint)]);
      const app = await launchApp();

      await signInWithPassword(app, daemon.serverId, "first");
      await vi.waitFor(async () => expect(await persistedPassword(daemon.serverId)).toBe("first"));
      await changePasswordFromSheet(app, daemon.serverId, {
        password: "second",
        currentPassword: "first",
      });

      await vi.waitFor(async () => expect(await persistedPassword(daemon.serverId)).toBe("second"));
      quit(app);
      const relaunched = await launchApp();
      await onlineClient(relaunched, daemon.serverId);
    },
    TIMEOUT_MS,
  );

  it(
    "sets, replaces and clears the saved password as it is changed from this device",
    async () => {
      const daemon = await bootDaemon();
      const app = await launchApp();
      await app.probeAndUpsertDirectConnection({ endpoint: daemon.endpoint });
      await onlineClient(app, daemon.serverId);

      await changePasswordFromSheet(app, daemon.serverId, { password: "first" });
      await expectSavedPassword(daemon.serverId, "first");

      await changePasswordFromSheet(app, daemon.serverId, {
        password: "second",
        currentPassword: "first",
      });
      await expectSavedPassword(daemon.serverId, "second");

      await changePasswordFromSheet(app, daemon.serverId, {
        password: null,
        currentPassword: "second",
      });
      await expectSavedPassword(daemon.serverId, undefined);
      quit(app);
      await onlineClient(await launchApp(), daemon.serverId);
    },
    TIMEOUT_MS,
  );

  it(
    "keeps the admitted connection when this device sets, changes or removes the password, and sends the new one from the next one",
    async () => {
      const daemon = await bootDaemon();
      const sentAuth: unknown[] = [];
      const bridge = await startDaemonBridge(daemon.port, () => ({
        toDaemon: (frame) => {
          const message = JSON.parse(frame);
          if (message.type === "hello") sentAuth.push(message.auth);
          return frame;
        },
      }));
      cleanups.push(bridge.close);
      await saveHost(daemon.serverId, [directConnection(bridge.endpoint)]);
      const app = await launchApp();
      const client = await onlineClient(app, daemon.serverId);

      /** Changes the password, then cuts the connection with `reconnect` and waits to be back. */
      async function changeThenReconnect(
        change: { password: string | null; currentPassword?: string },
        reconnect: () => unknown,
      ): Promise<void> {
        sentAuth.length = 0;
        await changePasswordFromSheet(app, daemon.serverId, change);
        const statuses = statusesOf(client);
        await reconnect();
        await vi.waitFor(() => expect(statuses).toContain("disconnected"), { timeout: 20_000 });
        expect(await onlineClient(app, daemon.serverId)).toBe(client);
        // One first message: the reconnect. Saving the password opened no connection of its own.
        expect(sentAuth).toEqual([
          change.password ? { kind: "password", password: change.password } : undefined,
        ]);
      }

      await changeThenReconnect({ password: "first" }, () => bridge.disconnect());
      const key = await persistedPublicKey(daemon.serverId);
      // No sign-in is saved for this device: only the password gets it back in, and the old one
      // would not.
      await changeThenReconnect({ password: "second", currentPassword: "first" }, () =>
        bridge.disconnect(),
      );
      expect(currentAccountId(client)).toBe("owner");
      expect(client.getLastServerInfoMessage()?.currentCredentialId).toBeNull();
      expect(await activeKeys(client)).not.toContain(key);

      await changeThenReconnect({ password: null, currentPassword: "second" }, () =>
        bridge.disconnect(),
      );
    },
    TIMEOUT_MS,
  );

  it(
    "keeps the password and the saved key without an extra handshake on a host that stores nothing for it",
    async () => {
      const daemon = await bootPasswordDaemon("first");
      // A host stores no sign-in for a password that reaches it only as the connection opens.
      const hellos: {
        auth?: unknown;
        device: { publicKeyB64: string };
        capabilities: Record<string, unknown>;
      }[] = [];
      const bridge = await startDaemonBridge(daemon.port, () => ({
        toDaemon: (frame) => {
          const message = JSON.parse(frame);
          if (message.type !== "hello") return frame;
          hellos.push(structuredClone(message));
          delete message.auth;
          return JSON.stringify(message);
        },
      }));
      cleanups.push(bridge.close);
      const keys = createAppDeviceKeyStore({ storage: AsyncStorage });
      await keys.perDaemon.saveKeypair(daemon.serverId, keys.perDaemon.createKeypair());
      const savedKey = await persistedPublicKey(daemon.serverId);
      await saveHost(daemon.serverId, [directConnection(bridge.endpoint)]);
      const app = await launchApp(keys);
      await vi.waitFor(
        () => expect(app.getSnapshot(daemon.serverId)?.helloRejection).toBeTruthy(),
        {
          timeout: 20_000,
        },
      );
      hellos.length = 0;
      const sentKeys = () => hellos.map((hello) => hello.device.publicKeyB64);

      const client = await signInWithPassword(app, daemon.serverId, "first");

      expect(currentAccountId(client)).toBe("owner");
      expect(client.getLastServerInfoMessage()?.currentCredentialId).toBeNull();
      expect(sentKeys()).toEqual([savedKey]);
      expect(hellos[0].capabilities[CLIENT_CAPS.keepsHostPassword]).toBe(true);
      await expectSavedPassword(daemon.serverId, "first");
      expect(await persistedPublicKey(daemon.serverId)).toBe(savedKey);

      hellos.length = 0;
      const statuses = statusesOf(client);
      bridge.disconnect();
      await vi.waitFor(() => expect(statuses).toContain("disconnected"), { timeout: 20_000 });
      await onlineClient(app, daemon.serverId);
      expect(sentKeys()).toEqual([savedKey]);

      quit(app);
      hellos.length = 0;
      await onlineClient(await launchApp(), daemon.serverId);
      expect(sentKeys()).toEqual([savedKey]);
      expect(hellos[0].auth).toEqual({ kind: "password", password: "first" });
      expect(await persistedPublicKey(daemon.serverId)).toBe(savedKey);
    },
    TIMEOUT_MS,
  );

  it(
    "connects as the invite's account, directly and over the relay, with a saved password in or out of date",
    async () => {
      const relay = await startLocalRelayBridge();
      cleanups.push(() => relay.close());
      const daemon = await bootDaemon({
        relayEnabled: true,
        relayEndpoint: `127.0.0.1:${relay.port}`,
        relayUseTls: false,
      });
      await relay.waitForServerControl();
      const admin = await connectClient(daemon.port, {
        clientId: "cid_admin",
        deviceKeyStore: createMemoryDeviceKeyStore(),
      });
      await admin.setDaemonPassword({ password: "first" });
      const demoInvitation = await admin.createAccessInvitation({
        targetKind: "new_account",
        targetLabel: "demo",
        targetPermissions: ["daemon.read", "workspace.read"],
      });
      const app = await launchApp();
      await app.probeAndUpsertDirectConnection({ endpoint: daemon.endpoint, password: "first" });
      await app.probeAndUpsertDirectConnection({
        endpoint: daemon.endpoint,
        invite: demoInvitation.token,
      });
      await expectSavedPassword(daemon.serverId, "first");
      quit(app);

      const accountOver = async (connection: HostConnection) => {
        await keepOnlyConnection(daemon.serverId, connection);
        const launched = await launchApp();
        const client = await onlineClient(launched, daemon.serverId);
        const label = client.getLastServerInfoMessage()?.currentAccount?.label;
        quit(launched);
        return label;
      };
      const routes = [directConnection(daemon.endpoint), relayConnection(relay.port, daemon)];

      expect(await accountOver(routes[0]!)).toBe("demo");
      expect(await accountOver(routes[1]!)).toBe("demo");
      await admin.setDaemonPassword({ password: "second", currentPassword: "first" });
      expect(await accountOver(routes[0]!)).toBe("demo");
      expect(await accountOver(routes[1]!)).toBe("demo");
      await expectSavedPassword(daemon.serverId, "first");
    },
    TIMEOUT_MS,
  );

  it(
    "keeps a saved password once the host has admitted this device by its key",
    async () => {
      const { daemon, admin, app } = await enrollOwnerBeforeDemoInvite();
      await admin.setDaemonPassword({ password: "first" });
      quit(app);
      await seedSavedPassword(daemon.serverId, "first");
      const relaunched = await launchApp();
      await onlineClient(relaunched, daemon.serverId);
      quit(relaunched);

      await onlineClient(await launchApp(), daemon.serverId);

      await expectSavedPassword(daemon.serverId, "first");
    },
    TIMEOUT_MS,
  );

  it(
    "gets back in after a restart while the key the host admitted cannot be stored",
    async () => {
      const daemon = await bootPasswordDaemon("first");
      await saveHost(daemon.serverId, [directConnection(daemon.endpoint)]);
      await seedSavedPassword(daemon.serverId, "first");
      const fullForKeys: DeviceKeyStorage = {
        getItem: (key) => AsyncStorage.getItem(key),
        removeItem: (key) => AsyncStorage.removeItem(key),
        setItem: async (key, value) => {
          if (key.startsWith(HOST_KEY_PREFIX)) throw new Error("Storage is full");
          await AsyncStorage.setItem(key, value);
        },
      };
      const app = await launchApp(createAppDeviceKeyStore({ storage: fullForKeys }));
      await onlineClient(app, daemon.serverId);
      quit(app);

      const relaunched = await launchApp(createAppDeviceKeyStore({ storage: fullForKeys }));
      const client = await onlineClient(relaunched, daemon.serverId);

      expect(currentAccountId(client)).toBe("owner");
      expect(await persistedPublicKey(daemon.serverId)).toBeNull();
      expect(await persistedPassword(daemon.serverId)).toBe("first");
    },
    TIMEOUT_MS,
  );
});

describe("an ended pairing attempt", () => {
  /** A protected daemon that answers slowly through `bridge`, and invitations to it. */
  async function bootSlowInvitingDaemon(stopAt: HeldFrame) {
    const daemon = await bootDaemon();
    const admin = await connectClient(daemon.port, {
      clientId: "cid_admin",
      deviceKeyStore: createMemoryDeviceKeyStore(),
    });
    await admin.setAccessPolicy({ mode: "protected" });
    const bridge = await startHeldDaemonBridge(daemon.port, stopAt);
    cleanups.push(bridge.close);
    const invite = (label: string) =>
      admin.createAccessInvitation({
        targetKind: "new_account",
        targetLabel: label,
        targetPermissions: ["daemon.read", "workspace.read"],
      });
    return { daemon, admin, bridge, invite };
  }

  function submitInvite(
    app: HostRuntimeStore,
    endpoint: string,
    invite: string,
    signal: AbortSignal,
  ) {
    const target = { endpoint, useTls: false, invite };
    return app.beginLinkPairing().submitDirect(target, undefined, signal);
  }

  /** Another device tries the invitation. */
  function redeemElsewhere(port: number, invite: string): Promise<DaemonClient> {
    return connectClient(port, {
      clientId: "cid_other_device",
      deviceKeyStore: createMemoryDeviceKeyStore(),
      invite,
    });
  }

  it(
    "keeps nothing and leaves the invitation unspent when ended before the host admits it",
    async () => {
      const { daemon, bridge, invite } = await bootSlowInvitingDaemon("hello.challenge");
      const { token } = await invite("demo");
      const app = await launchApp();
      const ended = new AbortController();
      const attempt = submitInvite(app, bridge.endpoint, token, ended.signal);
      await bridge.held;

      ended.abort();
      // A sign-in still listening would carry on with the answer.
      bridge.release();

      await expect(attempt).resolves.toEqual({ status: "cancelled" });
      expect(app.getHosts()).toEqual([]);
      expect(await persistedPublicKey(daemon.serverId)).toBeNull();
      const other = await redeemElsewhere(daemon.port, token);
      expect(other.getLastServerInfoMessage()?.currentAccount?.label).toBe("demo");
    },
    TIMEOUT_MS,
  );

  it(
    "keeps nothing, with the invitation spent, when ended before the admission arrives",
    async () => {
      const { daemon, bridge, invite } = await bootSlowInvitingDaemon("server_info");
      const { token } = await invite("demo");
      const app = await launchApp();
      const ended = new AbortController();
      const attempt = submitInvite(app, bridge.endpoint, token, ended.signal);
      await bridge.held;

      ended.abort();
      // A sign-in still listening would carry on with the answer.
      bridge.release();

      await expect(attempt).resolves.toEqual({ status: "cancelled" });
      expect(app.getHosts()).toEqual([]);
      expect(await persistedPublicKey(daemon.serverId)).toBeNull();
      expect(await rejectionReason(redeemElsewhere(daemon.port, token))).toBe("invite_used");
    },
    TIMEOUT_MS,
  );

  it(
    "keeps the newer login when the replaced attempt's admission arrives late",
    async () => {
      const { daemon, admin, bridge, invite } = await bootSlowInvitingDaemon("server_info");
      const older = await invite("older");
      const newer = await invite("newer");
      const app = await launchApp();
      const replaced = new AbortController();
      const first = submitInvite(app, bridge.endpoint, older.token, replaced.signal);
      await bridge.held;

      replaced.abort();
      const second = await submitInvite(
        app,
        daemon.endpoint,
        newer.token,
        new AbortController().signal,
      );
      bridge.release();

      await expect(first).resolves.toEqual({ status: "cancelled" });
      expect(second.status).toBe("connected");
      const client = await onlineClient(app, daemon.serverId);
      expect(client.getLastServerInfoMessage()?.currentAccount?.label).toBe("newer");
      expect(app.getHosts()[0]?.connections).toEqual([directConnection(daemon.endpoint)]);
      expect(client.getLastServerInfoMessage()?.currentCredentialId).toBe(
        await credentialIdOf(admin, await persistedPublicKey(daemon.serverId)),
      );
    },
    TIMEOUT_MS,
  );

  it(
    "keeps the sign-in when ended as the host admits it",
    async () => {
      const { daemon, invite } = await bootSlowInvitingDaemon("server_info");
      const { token } = await invite("demo");
      const ended = new AbortController();
      const keys = createAppDeviceKeyStore({ storage: AsyncStorage });
      // The client saves its key the moment it reads the admission.
      const app = await launchApp({
        ...keys,
        perDaemon: {
          ...keys.perDaemon,
          saveKeypair: (serverId, keypair) => {
            ended.abort();
            return keys.perDaemon.saveKeypair(serverId, keypair);
          },
        },
      });

      const outcome = await submitInvite(app, daemon.endpoint, token, ended.signal);

      expect(ended.signal.aborted).toBe(true);
      expect(outcome).toMatchObject({ status: "connected", serverId: daemon.serverId });
      const client = await onlineClient(app, daemon.serverId);
      expect(client.getLastServerInfoMessage()?.currentAccount?.label).toBe("demo");
      expect(await persistedPublicKey(daemon.serverId)).not.toBeNull();
    },
    TIMEOUT_MS,
  );
});
