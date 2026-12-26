import { describe, expect, it, onTestFinished } from "vitest";
import type { AccessAccountsSnapshot } from "@getpaseo/client";
import type {
  AccessAccountEntry,
  AccessAccountSummary,
  AccessCredentialSummary,
} from "@getpaseo/protocol/access";
import { createAccountsReplica } from "@/accounts/replica";
import { useSessionStore } from "@/stores/session-store";
import {
  createAccountDirectories,
  watchDirectory,
  type Directory,
  type DirectorySource,
} from "./directory";

function account(id: string, label = id): AccessAccountEntry {
  return { id, service: false, label, avatarRevision: null };
}

function idsOf(snapshot: AccessAccountsSnapshot): string {
  return snapshot.accounts.map((entry) => entry.id).join();
}

/** A host that records how many streams were opened and closed, and lets the test push answers. */
function createFakeHost() {
  const streams: {
    send(accounts: AccessAccountEntry[]): void;
    fail(cause: unknown): void;
    released: boolean;
  }[] = [];
  const source: DirectorySource = {
    observeAccessAccounts: (listener) => {
      let onError: (cause: unknown) => void = () => {};
      const stream = {
        send: (accounts: AccessAccountEntry[]) => listener({ accounts }),
        fail: (cause: unknown) => onError(cause),
        released: false,
      };
      streams.push(stream);
      return {
        subscribe: (handlers) => {
          onError = handlers.error;
          return () => {};
        },
        ready: new Promise(() => {}),
        release: () => {
          stream.released = true;
        },
      };
    },
  };
  return { source, streams };
}

/** The accounts kept for each host, in a session of its own and with nowhere to save them. */
function createHostAccounts(serverId: string) {
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null);
  onTestFinished(() => store.clearSession(serverId));
  const saved = new Map<string, readonly AccessAccountSummary[]>();
  return {
    replica: createAccountsReplica({
      readAccounts: async (host) => saved.get(host),
      commitAccounts: (host, accounts) => void saved.set(host, accounts),
    }),
    names: () =>
      useSessionStore.getState().sessions[serverId]?.accounts?.map((entry) => entry.label) ?? null,
  };
}

describe("watchDirectory", () => {
  it("tags answers with its connection and drops the ones that arrive after it closes", () => {
    const host = createFakeHost();
    const seen: Directory[] = [];
    const stop = watchDirectory(host.source, 1, (published) => seen.push(published));
    const [stream] = host.streams;
    stream.send([]);
    expect(seen.map((published) => published.epoch)).toEqual([1]);

    stream.fail(new Error("lost"));
    expect(seen.map((published) => published.error)).toEqual([null, "lost"]);

    stop();
    stream.send([]);
    stream.fail(new Error("late"));
    expect(seen).toHaveLength(2);
    expect(stream.released).toBe(true);
  });
});

