import { describe, expect, it } from "vitest";
import type { AccessAccountsSnapshot } from "@getpaseo/client";
import type { AccessAccountEntry } from "@getpaseo/protocol/access";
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
  it("serves every watcher of one connection from a single stream", async () => {
    const host = createFakeHost();
    const directories = createAccountDirectories();
    const key = { serverId: "host", epoch: 1 };
    const devicesChanged: string[] = [];
    const chatChanged: string[] = [];

    const stopDevices = directories.subscribe(key, host.source, () => devicesChanged.push("d"));
    const stopChat = directories.subscribe(key, host.source, () => chatChanged.push("c"));
    expect(host.streams).toHaveLength(1);

    host.streams[0].send([account("a", "Alex")]);
    expect(directories.read(key)?.snapshot?.accounts.map((entry) => entry.label)).toEqual(["Alex"]);
    expect(devicesChanged).toEqual(["d"]);
    expect(chatChanged).toEqual(["c"]);

    stopDevices();
    expect(host.streams[0].released).toBe(false);
    host.streams[0].send([account("a", "Alexandra")]);
    expect(chatChanged).toEqual(["c", "c"]);
    expect(devicesChanged).toEqual(["d"]);

    stopChat();
    await Promise.resolve();
    expect(host.streams[0].released).toBe(true);
    expect(directories.read(key)).toBeNull();
  });

  it("hands a follower every answer in turn, starting with the one already read", async () => {
    const host = createFakeHost();
    const directories = createAccountDirectories();
    const key = { serverId: "host", epoch: 1 };
    const seen: string[] = [];
    const record = (snapshot: AccessAccountsSnapshot) => seen.push(idsOf(snapshot));
    const stopReader = directories.subscribe(key, host.source, () => {});
    const [stream] = host.streams;
    stream.send([account("a")]);

    const stop = directories.follow(key, host.source, record);
    stream.send([account("b")]);
    stream.send([account("c")]);
    stream.fail(new Error("lost"));

    expect(seen).toEqual(["a", "b", "c"]);
    stop();
    stopReader();
    await Promise.resolve();
    expect(stream.released).toBe(true);
  });

  it("keeps the live directory when one chat replaces another in the same commit", async () => {
    const host = createFakeHost();
    const directories = createAccountDirectories();
    const key = { serverId: "host", epoch: 1 };
    const leave = directories.subscribe(key, host.source, () => {});
    host.streams[0].send([account("a")]);
    leave();
    const close = directories.subscribe(key, host.source, () => {});
    await Promise.resolve();
    expect(host.streams).toHaveLength(1);
    expect(host.streams[0].released).toBe(false);
    expect(directories.read(key)?.snapshot?.accounts).toEqual([account("a")]);
    close();
    await Promise.resolve();
    expect(host.streams[0].released).toBe(true);
  });

  it("opens a new stream when the last watcher left and another arrives", async () => {
    const host = createFakeHost();
    const directories = createAccountDirectories();
    const key = { serverId: "host", epoch: 1 };

    directories.subscribe(key, host.source, () => {})();
    await Promise.resolve();
    directories.subscribe(key, host.source, () => {});

    expect(host.streams).toHaveLength(2);
  });

  it("keeps each connection's directory apart", () => {
    const host = createFakeHost();
    const directories = createAccountDirectories();
    const first = { serverId: "host", epoch: 1 };
    const reconnected = { serverId: "host", epoch: 2 };
    const other = { serverId: "other", epoch: 1 };

    directories.subscribe(first, host.source, () => {});
    directories.subscribe(reconnected, host.source, () => {});
    directories.subscribe(other, host.source, () => {});
    host.streams[1].send([account("b")]);

    expect(host.streams).toHaveLength(3);
    expect(directories.read(first)).toBeNull();
    expect(directories.read(reconnected)?.snapshot?.accounts).toHaveLength(1);
    expect(directories.read(other)).toBeNull();
  });
});
