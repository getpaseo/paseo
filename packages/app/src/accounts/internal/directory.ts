import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { AccessAccountsSnapshot } from "@getpaseo/client";
import { useHostRuntimeClient, useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { messageOf } from "@/utils/message-of";

export interface Directory {
  /** The connection this snapshot arrived on. A reconnect can sign in as another account. */
  epoch: number;
  snapshot: AccessAccountsSnapshot | null;
  receivedAtMs: number;
  error: string | null;
}

/** The part of the host client that streams the accounts directory. */
export interface DirectorySource {
  observeAccessAccounts(listener: (snapshot: AccessAccountsSnapshot) => void): {
    subscribe(handlers: {
      snapshot(): void;
      update(): void;
      error(cause: unknown): void;
    }): () => void;
    ready: Promise<unknown>;
    release(): Promise<unknown> | void;
  };
}

/**
 * Streams the directory of one connection, tagging every answer with that connection's epoch. After
 * the returned function runs nothing is published, so a late answer of a closed connection never
 * lands on the next one.
 */
export function watchDirectory(
  source: DirectorySource,
  epoch: number,
  publish: (next: Directory) => void,
): () => void {
  let active = true;
  const emit = (directory: Directory) => {
    if (active) publish(directory);
  };
  const fail = (cause: unknown) =>
    emit({ epoch, snapshot: null, receivedAtMs: 0, error: messageOf(cause) });
  const observation = source.observeAccessAccounts((snapshot) =>
    emit({ epoch, snapshot, receivedAtMs: Date.now(), error: null }),
  );
  // The listener above receives the answers. This observer reports a failed request or stream.
  const unsubscribe = observation.subscribe({ snapshot: () => {}, update: () => {}, error: fail });
  return () => {
    active = false;
    unsubscribe();
    void observation.release();
  };
}

/** One host connection. A reconnect can sign in as another account, so it is a new directory. */
export interface DirectoryKey {
  serverId: string;
  epoch: number;
}

export interface AccountDirectories {
  /**
   * Watches one connection's directory. Every watcher of the same connection shares one stream,
   * which closes if no reader remains after the current commit.
   */
  subscribe(key: DirectoryKey, source: DirectorySource, onChange: () => void): () => void;
  /**
   * Watches like `subscribe` and hands over every snapshot as it arrives, starting with the one
   * already read. For a reader that compares one snapshot with the next and must not miss any.
   */
  follow(
    key: DirectoryKey,
    source: DirectorySource,
    listener: (snapshot: AccessAccountsSnapshot) => void,
  ): () => void;
  /** What has arrived for this connection, null until it does and once nobody watches it. */
  read(key: DirectoryKey): Directory | null;
}

interface Entry {
  directory: Directory | null;
  listeners: Set<() => void>;
  stop: () => void;
}

const keyOf = (key: DirectoryKey) => `${key.serverId}\0${key.epoch}`;

export function createAccountDirectories(): AccountDirectories {
  const entries = new Map<string, Entry>();

  const subscribe: AccountDirectories["subscribe"] = (key, source, onChange) => {
    const id = keyOf(key);
    let entry = entries.get(id);
    if (!entry) {
      const created: Entry = { directory: null, listeners: new Set(), stop: () => {} };
      entries.set(id, created);
      created.stop = watchDirectory(source, key.epoch, (next) => {
        created.directory = next;
        for (const listener of created.listeners) listener();
      });
      entry = created;
    }
    const watcher = entry;
    watcher.listeners.add(onChange);
    return () => {
      watcher.listeners.delete(onChange);
      if (watcher.listeners.size > 0) return;
      // React removes the old chat's watcher before subscribing its replacement.
      queueMicrotask(() => {
        if (watcher.listeners.size || entries.get(id) !== watcher) return;
        watcher.stop();
        entries.delete(id);
      });
    };
  };

  const read: AccountDirectories["read"] = (key) => entries.get(keyOf(key))?.directory ?? null;

  const follow: AccountDirectories["follow"] = (key, source, listener) => {
    const deliver = () => {
      const snapshot = read(key)?.snapshot;
      if (snapshot) listener(snapshot);
    };
    const stop = subscribe(key, source, deliver);
    deliver();
    return stop;
  };

  return { subscribe, follow, read };
}

const directories = createAccountDirectories();

function useDirectoryConnection(serverId: string) {
  const client = useHostRuntimeClient(serverId);
  const epoch = useHostRuntimeSnapshot(serverId)?.connectionEpoch ?? 0;
  const key = useMemo(() => ({ serverId, epoch }), [serverId, epoch]);
  return { client, key };
}

/**
 * The accounts directory of a host, shared by every reader on this connection: Devices and every
 * chat read one stream. With `enabled` false (a host without accounts) nothing is opened.
 */
export function useAccountDirectory(serverId: string, enabled: boolean): Directory | null {
  const { client, key } = useDirectoryConnection(serverId);
  const subscribe = useMemo(() => {
    if (!enabled || !client) return () => () => {};
    return (onChange: () => void) => directories.subscribe(key, client, onChange);
  }, [client, enabled, key]);
  const read = useMemo(
    () => (enabled && client ? () => directories.read(key) : () => null),
    [client, enabled, key],
  );
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * Hands `listener` every snapshot of a host's directory, whether or not React rendered between two
 * of them. Only for a host with accounts, and `listener` must keep its identity.
 */
export function useFollowAccountDirectory(
  serverId: string,
  listener: (snapshot: AccessAccountsSnapshot) => void,
): void {
  const { client, key } = useDirectoryConnection(serverId);
  useEffect(() => {
    if (!client) return;
    return directories.follow(key, client, listener);
  }, [client, key, listener]);
}
