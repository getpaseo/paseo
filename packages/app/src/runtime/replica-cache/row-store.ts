import type { ReplicaDirectoryRowKind } from "./row-store-schema";

export { REPLICA_ROW_STORE_SCHEMA_VERSION, REPLICA_SINGLETON_ROW_ID } from "./row-store-schema";

export type ReplicaRowKind = ReplicaDirectoryRowKind | "accounts" | "timeline" | "sync";

export interface ReplicaRowKey {
  serverId: string;
  kind: ReplicaRowKind;
  id: string;
}

export interface ReplicaRow extends ReplicaRowKey {
  payload: string;
}

export interface ReplicaRowChanges {
  upserts: ReplicaRow[];
  deletes: ReplicaRowKey[];
}

export interface ReplicaRowApplyOptions {
  // Hosts whose whole directory these changes replace. Passing the option, even empty, asks a
  // shared store to reject directory changes for hosts another connection rewrote since.
  directoryBaselines?: ReadonlySet<string>;
}

// What a stored row costs without its payload: the cache budgets on this and never holds payloads.
export interface ReplicaRowSize extends ReplicaRowKey {
  // UTF-8 byte length of the payload.
  bytes: number;
}

export interface ReplicaHostIndex {
  serverId: string;
  rows: ReplicaRowSize[];
}

export interface ReplicaRowStore {
  open(): Promise<void>;
  read(
    serverId: string,
    kinds: readonly ReplicaRowKind[],
    ids?: readonly string[],
  ): Promise<ReplicaRow[]>;
  /**
   * Synchronous read when the store is already open and can answer safely without waiting on an
   * incompatible write. Returns `undefined` when unavailable (uninitialized, closed, cleared,
   * host mutation in flight, non-WAL write in flight, or read error) so callers fall back to
   * `read()`.
   */
  readSync?(
    serverId: string,
    kinds: readonly ReplicaRowKind[],
    ids?: readonly string[],
  ): ReplicaRow[] | undefined;
  // Every stored row's key and payload size, grouped by host, read without loading payloads.
  readIndex(): Promise<ReplicaHostIndex[]>;
  // Shared stores can reject directory deltas that no longer match their baseline.
  // Return the accepted changes when they differ from the requested changes.
  apply(
    changes: ReplicaRowChanges,
    options?: ReplicaRowApplyOptions,
  ): Promise<ReplicaRowChanges | void>;
  deleteHost(serverId: string): Promise<void>;
  renameHost(oldServerId: string, newServerId: string): Promise<void>;
  clear(): Promise<void>;
  close?(): Promise<void>;
}
