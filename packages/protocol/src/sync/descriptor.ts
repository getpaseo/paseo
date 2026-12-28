// Zero-Zod sync contract. @getpaseo/client and thin CLI commands import this module at startup,
// so it must never import zod or ../messages.js at runtime. Wire schemas live in ./schemas.ts.

/** Where a subscriber left off: the partition's epoch and the last sequence it applied. */
export interface SyncCursor {
  epoch: string;
  afterSeq: number;
}

/** Present on a request that also opens a live subscription. The host assigns the ID. */
export interface SyncSubscribe {
  subscriptionId?: string;
}

export type SyncPageDirection = "tail" | "after" | "before";

/** Paging for streams whose history is too large to send at once. Collections ignore it. */
export interface SyncPageRequest {
  direction: SyncPageDirection;
  /** Sequence the page starts after (`after`) or ends before (`before`). */
  cursor?: number;
  limit?: number;
  /** Extend the page so it never splits an agent turn. */
  wholeTurns?: boolean;
}

/** Why the host answered with a snapshot instead of the changes since the cursor. */
export type SyncSnapshotReason =
  | "no_cursor"
  | "epoch_changed"
  | "cursor_expired"
  | "changes_too_large";

export interface SyncResponseMeta {
  mode: "snapshot" | "changes";
  epoch: string;
  /** The response reflects every change through this sequence. */
  headSeq: number;
  /** Oldest sequence the response covers, for streams that page backwards. */
  startSeq?: number;
  hasOlder?: boolean;
  /** More changes follow `headSeq`; ask for the next `after` page. */
  hasNewer?: boolean;
  reason?: SyncSnapshotReason;
}

export interface VersionedItem<T> {
  seq: number;
  value: T;
}

export interface VersionedRemoval {
  id: string;
  seq: number;
}

export interface SyncCollectionSnapshot<TItem, TMeta = null> {
  items: VersionedItem<TItem>[];
  meta: TMeta;
}

/** Changes to a collection. Live updates carry the same shape as catch-up responses. */
export interface SyncCollectionDelta<TItem, TMeta = null> {
  upserts: VersionedItem<TItem>[];
  removals: VersionedRemoval[];
  /** Present only when the collection's metadata changed. */
  meta?: TMeta;
}

export interface SyncRequest<TArgs, TPage = SyncPageRequest> {
  requestId: string;
  args: TArgs;
  subscribe?: SyncSubscribe;
  sync?: SyncCursor;
  page?: TPage;
}

const SYNC_ERROR_CODES = ["not_found", "forbidden"] as const;

/** Why the host refuses a partition. A client discards what it cached for it. */
export type SyncErrorCode = (typeof SYNC_ERROR_CODES)[number];

export function isSyncErrorCode(code: string | undefined): code is SyncErrorCode {
  return SYNC_ERROR_CODES.some((known) => known === code);
}

export interface SyncResponsePayload<TSnapshot, TDelta> {
  requestId: string;
  subscriptionId?: string;
  sync?: SyncResponseMeta;
  snapshot?: TSnapshot;
  delta?: TDelta;
  error: string | null;
  /** A `SyncErrorCode` on a refusal. An error with no code, or one not known, is worth retrying. */
  errorCode?: string;
}

export interface SyncUpdatePayload<TLive> {
  subscriptionId?: string;
  epoch: string;
  /**
   * Sequence of the previous update this subscription received, or the response's `headSeq`.
   * A subscriber whose cursor is behind `prevSeq` missed an update and must catch up.
   */
  prevSeq: number;
  seq: number;
  event: TLive;
}

/** Type-only record of what a resource carries on the wire. Never present at runtime. */
export interface SyncWireTypes<TArgs, TSnapshot, TDelta, TLive, TPage> {
  args: TArgs;
  snapshot: TSnapshot;
  delta: TDelta;
  live: TLive;
  page: TPage;
}

/** What every synced resource shares: its message names, its partition key and its wire types. */
export interface SyncResource<
  TPrefix extends string = string,
  TArgs = unknown,
  TSnapshot = unknown,
  TDelta = unknown,
  TLive = unknown,
  TPage = SyncPageRequest,
