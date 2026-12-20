import { afterEach, describe, expect, test } from "vitest";
import {
  createMemoryDeviceKeyStore,
  createPaseoApi,
  type DaemonClientsSnapshot,
} from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { loadConfig } from "./config.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "./test-utils/paseo-daemon.js";

const cleanup: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) {
    await close();
  }
});

async function startDaemon(): Promise<TestPaseoDaemon> {
  const instance = await createTestPaseoDaemon();
  cleanup.push(() => instance.close());
  return instance;
}

function findSessionSocketCount(
  snapshots: readonly DaemonClientsSnapshot[],
  name: string,
): number | undefined {
  return snapshots.at(-1)?.sessions.find((entry) => entry.name === name)?.socketCount;
}

function countViaSessions(snapshot: DaemonClientsSnapshot): number {
  return snapshot.sessions.filter((entry) => entry.transport === "via").length;
}

function findHostLinkSession(snapshot: DaemonClientsSnapshot) {
  return snapshot.sessions.find((entry) => entry.servesHostLink);
}

describe("daemon.clients.list", () => {
  test("a shared host rename reaches a connected phone and its Devices list without reconnecting", async () => {
    const host = await startDaemon();
    const address = `127.0.0.1:${host.port}`;
    const desktop = createHostClient(address, {
      clientId: "desktop",
      clientType: "browser",
      clientInfo: { appKind: "desktop", name: "DEV-PC", platform: "windows" },
    });
    const phone = createHostClient(address, {
      clientId: "phone",
      clientType: "mobile",
      clientInfo: { appKind: "mobile", name: "iPhone", platform: "ios" },
    });
    cleanup.push(
      () => desktop.close(),
      () => phone.close(),
    );
    await desktop.connect();
    await phone.connect();
    const hostname = phone.getLastServerInfoMessage()?.hostname;
    const events = phone.observeEvents(["status.server_info"]);
    const devices = phone.observeConnectedClients();
    const snapshots: DaemonClientsSnapshot[] = [];
    const unsubscribe = devices.subscribe({
      snapshot: (snapshot) => snapshots.push(snapshot),
      update: (message) => {
        if (message.type === "daemon.clients.changed") snapshots.push(message.payload);
      },
    });
    cleanup.push(async () => {
      unsubscribe();
      await devices.release();
      await events.release();
    });
    await events.ready;
    const initial = await devices.ready;
    expect(initial.sessions.map((session) => session.name)).toEqual(["iPhone", "DEV-PC"]);

    const { config } = await desktop.patchDaemonConfig({ hostDisplayName: "Work laptop" });
    expect(config.hostDisplayName).toBe("Work laptop");
    expect(loadConfig(host.paseoHome, { env: {} }).hostDisplayName).toBe("Work laptop");
    await expect
      .poll(() => phone.getLastServerInfoMessage(), { timeout: 10_000 })
      .toMatchObject({
        hostname,
        hostDisplayName: "Work laptop",
        features: { sharedHostName: true },
      });
    await expect
      .poll(() => snapshots.at(-1)?.sessions, { timeout: 10_000 })
      .toMatchObject([{ name: "iPhone" }, { name: "Work laptop" }]);
  });

  test("lists and observes live sessions with clientInfo, principalId, scopes, and access.manage enforcement", async () => {
    const host = await startDaemon();

    const owner = createHostClient(`127.0.0.1:${host.port}`, {
      clientId: "cid_desktop_owner",
      clientType: "browser",
      appVersion: "0.19.0",
      clientInfo: {
        appKind: "desktop",
        name: "Mo's MacBook Pro",
        platform: "macos",
        osName: "macOS",
        osVersion: "15.3.1",
      },
      reconnect: { enabled: false },
    });
    await owner.connect();
    cleanup.push(() => owner.close());

    expect(owner.getLastServerInfoMessage()?.features?.connectedClients).toBe(true);

    const observed: DaemonClientsSnapshot[] = [];
    const subscription = owner.observeConnectedClients();
    const unsubscribe = subscription.subscribe({
      snapshot: (snapshot) => observed.push(snapshot),
      update: (message) => {
        if (message.type === "daemon.clients.changed") {
          observed.push({
            sessions: message.payload.sessions,
          });
        }
      },
    });
    cleanup.push(async () => {
      unsubscribe();
      await subscription.release();
    });

    const initial = await subscription.ready;
    expect(initial.sessions).toHaveLength(1);
    expect(initial.sessions[0]).toMatchObject({
      isCurrentSession: true,
      deviceKey: "client:owner:cid_desktop_owner",
      principalId: "owner",
      name: "Mo's MacBook Pro",
      clientType: "browser",
      appKind: "desktop",
      platform: "macos",
      osName: "macOS",
      osVersion: "15.3.1",
      appVersion: "0.19.0",
      transport: "local",
      remoteIp: "127.0.0.1",
      ipSource: "direct",
      authMethod: "unprotected",
      socketCount: 1,
    });

    // Connect a second client with narrowed read-only permissions.
    const viewer = createHostClient(`127.0.0.1:${host.port}`, {
      clientId: "cid_phone_viewer",
      clientType: "mobile",
      appVersion: "0.19.0",
      clientInfo: {
        appKind: "mobile",
        name: "Mo's iPhone",
        platform: "ios",
        osName: "iOS",
        osVersion: "18.3",
        deviceModel: "iPhone",
      },
      sessionPermissions: ["daemon.read", "workspace.read"],
      reconnect: { enabled: false },
    });
    await viewer.connect();
    cleanup.push(() => viewer.close());

    await expect.poll(() => observed.at(-1)?.sessions.length ?? 0, { timeout: 5000 }).toBe(2);

    const latest = observed.at(-1)!;
    const phone = latest.sessions.find((entry) => entry.name === "Mo's iPhone");
    expect(phone).toMatchObject({
      isCurrentSession: false,
      deviceKey: "client:owner:cid_phone_viewer",
      principalId: "owner",
      name: "Mo's iPhone",
      clientType: "mobile",
      appKind: "mobile",
      platform: "ios",
      osName: "iOS",
      osVersion: "18.3",
      deviceModel: "iPhone",
      remoteIp: "127.0.0.1",
      ipSource: "direct",
      authMethod: "unprotected",
      permissions: ["daemon.read", "workspace.read"],
      socketCount: 1,
    });

    // The read-only client lacks access.manage and must be denied.
    await expect(viewer.listConnectedClients()).rejects.toThrow();

    // Closing the second client drops its live socketCount to 0 (reconnect grace) and notifies observers.
    await viewer.close();
    await expect
      .poll(() => findSessionSocketCount(observed, "Mo's iPhone"), { timeout: 5000 })
      .toBe(0);
  });

  // A password with no spaces is also sent as a bearer header, which the host reads before `hello`.
  test("keeps one session for a device that reconnects with the password it just set", async () => {
    const host = await startDaemon();
    const browser = {
      clientId: "cid_browser",
      clientType: "browser" as const,
      deviceKeyStore: createMemoryDeviceKeyStore(),
      reconnect: { enabled: false },
    };
    const before = createHostClient(`127.0.0.1:${host.port}`, browser);
    cleanup.push(() => before.close());
    await before.connect();
    await before.setDaemonPassword({ password: "correct-horse" });
    await before.close();

    const after = createHostClient(`127.0.0.1:${host.port}`, {
      ...browser,
      password: "correct-horse",
    });
    cleanup.push(() => after.close());
    await after.connect();

    const { accounts } = await after.listAccessAccounts();
    const credentialIds = accounts
      .flatMap((account) => account.credentials ?? [])
      .map((credential) => credential.id);
    expect(credentialIds).toEqual([expect.any(String)]);
    const { sessions } = await after.listConnectedClients();
    expect(sessions.map((session) => session.credentialId)).toEqual(credentialIds);
  });

  test("reports outbound host scopes/version on A and flat servesHostLink + via sessions on B", async () => {
    const a = await startDaemon();
    const b = await startDaemon();

    const clientA = createHostClient(`127.0.0.1:${a.port}`, {
      clientId: "cid_a_owner",
      clientType: "mobile",
      clientInfo: { name: "Laptop", platform: "macos" },
      reconnect: { enabled: false },
    });
    await clientA.connect();
    const paseoA = createPaseoApi(clientA);
    cleanup.push(async () => {
      await paseoA.dispose();
      await clientA.close();
    });

    const clientB = createHostClient(`127.0.0.1:${b.port}`, {
      clientId: "cid_b_owner",
      clientType: "mobile",
      clientInfo: { name: "Server UI", platform: "linux" },
      reconnect: { enabled: false },
    });
    await clientB.connect();
    cleanup.push(() => clientB.close());

    await paseoA.hosts.add({
      connection: `127.0.0.1:${b.port}`,
      label: "build-box",
    });

    let outboundHost: Awaited<ReturnType<typeof paseoA.hosts.list>>["hosts"][number] | undefined;
    await expect
      .poll(
        async () => {
          const dir = await paseoA.hosts.list();
          outboundHost = dir.hosts[0];
          return outboundHost?.status;
        },
        { timeout: 15000 },
      )
      .toBe("online");

    expect(outboundHost?.version).toBeTruthy();
    expect(outboundHost?.permissions?.length).toBeGreaterThan(0);
    expect(outboundHost?.connectedAt).toBeTruthy();

    // Even before any routed client opens, B's default snapshot immediately lists the idle inbound host link.
    await expect
      .poll(
        async () => findHostLinkSession(await clientB.listConnectedClients())?.socketCount ?? 0,
        { timeout: 10000 },
      )
      .toBe(1);
    const idleHostLink = findHostLinkSession(await clientB.listConnectedClients());
    expect(idleHostLink).toMatchObject({
      principalId: "owner",
      servesHostLink: true,
      transport: "local",
      socketCount: 1,
    });
    expect(idleHostLink?.permissions.length).toBeGreaterThan(0);

    // Open a routed client from A to B so B observes both A (servesHostLink) and the via session.
    const serverIdB = clientB.getLastServerInfoMessage()!.serverId;
    const remoteB = await paseoA.hosts.client(serverIdB);
    cleanup.push(() => remoteB.dispose());

    await expect
      .poll(
        async () => countViaSessions(await clientB.listConnectedClients({ includeInternal: true })),
        { timeout: 10000 },
      )
      .toBe(1);

    const fullSnapshotB = await clientB.listConnectedClients({ includeInternal: true });
    const routedSession = fullSnapshotB.sessions.find((entry) => entry.transport === "via");
    expect(routedSession).toMatchObject({
      principalId: "owner",
      transport: "via",
      viaSessionId: idleHostLink!.sessionId,
      socketCount: 1,
    });

    // Disconnecting A keeps its session in reconnect grace (socketCount: 0) with servesHostLink intact.
    await paseoA.hosts.update(outboundHost!.registrationId, { enabled: false });
    await expect
      .poll(async () => findHostLinkSession(await clientB.listConnectedClients())?.socketCount, {
        timeout: 10000,
      })
      .toBe(0);
  });
});
