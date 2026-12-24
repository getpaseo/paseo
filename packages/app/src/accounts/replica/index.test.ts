import { describe, expect, it, onTestFinished } from "vitest";
import type { AccessAccountSummary } from "@getpaseo/protocol/access";
import { ReplicaCache } from "@/runtime/replica-cache";
import { createSqliteReplicaRowStore } from "@/runtime/replica-cache/row-store-sqlite";
import { createNodeSqliteDriver } from "@/runtime/replica-cache/row-store-sqlite.test-driver";
import { useSessionStore } from "@/stores/session-store";
import { createAccountsReplica } from ".";

const HOST = "shared-host";
const MO: AccessAccountSummary = { id: "owner", service: false, label: "Mo", avatarRevision: null };
const ALEX: AccessAccountSummary = {
  id: "alex",
  service: false,
  label: "Alex",
  avatarRevision: "custom:alex-1",
};

const shownAccounts = () => useSessionStore.getState().sessions[HOST]?.accounts;

/** One device with a real database. Each launch is a fresh session and cache over the same file. */
function createDevice() {
  const driver = createNodeSqliteDriver();
  onTestFinished(() => useSessionStore.getState().clearSession(HOST));
  return {
    launch() {
      useSessionStore.getState().clearSession(HOST);
      useSessionStore.getState().initializeSession(HOST, null);
      const cache = new ReplicaCache(createSqliteReplicaRowStore(driver, 1), {
        clearLegacyCache: async () => undefined,
      });
      cache.setHosts([HOST]);
      return { cache, accounts: createAccountsReplica(cache) };
    },
  };
}

describe("a host's accounts", () => {
  it("are unknown until the host lists them, and known again after the next launch", async () => {
    const device = createDevice();
    const first = device.launch();
    await first.accounts.restore(HOST);
    expect(shownAccounts()).toBeNull();

    first.accounts.replace(HOST, [MO, ALEX]);
    expect(shownAccounts()).toEqual([MO, ALEX]);
    await first.cache.flush();

    const second = device.launch();
    expect(shownAccounts()).toBeNull();
    await second.accounts.restore(HOST);
    expect(shownAccounts()).toEqual([MO, ALEX]);
  });

  it("come back in the same tick once the database is open, before a cached chat can paint", async () => {
    const device = createDevice();
    const first = device.launch();
    first.accounts.replace(HOST, [MO, ALEX]);
    await first.cache.flush();

    const second = device.launch();
    await second.cache.readDirectory(HOST);
    void second.accounts.restore(HOST);

    expect(shownAccounts()).toEqual([MO, ALEX]);
  });

  it("are not taken back to the saved list when the host answers during the read", async () => {
    const device = createDevice();
    const first = device.launch();
    first.accounts.replace(HOST, [MO, ALEX]);
    await first.cache.flush();

    const second = device.launch();
    const restoring = second.accounts.restore(HOST);
    second.accounts.replace(HOST, [MO]);
    await restoring;

    expect(shownAccounts()).toEqual([MO]);
  });

  it("are saved without what the viewer may do or which devices are signed in", async () => {
    const device = createDevice();
    const { accounts } = device.launch();
    const listed = { ...ALEX, permissions: ["workspace.read"], credentials: [{ id: "phone" }] };

    accounts.replace(HOST, [listed]);

    expect(shownAccounts()).toEqual([ALEX]);
  });

  it("keep their identity when the host repeats the same list", () => {
    const { accounts } = createDevice().launch();
    accounts.replace(HOST, [MO, ALEX]);
    const shown = shownAccounts();

    accounts.replace(HOST, [{ ...MO }, { ...ALEX }]);

    expect(shownAccounts()).toBe(shown);
  });

  it("are deleted with the host", async () => {
    const device = createDevice();
    const first = device.launch();
    first.accounts.replace(HOST, [MO, ALEX]);
    await first.cache.flush();
    first.cache.setHosts([]);
    await first.cache.flush();

    await device.launch().accounts.restore(HOST);

    expect(shownAccounts()).toBeNull();
  });
});