> {
  readonly prefix: TPrefix;
  readonly requestType: `${TPrefix}.sync.request`;
  readonly responseType: `${TPrefix}.sync.response`;
  readonly updateType: `${TPrefix}.update`;
  /** Identifies one partition. Equal keys share one host subscription and one client cache entry. */
  key(args: TArgs): string;
  /**
   * Never present at runtime. A method so its type is bivariant, like `key`: a resource stays
   * assignable to the `SyncDescriptor` union that generic code accepts.
   */
  __wire?(wire: SyncWireTypes<TArgs, TSnapshot, TDelta, TLive, TPage>): void;
}

/** A resource whose state and event shapes are its own; clients fold it with a reducer. */
export interface SyncStreamDescriptor<
  TPrefix extends string = string,
  TArgs = unknown,
  TSnapshot = unknown,
  TDelta = unknown,
  TLive = unknown,
  TPage = SyncPageRequest,
> extends SyncResource<TPrefix, TArgs, TSnapshot, TDelta, TLive, TPage> {
  readonly kind: "stream";
}

/** A keyed set of items plus optional metadata. Clients fold it without a custom reducer. */
export interface SyncCollectionDescriptor<
  TPrefix extends string = string,
  TArgs = unknown,
  TItem = unknown,
  TMeta = null,
> extends SyncResource<
  TPrefix,
  TArgs,
  SyncCollectionSnapshot<TItem, TMeta>,
  SyncCollectionDelta<TItem, TMeta>,
  SyncCollectionDelta<TItem, TMeta>,
  SyncPageRequest
> {
  readonly kind: "collection";
  itemId(item: TItem): string;
  /** Client-side order of `items`. Without it, items keep the order the host first sent them. */
  compare?(left: TItem, right: TItem): number;
}

export type SyncDescriptor =
  | SyncStreamDescriptor<string, never, unknown, unknown, unknown, unknown>
  | SyncCollectionDescriptor<string, never, unknown, unknown>;

type WireOf<TResource> = TResource extends { __wire?(wire: infer TWire): void } ? TWire : never;
export type SyncArgsOf<TResource> = WireOf<TResource> extends { args: infer T } ? T : never;
export type SyncSnapshotOf<TResource> = WireOf<TResource> extends { snapshot: infer T } ? T : never;
export type SyncDeltaOf<TResource> = WireOf<TResource> extends { delta: infer T } ? T : never;
export type SyncLiveOf<TResource> = WireOf<TResource> extends { live: infer T } ? T : never;
export type SyncPageOf<TResource> = WireOf<TResource> extends { page: infer T } ? T : never;

function messageTypes<const TPrefix extends string>(prefix: TPrefix) {
  return {
    prefix,
    requestType: `${prefix}.sync.request` as const,
    responseType: `${prefix}.sync.response` as const,
    updateType: `${prefix}.update` as const,
  };
}

export function defineSyncStream<
  const TPrefix extends string,
  TArgs,
  TSnapshot,
  TDelta,
  TLive,
  TPage = SyncPageRequest,
>(options: {
  prefix: TPrefix;
  key: (args: TArgs) => string;
}): SyncStreamDescriptor<TPrefix, TArgs, TSnapshot, TDelta, TLive, TPage> {
  return { kind: "stream", ...messageTypes(options.prefix), key: options.key };
}

export function defineSyncCollection<
  const TPrefix extends string,
  TArgs,
  TItem,
  TMeta = null,
>(options: {
  prefix: TPrefix;
  key: (args: TArgs) => string;
  itemId: (item: TItem) => string;
  compare?: (left: TItem, right: TItem) => number;
}): SyncCollectionDescriptor<TPrefix, TArgs, TItem, TMeta> {
  return {
    kind: "collection",
    ...messageTypes(options.prefix),
    key: options.key,
    itemId: options.itemId,
    ...(options.compare ? { compare: options.compare } : {}),
  };
}
