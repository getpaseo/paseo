/** Hosts a daemon stops listing, against real daemons and the app's real host runtime and storage. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { once } from "node:events";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { createHostClient } from "@getpaseo/client/node";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createAppDeviceKeyStore } from "@/devices/device-key-store";
import { startDaemonProcess } from "@/test-utils/daemon-process";
import { HostRuntimeStore } from "./host-runtime";
import type { ReplicaRowStore } from "./replica-cache/row-store";

const REGISTRY_KEY = "@paseo:daemon-registry";
const TIMEOUT_MS = 120_000;
const WAIT = { timeout: 10_000, interval: 50 };
const cleanups: (() => unknown)[] = [];

beforeEach(async () => {
  await AsyncStorage.clear();
  // Boot loads saved hosts without also dialing the developer's own localhost daemon.
  await AsyncStorage.setItem("@paseo:e2e", "1");
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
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

function quit(app: HostRuntimeStore): void {
  app.syncHosts([]);
  app.dispose();
}

async function launchApp(): Promise<HostRuntimeStore> {
  const app = new HostRuntimeStore({
    deviceKeys: createAppDeviceKeyStore({ storage: AsyncStorage }),
    replicaRowStore: noReplica,
    revokePushNotifications: async () => {},
  });
  cleanups.push(() => quit(app));
  await app.boot();
  return app;
}

async function bootDaemon() {
  const { daemon, close } = await startDaemonProcess();
  cleanups.push(close);
  return { ...daemon, close };
}

async function connectCli(endpoint: string): Promise<DaemonClient> {
  const client = createHostClient(endpoint, {
    clientId: crypto.randomUUID(),
    reconnect: { enabled: false },
  });
  cleanups.push(() => client.close());
  await client.connect();
  return client;
}

/** A TCP proxy to a daemon, whose link can be cut and restored without the daemon noticing. */
async function startLink(port: number) {
  const sockets = new Set<Socket>();
  let up = true;
  const server = createServer((socket) => {
    if (!up) return socket.destroy();
    const upstream = connect(port, "127.0.0.1");
    for (const end of [socket, upstream]) {
      sockets.add(end);
      end.on("error", () => {});
      end.on("close", () => {
        sockets.delete(end);
        socket.destroy();
        upstream.destroy();
      });
    }
    socket.pipe(upstream).pipe(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const cut = () => {
    up = false;
    for (const socket of sockets) socket.destroy();
  };
  cleanups.push(() => {
    cut();
    server.close();
  });
  const { port: linkPort } = server.address() as AddressInfo;
  return { endpoint: `127.0.0.1:${linkPort}`, cut, restore: () => void (up = true) };
}

/** Daemon A with B registered, and an app connected to A that reached B through it. */
async function appShowingHostThroughOrigin() {
  const [origin, target] = await Promise.all([bootDaemon(), bootDaemon()]);
  const cli = await connectCli(origin.endpoint);
  const registration = await cli.addHost({ connection: target.endpoint });
  const [app, link] = await Promise.all([launchApp(), startLink(origin.port)]);
  await app.upsertDirectConnection({ serverId: origin.serverId, endpoint: link.endpoint });
  await vi.waitFor(
    () => expect(app.getSnapshot(target.serverId)?.connectionStatus).toBe("online"),
    WAIT,
  );
  await vi.waitFor(async () => expect(await savedServerIds()).toContain(target.serverId), WAIT);
  return { app, cli, link, origin, target, registration };
}

function shownServerIds(app: HostRuntimeStore): string[] {
  return app.getHosts().map((host) => host.serverId);
}

async function savedServerIds(): Promise<string[]> {
  const saved: { serverId: string }[] = JSON.parse(
    (await AsyncStorage.getItem(REGISTRY_KEY)) ?? "[]",
  );
  return saved.map((host) => host.serverId);
}

it(
  "drops a host while connected to the daemon it is removed from",
  async () => {
    const { app, cli, origin, registration } = await appShowingHostThroughOrigin();

    expect(await cli.listHosts()).toMatchObject({ hostCount: 1 });
    await cli.removeHost(registration.registrationId);

    await vi.waitFor(() => expect(shownServerIds(app)).toEqual([origin.serverId]), WAIT);
    await vi.waitFor(async () => expect(await savedServerIds()).toEqual([origin.serverId]), WAIT);
  },
  TIMEOUT_MS,
);

it(
  "drops a host that was removed while the app was closed",
  async () => {
    const { app, cli, origin, target, registration } = await appShowingHostThroughOrigin();
    quit(app);
    await cli.removeHost(registration.registrationId);
    expect(await savedServerIds()).toContain(target.serverId);

    const relaunched = await launchApp();

    await vi.waitFor(() => expect(shownServerIds(relaunched)).toEqual([origin.serverId]), WAIT);
    await vi.waitFor(async () => expect(await savedServerIds()).toEqual([origin.serverId]), WAIT);
  },
  TIMEOUT_MS,
);

it(
  "drops a host that was removed while the app was disconnected",
  async () => {
    const { app, cli, link, origin, target, registration } = await appShowingHostThroughOrigin();
    link.cut();
    await vi.waitFor(
      () => expect(app.getSnapshot(origin.serverId)?.connectionStatus).not.toBe("online"),
      WAIT,
    );
    await cli.removeHost(registration.registrationId);
    expect(shownServerIds(app)).toEqual([origin.serverId, target.serverId]);

    link.restore();

    await vi.waitFor(() => expect(shownServerIds(app)).toEqual([origin.serverId]), {
      ...WAIT,
      timeout: 30_000,
    });
    await vi.waitFor(async () => expect(await savedServerIds()).toEqual([origin.serverId]), WAIT);
  },
  TIMEOUT_MS,
);

it(
  "keeps a host while its registration waits for a replaced identity",
  async () => {
    const { app, cli, origin, target, registration } = await appShowingHostThroughOrigin();

    const replaced = await cli.updateHost(registration.registrationId, {
      connection: "127.0.0.1:1",
      replaceIdentity: true,
    });
    expect(replaced).toMatchObject({ serverId: null, lastOnlineAt: expect.any(String) });
    // Once this host shows, the app has applied a directory sent after the change.
    const other = await bootDaemon();
    await cli.addHost({ connection: other.endpoint });
    await vi.waitFor(() => expect(shownServerIds(app)).toContain(other.serverId), WAIT);

    expect(shownServerIds(app)).toEqual([origin.serverId, target.serverId, other.serverId]);
  },
  TIMEOUT_MS,
);

it(
  "keeps a host when the daemon it is reached through goes offline",
  async () => {
    const { app, origin, target } = await appShowingHostThroughOrigin();

    await origin.close();
    await vi.waitFor(
      () => expect(app.getSnapshot(origin.serverId)?.connectionStatus).not.toBe("online"),
      WAIT,
    );

    expect(shownServerIds(app)).toEqual([origin.serverId, target.serverId]);
    expect(await savedServerIds()).toEqual([origin.serverId, target.serverId]);
  },
  TIMEOUT_MS,
);
