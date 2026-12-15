import { afterEach, describe, expect, test } from "vitest";
import type { DaemonClientsSnapshot } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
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

describe("daemon.clients.rename", () => {
  test("names a device, shows the reported name alongside, clears it, and requires access.manage", async () => {
    const host = await startDaemon();

    const owner = createHostClient(`127.0.0.1:${host.port}`, {
      clientId: "cid_desktop_owner",
      clientType: "browser",
      appVersion: "0.21.5",
      clientInfo: { appKind: "desktop", name: "DESKTOP-PSBM322", platform: "windows" },
      reconnect: { enabled: false },
    });
    await owner.connect();
    cleanup.push(() => owner.close());
    expect(owner.supportsClientNames()).toBe(true);

    const observed: DaemonClientsSnapshot[] = [];
    const subscription = owner.observeConnectedClients();
    const unsubscribe = subscription.subscribe({
      snapshot: (snapshot) => observed.push(snapshot),
      update: (message) => {
        if (message.type === "daemon.clients.changed") {
          observed.push({ sessions: message.payload.sessions });
        }
      },
    });
    cleanup.push(async () => {
      unsubscribe();
      await subscription.release();
    });
    await subscription.ready;
    const currentSession = () => observed.at(-1)?.sessions.find((entry) => entry.isCurrentSession);

    const deviceKey = "client:owner:cid_desktop_owner";
    const renamed = await owner.renameConnectedClient({ deviceKey, name: "  Work PC  " });
    expect(renamed).toMatchObject({ deviceKey, name: "Work PC" });

    await expect.poll(() => currentSession()?.name, { timeout: 5000 }).toBe("Work PC");
    expect(currentSession()?.reportedName).toBe("DESKTOP-PSBM322");

    const listed = await owner.listConnectedClients();
    expect(listed.sessions.find((entry) => entry.deviceKey === deviceKey)).toMatchObject({
      name: "Work PC",
      reportedName: "DESKTOP-PSBM322",
    });

    const cleared = await owner.renameConnectedClient({ deviceKey, name: null });
    expect(cleared.name).toBeNull();
    await expect.poll(() => currentSession()?.name, { timeout: 5000 }).toBe("DESKTOP-PSBM322");
    expect(currentSession()?.reportedName).toBeUndefined();

    const viewer = createHostClient(`127.0.0.1:${host.port}`, {
      clientId: "cid_phone_viewer",
      clientType: "mobile",
      appVersion: "0.21.5",
      clientInfo: { appKind: "mobile", name: "Phone", platform: "ios" },
      sessionPermissions: ["daemon.read", "workspace.read"],
      reconnect: { enabled: false },
    });
    await viewer.connect();
    cleanup.push(() => viewer.close());
    await expect(viewer.renameConnectedClient({ deviceKey, name: "Mine now" })).rejects.toThrow();
    const afterDenied = await owner.listConnectedClients();
    expect(afterDenied.sessions.find((entry) => entry.deviceKey === deviceKey)?.name).toBe(
      "DESKTOP-PSBM322",
    );
  });
});
