import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { AccessAccountsSnapshot } from "@getpaseo/client";
import type { AccessAccountSummary } from "@getpaseo/protocol/access";
import type { AccountsReplica } from "@/accounts/replica";
import { useHostFeature } from "@/runtime/host-features";
import {
  useHostRuntimeClient,
  useHostRuntimeSnapshot,
  useHostRuntimeStore,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { toErrorMessage } from "@/utils/error-messages";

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
    emit({ epoch, snapshot: null, receivedAtMs: 0, error: toErrorMessage(cause) });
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

export interface DirectoryConnection extends DirectoryKey {
  source: DirectorySource;
  /** Keeps who is on the host after this connection and its directory are gone. */
  replica: Pick<AccountsReplica, "replace">;
}

export interface AccountDirectories {
  /**
   * Watches a host's directory. Every watcher of the same host shares one stream, which opens
   * with the first and closes with the last. A new epoch or client refreshes the stream while
   * keeping the previous snapshot in place.
   */
  subscribe(connection: DirectoryConnection, onChange: () => void): () => void;
  /**
   * Watches like `subscribe` and hands over every distinct snapshot as it arrives, starting with
   * the cached one. Failed refreshes never re-emit a stale snapshot.
   */
  follow(
    connection: DirectoryConnection,
    listener: (snapshot: AccessAccountsSnapshot) => void,
  ): () => void;
  /** The latest directory received for this host, retained across disconnects and unmounts. */
  read(serverId: string): Directory | null;
}

interface Entry {
  directory: Directory | null;
  activeEpoch: number;
  activeSource: DirectorySource | null;
  listeners: Set<() => void>;
  stop: (() => void) | null;
}

export function createAccountDirectories(): AccountDirectories {
  const entries = new Map<string, Entry>();

  const startStream = (entry: Entry, connection: DirectoryConnection) => {
    const { serverId, epoch, source, replica } = connection;
    entry.stop?.();
    entry.activeEpoch = epoch;
    entry.activeSource = source;
    entry.stop = watchDirectory(source, epoch, (next) => {
      if (next.snapshot) {
        entry.directory = next;
        replica.replace(serverId, next.snapshot.accounts);
      } else if (entry.directory?.snapshot) {
        // Keep the last known snapshot when a refresh fails so the UI never flashes empty.
        entry.directory = { ...entry.directory, error: next.error };
      } else {
        entry.directory = next;
      }
      for (const listener of entry.listeners) listener();
    });
  };

  const subscribe: AccountDirectories["subscribe"] = (connection, onChange) => {
    const { serverId, epoch, source } = connection;
    let entry = entries.get(serverId);
    if (!entry) {
      entry = {
        directory: null,
        activeEpoch: epoch,
        activeSource: null,
        listeners: new Set(),
        stop: null,
      };
      entries.set(serverId, entry);
    }
    const watcher = entry;
    watcher.listeners.add(onChange);
    // Refresh whenever the connection changes, while keeping the previous directory in place.
    if (!watcher.stop || watcher.activeEpoch !== epoch || watcher.activeSource !== source) {
      startStream(watcher, connection);
    }
    return () => {
      watcher.listeners.delete(onChange);
      if (watcher.listeners.size > 0) return;
      watcher.stop?.();
      watcher.stop = null;
      watcher.activeSource = null;
    };
  };

  const read: AccountDirectories["read"] = (serverId) => entries.get(serverId)?.directory ?? null;

  const follow: AccountDirectories["follow"] = (connection, listener) => {
    let delivered: AccessAccountsSnapshot | null = null;
    const deliver = () => {
      const snapshot = read(connection.serverId)?.snapshot;
      if (snapshot && snapshot !== delivered) {
        delivered = snapshot;
        listener(snapshot);
      }
    };
    const stop = subscribe(connection, deliver);
    deliver();
    return stop;
  };

  return { subscribe, follow, read };
}

const directories = createAccountDirectories();

/** The host's current connection, null while there is none. */
function useDirectoryConnection(serverId: string): DirectoryConnection | null {
  const source = useHostRuntimeClient(serverId);
  const epoch = useHostRuntimeSnapshot(serverId)?.connectionEpoch ?? 0;
  const replica = useHostRuntimeStore().accounts;
  return useMemo(
    () => (source ? { serverId, epoch, source, replica } : null),
    [serverId, epoch, source, replica],
  );
}

/**
 * The accounts directory of a host, shared by every reader on this host: Devices and every chat
 * read one stream. With `enabled` false (offline or unsupported host) no stream opens, while any
 * cached snapshot for the host remains readable.
 */
export function useAccountDirectory(serverId: string, enabled: boolean): Directory | null {
  const connection = useDirectoryConnection(serverId);
  const subscribe = useMemo(() => {
    if (!enabled || !connection) return () => () => {};
    return (onChange: () => void) => directories.subscribe(connection, onChange);
  }, [connection, enabled]);
  const read = useMemo(() => () => directories.read(serverId), [serverId]);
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
  const connection = useDirectoryConnection(serverId);
  useEffect(() => {
    if (!connection) return;
    return directories.follow(connection, listener);
  }, [connection, listener]);
}

/**
 * Who is on a host, null while that is not known yet. The answer outlives connections and reloads:
 * a new connection replaces it when its list arrives, and nothing takes it away before that. It
 * says nothing about devices, permissions or invitations, which `useAccountDirectory` reads from
 * the connection they belong to.
 */
export function useHostAccounts(serverId: string): readonly AccessAccountSummary[] | null {
  const connection = useDirectoryConnection(serverId);
  const listsAccounts = useHostFeature(serverId, "daemonAccounts");
  useEffect(() => {
    if (!connection || !listsAccounts) return;
    return directories.subscribe(connection, () => {});
  }, [connection, listsAccounts]);
  return useSessionStore((state) => state.sessions[serverId]?.accounts ?? null);
}
