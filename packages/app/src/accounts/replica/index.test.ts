import { beforeEach, describe, expect, it, onTestFinished } from "vitest";
import type { AccessAccountSummary } from "@getpaseo/protocol/access";
import { createTestDevice, type TestDevice } from "@/runtime/replica-cache/device.test-fixture";
import { useSessionStore } from "@/stores/session-store";
import { createDeferred } from "@/test-utils/deferred";
import { createAccountsReplica, type AccountsStorage } from ".";

type Accounts = readonly AccessAccountSummary[];

const HOST = "shared-host";
const MO: AccessAccountSummary = { id: "owner", service: false, label: "Mo", avatarRevision: null };
const ALEX: AccessAccountSummary = {
  id: "alex",
  service: false,
  label: "Alex",
  avatarRevision: "custom:alex-1",
};

const shownAccounts = () => useSessionStore.getState().sessions[HOST]?.accounts;

function startSession() {
  useSessionStore.getState().clearSession(HOST);
  useSessionStore.getState().initializeSession(HOST, null);
  onTestFinished(() => useSessionStore.getState().clearSession(HOST));
}

/** A cold start: a new session over what the device saved before. */
function launch(device: TestDevice) {
  startSession();
  const cache = device.launch();
  return { cache, accounts: createAccountsReplica(cache) };
}

/** Storage that answers a read when the test says so, and keeps exactly what it was given. */
function createSlowStorage() {
  const read = createDeferred<Accounts | undefined>();
  const committed: Accounts[] = [];
  const storage: AccountsStorage = {
    readAccounts: () => read.promise,
    commitAccounts: (_serverId, accounts) => void committed.push(accounts),
  };
  return { storage, committed, answerRead: read.resolve };
}

describe("a host's accounts", () => {
  beforeEach(startSession);

  it("are not taken back to the saved list when the host answers during the read", async () => {
    const { storage, answerRead } = createSlowStorage();
    const accounts = createAccountsReplica(storage);

    const restoring = accounts.restore(HOST);
    accounts.replace(HOST, [MO]);
    answerRead([MO, ALEX]);
    await restoring;

    expect(shownAccounts()).toEqual([MO]);
  });

  it("are saved and shown without what the viewer may do or which devices are signed in", () => {
    const { storage, committed } = createSlowStorage();
    const listed = { ...ALEX, permissions: ["workspace.read"], credentials: [{ id: "phone" }] };

    createAccountsReplica(storage).replace(HOST, [listed]);

    expect(committed).toEqual([[ALEX]]);
    expect(shownAccounts()).toEqual([ALEX]);
  });

  it("keep their identity when the host repeats the same list", () => {
    const accounts = createAccountsReplica(createSlowStorage().storage);
    accounts.replace(HOST, [MO, ALEX]);
    const shown = shownAccounts();

    accounts.replace(HOST, [{ ...MO }, { ...ALEX }]);

    expect(shownAccounts()).toBe(shown);
  });
});

describe("a host's accounts across launches", () => {
  it("are unknown until the host lists them, and known again after the next launch", async () => {
    const device = createTestDevice(HOST);
    const first = launch(device);
    await first.accounts.restore(HOST);
    expect(shownAccounts()).toBeNull();

    first.accounts.replace(HOST, [MO, ALEX]);
    expect(shownAccounts()).toEqual([MO, ALEX]);
    await first.cache.flush();

    const second = launch(device);
    expect(shownAccounts()).toBeNull();
    await second.accounts.restore(HOST);
    expect(shownAccounts()).toEqual([MO, ALEX]);
  });

  it("come back in the same tick once the database is open, before a cached chat can paint", async () => {
    const device = createTestDevice(HOST);
    const first = launch(device);
    first.accounts.replace(HOST, [MO, ALEX]);
    await first.cache.flush();

    const second = launch(device);
    await second.cache.readDirectory(HOST);
    void second.accounts.restore(HOST);

    expect(shownAccounts()).toEqual([MO, ALEX]);
  });

  it("are deleted with the host", async () => {
    const device = createTestDevice(HOST);
    const first = launch(device);
    first.accounts.replace(HOST, [MO, ALEX]);
    await first.cache.flush();
    first.cache.setHosts([]);
    await first.cache.flush();

    await launch(device).accounts.restore(HOST);

    expect(shownAccounts()).toBeNull();
  });
});
