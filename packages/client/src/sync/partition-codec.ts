import type { SyncDescriptor, SyncResponseMeta } from "@getpaseo/protocol/sync/descriptor";
import type { SyncReducer } from "./reducer.js";
import type { PersistedSyncState } from "./registry.js";

/** Builds the canonical storage and registry key for one synced resource partition. */
export function formatSyncPartitionKey(
  resource: Pick<SyncDescriptor, "prefix" | "key">,
  args: unknown,
): string {
  return JSON.stringify([resource.prefix, (resource.key as (input: unknown) => string)(args)]);
}

/** Parses a partition key produced by `formatSyncPartitionKey`, or returns `null` if invalid. */
export function parseSyncPartitionKey(
  partitionKey: string,
): { prefix: string; key: string } | null {
  try {
    const parsed: unknown = JSON.parse(partitionKey);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string"
    ) {
      return { prefix: parsed[0], key: parsed[1] };
    }
  } catch {
    // Malformed partition key.
  }
  return null;
}

/** Encodes a synced view into its persisted form using `reducer.toSnapshot` when provided. */
export function encodePersistedSyncState<TState>(
  reducer: Pick<SyncReducer<unknown, unknown, unknown, TState>, "toSnapshot">,
  view: PersistedSyncState<TState>,
): PersistedSyncState<unknown> {
  return {
    cursor: view.cursor,
    state: reducer.toSnapshot ? reducer.toSnapshot(view.state) : view.state,
    hasOlder: view.hasOlder,
    ...(view.startSeq !== undefined ? { startSeq: view.startSeq } : {}),
  };
}

/**
 * Restores a persisted sync entry into reducer state using the entry's saved cursor metadata,
 * so live registry hydration and pre-handshake app hydration share one decoding contract.
 */
export function decodePersistedSyncState<TState>(
  reducer: Pick<SyncReducer<unknown, unknown, unknown, TState>, "applySnapshot" | "toSnapshot">,
  persisted: PersistedSyncState<unknown>,
): TState {
  if (!reducer.toSnapshot) return persisted.state as TState;
  const meta: SyncResponseMeta = {
    mode: "snapshot",
    epoch: persisted.cursor.epoch,
    headSeq: persisted.cursor.afterSeq,
    hasOlder: persisted.hasOlder,
    ...(persisted.startSeq !== undefined ? { startSeq: persisted.startSeq } : {}),
  };
  return reducer.applySnapshot(persisted.state, meta);
}
