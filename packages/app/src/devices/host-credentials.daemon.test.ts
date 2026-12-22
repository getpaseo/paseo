/**
 * Which key this device presents to which host, against a real daemon: its own SQLite, its relay
 * admission, and the app's real host runtime and storage.
 */
import { once } from "node:events";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  createMemoryDeviceKeyStore,
  generateDeviceKeypair,
  serializeDeviceKeypairJson,
} from "@getpaseo/client";
import { DaemonClient, type DaemonClientConfig } from "@getpaseo/client/internal/daemon-client";
import {
  daemonProcessReadySchema,
  type DaemonProcessOptions,
  type DaemonProcessReady,
} from "../../../server/src/server/test-utils/daemon-process-contract";
import {
  startLocalRelayBridge,
  type LocalRelayBridge,
} from "../../../server/src/server/test-utils/local-relay";
import { killProcessTree, spawnTsx } from "../../e2e/support/helpers/spawn-node";
import { HostRuntimeStore } from "@/runtime/host-runtime";
import type { ReplicaRowStore } from "@/runtime/replica-cache/row-store";
import { defaultHostAppearance } from "@/hosts/appearance";
import { writeHostRegistry, type HostConnection } from "@/types/host-connection";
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

const REGISTRY_KEY = "@paseo:daemon-registry";
const LEGACY_KEY = "@paseo:device-keypair-v1";
const HOST_KEY_PREFIX = "@paseo:host-device-keypair-v1:";
const TIMEOUT_MS = 60_000;
const DAEMON_ENTRYPOINT = path.resolve(
  __dirname,
  "../../../server/src/server/test-utils/daemon-process.ts",
);

const daemons: ReturnType<typeof spawnTsx>[] = [];
const relays: LocalRelayBridge[] = [];
const apps: HostRuntimeStore[] = [];
const clients: DaemonClient[] = [];

beforeEach(async () => {
  await AsyncStorage.clear();
  // Boot loads saved hosts without also dialing the developer's own localhost daemon.
  await AsyncStorage.setItem("@paseo:e2e", "1");
});

afterEach(async () => {
  for (const app of apps.splice(0)) quit(app);
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(daemons.splice(0).map(stopDaemon));
  await Promise.all(relays.splice(0).map((relay) => relay.close()));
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
  apps.push(app);
  await app.boot();
  return app;
}

function quit(app: HostRuntimeStore): void {
  app.syncHosts([]);
  app.dispose();
}

type TestDaemon = DaemonProcessReady & { endpoint: string };

async function bootDaemon(options: DaemonProcessOptions = {}): Promise<TestDaemon> {
  const child = spawnTsx(DAEMON_ENTRYPOINT, [JSON.stringify(options)], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  daemons.push(child);
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const message = await new Promise<unknown>((resolve, reject) => {
    child.once("message", resolve);
    child.once("error", reject);
    child.once("exit", () =>
      reject(new Error(`Test daemon exited before it was ready:\n${stderr}`)),
    );
  });
  const ready = daemonProcessReadySchema.parse(message);
  return { ...ready, endpoint: `127.0.0.1:${ready.port}` };
}

async function stopDaemon(child: ReturnType<typeof spawnTsx>): Promise<void> {
  if (!child.connected) return killProcessTree(child);
  const grace = new AbortController();
  const exited = once(child, "exit").then(() => grace.abort());
  child.disconnect();
  try {
    await sleep(10_000, undefined, { signal: grace.signal });
  } catch {
    return exited;
  }
  // A failed kill rejects here, so teardown reports it and does not wait for an exit.
  await killProcessTree(child);
  await exited;
}

async function connectClient(
  port: number,
  config: Pick<DaemonClientConfig, "deviceKeyStore" | "serverId" | "clientId">,
): Promise<DaemonClient> {
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${port}/ws`,
    reconnect: { enabled: false },
    ...config,
  });
  clients.push(client);
  await client.connect();
  return client;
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

async function rejectionReason(connecting: Promise<unknown>): Promise<string | undefined> {
  try {
    await connecting;
  } catch (error) {
    return getConnectionHelloRejection(error)?.reason;
  }
  return undefined;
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
      relays.push(relay);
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
      const relayed: HostConnection = {
        id: `relay:127.0.0.1:${relay.port}`,
        type: "relay",
        relayEndpoint: `127.0.0.1:${relay.port}`,
        useTls: false,
        daemonPublicKeyB64: daemon.daemonPublicKeyB64,
      };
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
      clients.push(overRelay.client);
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
