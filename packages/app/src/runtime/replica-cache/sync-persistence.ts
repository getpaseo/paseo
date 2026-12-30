import type { PersistedSyncState, SyncPersistence } from "@getpaseo/client";
import { parseSyncPartitionKey } from "@getpaseo/client/internal/sync-partition-codec";
import type {
  SyncCollectionSnapshot,
  SyncCursor,
  VersionedItem,
} from "@getpaseo/protocol/sync/descriptor";
import {
  AgentQueueCollection,
  ArchivedAgentHead,
  ArchivedWorkspaceHead,
  LiveHeartbeatCollection,
} from "@getpaseo/protocol/sync/resources";
import { replicaPayloadBytes } from "./payload-bytes";
import type { ReplicaCache } from "./index";

/** Maximum UTF-8 byte length of a single persisted `"sync"` row payload. */
export const MAX_SYNC_ROW_BYTES = 2 * 1024 * 1024;

/** Opt-in persistence policy for one synced collection prefix. */
export interface SyncPersistenceResourceSpec {
  readonly max: number;
  readonly deleteWhenEmpty?: boolean;
  readonly isValidMeta: (meta: unknown) => boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isArchiveHeadMeta(meta: unknown): boolean {
  return isRecord(meta) && typeof meta.hasOlder === "boolean" && typeof meta.complete === "boolean";
}

/**
 * Resources opted into disposable on-device `"sync"` persistence. Unlisted prefixes are never
 * stored, and any stored `"sync"` row whose prefix is missing here is purged on index load.
 */
export const SYNC_PERSIST_RESOURCES: ReadonlyMap<string, SyncPersistenceResourceSpec> = new Map<
  string,
  SyncPersistenceResourceSpec
>([
  [
    AgentQueueCollection.prefix,
    {
      max: 50,
      deleteWhenEmpty: true,
      isValidMeta: (meta) => isRecord(meta) && typeof meta.held === "boolean",
    },
  ],
  [ArchivedAgentHead.prefix, { max: 50, isValidMeta: isArchiveHeadMeta }],
  [ArchivedWorkspaceHead.prefix, { max: 1, isValidMeta: isArchiveHeadMeta }],
  [LiveHeartbeatCollection.prefix, { max: 1, isValidMeta: (meta) => meta === null }],
]);

/** Stored JSON payload for a `(serverId, "sync", partitionKey)` row. */
export interface StoredSyncRow {
  build: string;
  accountId: string | null;
  cursor: SyncCursor;
  hasOlder: boolean;
  items: VersionedItem<unknown>[];
  meta: unknown;
}

/** Validated cached sync collection partition ready for hydration or resume. */
export interface CachedSyncEntry {
  accountId: string | null;
  /** `null` when saved by a different build so UI paints `stale` while requesting a fresh snapshot. */
  cursor: SyncCursor | null;
  hasOlder: boolean;
  state: SyncCollectionSnapshot<unknown, unknown>;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isSyncCursor(value: unknown): value is SyncCursor {
  return isRecord(value) && typeof value.epoch === "string" && isNonNegativeInt(value.afterSeq);
}

function isVersionedItem(value: unknown): value is VersionedItem<unknown> {
  return isRecord(value) && isNonNegativeInt(value.seq) && "value" in value;
}

function isStoredSyncRow(value: unknown): value is StoredSyncRow {
  return (
    isRecord(value) &&
    typeof value.build === "string" &&
    (value.accountId === null || typeof value.accountId === "string") &&
    isSyncCursor(value.cursor) &&
    typeof value.hasOlder === "boolean" &&
    Array.isArray(value.items) &&
    value.items.every(isVersionedItem) &&
    "meta" in value
  );
}

/** Extracts the resource prefix using the client's partition key codec. */
export function parseSyncPartitionPrefix(partitionKey: string): string | null {
  return parseSyncPartitionKey(partitionKey)?.prefix ?? null;
}

/**
 * Validates a stored `"sync"` row envelope. Returns `null` on invalid JSON or broken envelope
 * (never throws). When `build !== appVersion`, keeps items so the UI can paint `stale`
 * immediately, but strips the cursor so the host sends one fresh snapshot.
 */
export function parseStoredSyncRow(
  payload: string,
  spec: SyncPersistenceResourceSpec,
  appVersion: string,
): CachedSyncEntry | null {
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!isStoredSyncRow(raw) || !spec.isValidMeta(raw.meta)) return null;
  const canResume = appVersion.length > 0 && raw.build === appVersion;
  return {
    accountId: raw.accountId,
    cursor: canResume ? raw.cursor : null,
    hasOlder: raw.hasOlder,
    state: { items: raw.items, meta: raw.meta },
  };
}

/**
 * Reads only the `accountId` field from a stored `"sync"` row payload. Returns `undefined` when
 * the payload is unreadable so account reconciliation deletes corrupt rows too.
 */
export function parseStoredSyncRowAccountId(payload: string): string | null | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (!isRecord(raw)) return undefined;
  return raw.accountId === null || typeof raw.accountId === "string" ? raw.accountId : undefined;
}

/**
 * Encodes a sync entry into its stored JSON string, or `null` when it exceeds `MAX_SYNC_ROW_BYTES`.
 */
export function serializeStoredSyncRow(entry: CachedSyncEntry, appVersion: string): string | null {
  if (!entry.cursor) return null;
  const row: StoredSyncRow = {
    build: appVersion,
    accountId: entry.accountId,
    cursor: entry.cursor,
    hasOlder: entry.hasOlder,
    items: entry.state.items,
    meta: entry.state.meta,
  };
  const payload = JSON.stringify(row);
  if (replicaPayloadBytes(payload) > MAX_SYNC_ROW_BYTES) return null;
  return payload;
}

function isCollectionSnapshot(value: unknown): value is SyncCollectionSnapshot<unknown, unknown> {
  return isRecord(value) && Array.isArray(value.items) && "meta" in value;
}

/** Projects a cached `"sync"` entry into `@getpaseo/client`'s persisted hydration envelope. */
export function toPersistedSyncState(entry: CachedSyncEntry): PersistedSyncState<unknown> {
  return {
    cursor: entry.cursor,
    state: entry.state,
    hasOlder: entry.hasOlder,
  };
}

/**
 * Adapts `ReplicaCache` to `@getpaseo/client`'s `SyncPersistence` interface for one host.
 * `save` and `delete` enqueue synchronously onto `ReplicaCache` so call order per key is preserved
 * before the debounced persist timer flushes.
 */
export function createReplicaSyncPersistence(options: {
  replicaCache: ReplicaCache;
  getServerId: () => string | null | undefined;
  getAccountId: () => string | null;
}): SyncPersistence {
  const { replicaCache, getServerId, getAccountId } = options;
  return {
    load(key) {
      const serverId = getServerId();
      if (!serverId) return null;
      const sync = replicaCache.readSyncRowSync(serverId, key);
      if (sync !== undefined) return sync ? toPersistedSyncState(sync) : null;
      return replicaCache
        .readSyncRow(serverId, key)
        .then((row) => (row ? toPersistedSyncState(row) : null));
    },
    save(key, value) {
      const serverId = getServerId();
      if (!serverId || !isCollectionSnapshot(value.state)) return;
      replicaCache.commitSyncRow(serverId, key, {
        accountId: getAccountId(),
        cursor: value.cursor,
        hasOlder: value.hasOlder,
        state: value.state,
      });
    },
    delete(key) {
      const serverId = getServerId();
      if (!serverId) return;
      replicaCache.deleteSyncRow(serverId, key);
    },
  };
}
