import { describe, expect, it } from "vitest";
import type { AccessAccountEntry } from "@getpaseo/protocol/access";
import {
  createAccountDirectories,
  watchDirectory,
  type Directory,
  type DirectorySource,
} from "./directory";

function account(id: string, label = id): AccessAccountEntry {
  return { id, kind: "user", label, avatarRevision: null };
}

/** A host that records how many streams were opened and closed, and lets the test push answers. */
function createFakeHost() {
  const streams: { send(accounts: AccessAccountEntry[]): void; released: boolean }[] = [];
  const source: DirectorySource = {
    observeAccessAccounts: (listener) => {
      const stream = {
        send: (accounts: AccessAccountEntry[]) => listener({ accounts }),
        released: false,
      };
      streams.push(stream);
      return {
        subscribe: () => () => {},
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
    let send: (accounts: AccessAccountEntry[]) => void = () => {};
    let released = false;
    let fail: (cause: unknown) => void = () => {};
    const source: DirectorySource = {
      observeAccessAccounts: (listener) => {
        send = (accounts) => listener({ accounts });
        return {
          subscribe: (handlers) => {
            fail = handlers.error;
            return () => {};
          },
          ready: new Promise(() => {}),
          release: () => {
            released = true;
          },
        };
      },
    };
    const seen: Directory[] = [];
    const stop = watchDirectory(source, 1, (published) => seen.push(published));
    send([]);
    expect(seen.map((published) => published.epoch)).toEqual([1]);

    fail(new Error("lost"));
    expect(seen.map((published) => published.error)).toEqual([null, "lost"]);

    stop();
    send([]);
    fail(new Error("late"));
    expect(seen).toHaveLength(2);
    expect(released).toBe(true);
  });
});

describe("createAccountDirectories", () => {
  it("serves every watcher of one connection from a single stream", () => {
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
    expect(host.streams[0].released).toBe(true);
    expect(directories.read(key)).toBeNull();
  });

  it("opens a new stream when the last watcher left and another arrives", () => {
    const host = createFakeHost();
    const directories = createAccountDirectories();
    const key = { serverId: "host", epoch: 1 };

    directories.subscribe(key, host.source, () => {})();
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