describe("createAccountDirectories", () => {
  it("serves every watcher of one connection from a single stream", () => {
    const host = createFakeHost();
    const directories = createAccountDirectories();
    const { replica } = createHostAccounts("host");
    const connection = { serverId: "host", epoch: 1, source: host.source, replica };
    const devicesChanged: string[] = [];
    const chatChanged: string[] = [];

    const stopDevices = directories.subscribe(connection, () => devicesChanged.push("d"));
    const stopChat = directories.subscribe(connection, () => chatChanged.push("c"));
    expect(host.streams).toHaveLength(1);

    host.streams[0].send([account("a", "Alex")]);
    expect(directories.read(connection)?.snapshot?.accounts.map((entry) => entry.label)).toEqual([
      "Alex",
    ]);
    expect(devicesChanged).toEqual(["d"]);
    expect(chatChanged).toEqual(["c"]);

    stopDevices();
    expect(host.streams[0].released).toBe(false);
    host.streams[0].send([account("a", "Alexandra")]);
    expect(chatChanged).toEqual(["c", "c"]);
    expect(devicesChanged).toEqual(["d"]);

    stopChat();
    expect(host.streams[0].released).toBe(true);
    expect(directories.read(connection)?.snapshot?.accounts.map((entry) => entry.label)).toEqual([
      "Alexandra",
    ]);
  });

  it("hands a follower every answer in turn, starting with the one already read", () => {
    const host = createFakeHost();
    const directories = createAccountDirectories();
    const { replica } = createHostAccounts("host");
    const connection = { serverId: "host", epoch: 1, source: host.source, replica };
    const seen: string[] = [];
    const record = (snapshot: AccessAccountsSnapshot) => seen.push(idsOf(snapshot));
    const stopReader = directories.subscribe(connection, () => {});
    const [stream] = host.streams;
    stream.send([account("a")]);

    const stop = directories.follow(connection, record);
    stream.send([account("b")]);
    stream.send([account("c")]);
    stream.fail(new Error("lost"));

    expect(seen).toEqual(["a", "b", "c"]);
    stop();
    stopReader();
    expect(stream.released).toBe(true);
  });

  it("opens a new stream when the last watcher left and another arrives", () => {
    const host = createFakeHost();
    const directories = createAccountDirectories();
    const { replica } = createHostAccounts("host");
    const connection = { serverId: "host", epoch: 1, source: host.source, replica };

    directories.subscribe(connection, () => {})();
    directories.subscribe(connection, () => {});

    expect(host.streams).toHaveLength(2);
  });

  it("keeps the previous directory across reconnect epochs while refreshing on the new stream, and isolates other hosts", () => {
    const host = createFakeHost();
    const directories = createAccountDirectories();
    const { replica } = createHostAccounts("host");
    const first = { serverId: "host", epoch: 1, source: host.source, replica };
    const reconnected = { ...first, epoch: 2 };
    const other = { ...first, serverId: "other" };

    const stopFirst = directories.subscribe(first, () => {});
    host.streams[0].send([account("a", "Alex")]);
    expect(directories.read(first)?.snapshot?.accounts.map((entry) => entry.id)).toEqual(["a"]);

    directories.subscribe(reconnected, () => {});
    // New stream opens on reconnect, previous stream is released, cached snapshot stays visible.
    expect(host.streams).toHaveLength(2);
    expect(host.streams[0].released).toBe(true);
    expect(directories.read(reconnected)?.snapshot?.accounts.map((entry) => entry.id)).toEqual([
      "a",
    ]);

    directories.subscribe(other, () => {});
    expect(host.streams).toHaveLength(3);
    expect(directories.read(other)).toBeNull();

    host.streams[1].send([account("b", "Bea")]);
    expect(directories.read(reconnected)?.snapshot?.accounts.map((entry) => entry.id)).toEqual([
      "b",
    ]);
    expect(directories.read(reconnected)?.epoch).toBe(2);
    expect(directories.read(other)).toBeNull();
    stopFirst();
  });

  it("keeps the previous snapshot visible across disconnect and resubscribe until the reconnect snapshot arrives", () => {
    const host = createFakeHost();
    const directories = createAccountDirectories();
    const { replica, names } = createHostAccounts("host");
    const first = { serverId: "host", epoch: 1, source: host.source, replica };
    const phone: AccessCredentialSummary = {
      id: "phone",
      accountId: "alex",
      alg: "ed25519",
      publicKeyB64: "key",
      label: "Phone",
      clientType: "mobile",
      createdAt: "2026-12-24T00:00:00Z",
      lastUsedAt: "2026-12-24T00:00:00Z",
      revokedAt: null,
    };
    expect(names()).toBeNull();

    const disconnect = directories.subscribe(first, () => {});
    host.streams[0].send([
      account("owner", "Mo"),
      { ...account("alex", "Alex"), credentials: [phone] },
    ]);
    disconnect();

    const reconnected = { ...first, epoch: 2 };
    const inviteFormSaw: string[] = [];
    directories.follow(reconnected, (snapshot) => inviteFormSaw.push(idsOf(snapshot)));

    expect(names()).toEqual(["Mo", "Alex"]);
    expect(directories.read(reconnected)?.snapshot?.accounts.map((entry) => entry.id)).toEqual([
      "owner",
      "alex",
    ]);
    expect(inviteFormSaw).toEqual(["owner,alex"]);

    host.streams[1].send([account("owner", "Mo")]);
    expect(names()).toEqual(["Mo"]);
    expect(inviteFormSaw).toEqual(["owner,alex", "owner"]);
  });

  it("keeps the cached snapshot and host accounts when a refresh fails", () => {
    const host = createFakeHost();
    const directories = createAccountDirectories();
    const { replica, names } = createHostAccounts("host");
    const connection = { serverId: "host", epoch: 1, source: host.source, replica };
    directories.subscribe(connection, () => {});
    host.streams[0].send([account("owner", "Mo"), account("alex", "Alex")]);

    host.streams[0].fail(new Error("lost"));

    expect(directories.read(connection)).toMatchObject({
      snapshot: { accounts: [account("owner", "Mo"), account("alex", "Alex")] },
      error: "lost",
    });
    expect(names()).toEqual(["Mo", "Alex"]);
  });
});
