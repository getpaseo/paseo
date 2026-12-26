import {
  parseSyncPartitionKey,
  type PersistedSyncState,
  type SyncPersistence,
} from "@getpaseo/client";
import {
  AgentQueueCollection,
  AgentQueueMetaSchema,
  ArchivedAgentHead,
  ArchivedAgentHeadItemSchema,
  ArchivedWorkspaceHead,
  ArchivedWorkspaceHeadItemSchema,
  ArchiveHeadMetaSchema,
  LiveHeartbeatCollection,
  QueuedAgentMessagePayloadSchema,
} from "@getpaseo/protocol/messages";
import { ScheduleSummarySchema } from "@getpaseo/protocol/schedule/types";
import type {
  SyncCollectionSnapshot,
  SyncCursor,
  VersionedItem,
} from "@getpaseo/protocol/sync/descriptor";
import { SyncCursorSchema, versionedItemSchema } from "@getpaseo/protocol/sync/schemas";
import { z } from "zod";
import { replicaPayloadBytes } from "./payload-bytes";
import type { ReplicaCache } from "./index";

/** Maximum UTF-8 byte length of a single persisted `"sync"` row payload. */
export const MAX_SYNC_ROW_BYTES = 2 * 1024 * 1024;

/** Opt-in persistence policy for one synced collection prefix. */
export interface SyncPersistenceResourceSpec<TItem = unknown, TMeta = unknown> {
  readonly item: z.ZodType<TItem>;
  readonly meta: z.ZodType<TMeta>;
  readonly max: number;
  readonly deleteWhenEmpty?: boolean;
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
      item: QueuedAgentMessagePayloadSchema,
      meta: AgentQueueMetaSchema,
      max: 50,
      deleteWhenEmpty: true,
    },
  ],
  [
    ArchivedAgentHead.prefix,
    {
      item: ArchivedAgentHeadItemSchema,
      meta: ArchiveHeadMetaSchema,
      max: 50,
    },
  ],
  [
    ArchivedWorkspaceHead.prefix,
    {
      item: ArchivedWorkspaceHeadItemSchema,
      meta: ArchiveHeadMetaSchema,
      max: 1,
    },
  ],
  [
    LiveHeartbeatCollection.prefix,
    {
      item: ScheduleSummarySchema,
      meta: z.null(),
      max: 1,
    },
  ],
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

const AccountIdEnvelopeSchema = z.object({
  accountId: z.string().nullable(),
});

const rowSchemas = new WeakMap<SyncPersistenceResourceSpec, z.ZodType<StoredSyncRow>>();

function schemaForSpec(spec: SyncPersistenceResourceSpec): z.ZodType<StoredSyncRow> {
  let schema = rowSchemas.get(spec);
  if (!schema) {
    schema = z.object({
      build: z.string(),
      accountId: z.string().nullable(),
      cursor: SyncCursorSchema,
      hasOlder: z.boolean(),
      items: z.array(versionedItemSchema(spec.item)),
      meta: spec.meta,
    }) as z.ZodType<StoredSyncRow>;
    rowSchemas.set(spec, schema);
  }
  return schema;
}

/** Extracts the resource prefix using the client's partition key codec. */
export function parseSyncPartitionPrefix(partitionKey: string): string | null {
  return parseSyncPartitionKey(partitionKey)?.prefix ?? null;
}

/**
 * Validates a stored `"sync"` row payload against its resource spec. Returns `null` on invalid
 * JSON or schema mismatch (never throws). When `build !== appVersion`, keeps items so the UI can
 * paint `stale` immediately, but strips the cursor so the host sends one fresh snapshot.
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
  const parsed = schemaForSpec(spec).safeParse(raw);
  if (!parsed.success) return null;
  const row = parsed.data;
  const canResume = appVersion.length > 0 && row.build === appVersion;
  return {
    accountId: row.accountId,
    cursor: canResume ? row.cursor : null,
    hasOlder: row.hasOlder,
    state: { items: row.items, meta: row.meta },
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
  const parsed = AccountIdEnvelopeSchema.safeParse(raw);
  return parsed.success ? parsed.data.accountId : undefined;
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
  return (
    typeof value === "object" &&
    value !== null &&
    "items" in value &&
    Array.isArray((value as { items: unknown }).items) &&
    "meta" in value
  );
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
