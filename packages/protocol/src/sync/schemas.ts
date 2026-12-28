import { z } from "zod";
import type {
  SyncCollectionDescriptor,
  SyncPageRequest,
  SyncStreamDescriptor,
} from "./descriptor.js";

// Wire schemas stay structural (no transform/catch/preprocess) so zod-aot can compile them.
// See docs/protocol-compatibility.md.

const seq = () => z.number().int().nonnegative();

export const SyncCursorSchema = z.object({
  epoch: z.string(),
  afterSeq: seq(),
});

export const SyncSubscribeSchema = z.object({
  subscriptionId: z.string().optional(),
});

export const SyncPageRequestSchema = z.object({
  direction: z.enum(["tail", "after", "before"]),
  cursor: seq().optional(),
  limit: z.number().int().positive().optional(),
  wholeTurns: z.boolean().optional(),
});

export const SyncResponseMetaSchema = z.object({
  mode: z.enum(["snapshot", "changes"]),
  epoch: z.string(),
  headSeq: seq(),
  startSeq: seq().optional(),
  hasOlder: z.boolean().optional(),
  hasNewer: z.boolean().optional(),
  reason: z.enum(["no_cursor", "epoch_changed", "cursor_expired", "changes_too_large"]).optional(),
});

export const VersionedRemovalSchema = z.object({
  id: z.string(),
  seq: seq(),
});

export function versionedItemSchema<TItem extends z.ZodType>(item: TItem) {
  return z.object({ seq: seq(), value: item });
}

interface SyncMessageNames<TPrefix extends string> {
  readonly requestType: `${TPrefix}.sync.request`;
  readonly responseType: `${TPrefix}.sync.response`;
  readonly updateType: `${TPrefix}.update`;
}

function buildSyncSchemas<
  TPrefix extends string,
  TArgs extends z.ZodType,
  TSnapshot extends z.ZodType,
  TDelta extends z.ZodType,
  TLive extends z.ZodType,
  TPage extends z.ZodType,
>(options: {
  resource: SyncMessageNames<TPrefix>;
  args: TArgs;
  snapshot: TSnapshot;
  delta: TDelta;
  live: TLive;
  page: TPage;
}) {
  const { resource, args, snapshot, delta, live, page } = options;
  return {
    request: z.object({
      type: z.literal(resource.requestType),
      requestId: z.string(),
      args,
      subscribe: SyncSubscribeSchema.optional(),
      sync: SyncCursorSchema.optional(),
      page: page.optional(),
    }),
    response: z.object({
      type: z.literal(resource.responseType),
      payload: z.object({
        requestId: z.string(),
        subscriptionId: z.string().optional(),
        sync: SyncResponseMetaSchema.optional(),
        snapshot: snapshot.optional(),
        delta: delta.optional(),
        error: z.string().nullable(),
        // Open, so a code added later does not make an older client reject the response.
        errorCode: z.string().optional(),
      }),
    }),
    update: z.object({
      type: z.literal(resource.updateType),
      payload: z.object({
        subscriptionId: z.string().optional(),
        epoch: z.string(),
        prevSeq: seq(),
        seq: seq(),
        event: live,
      }),
    }),
  };
}

/** Request, response and update schemas for a stream resource. */
export function defineSyncStreamSchemas<
  TPrefix extends string,
  TArgs extends z.ZodType,
  TSnapshot extends z.ZodType,
  TDelta extends z.ZodType,
  TLive extends z.ZodType,
  TPage extends z.ZodType = typeof SyncPageRequestSchema,
>(options: {
  resource: SyncStreamDescriptor<
    TPrefix,
    z.output<TArgs>,
    z.output<TSnapshot>,
    z.output<TDelta>,
    z.output<TLive>,
    z.output<TPage>
  >;
  args: TArgs;
  snapshot: TSnapshot;
  delta: TDelta;
  live: TLive;
  page?: TPage;
}) {
  return buildSyncSchemas({
    ...options,
    page: options.page ?? (SyncPageRequestSchema as z.ZodType as TPage),
  });
}

/** Request, response and update schemas for a collection resource. Updates carry deltas. */
export function defineSyncCollectionSchemas<
  TPrefix extends string,
  TArgs extends z.ZodType,
  TItem extends z.ZodType,
  TMeta extends z.ZodType = z.ZodNull,
>(options: {
  resource: SyncCollectionDescriptor<TPrefix, z.output<TArgs>, z.output<TItem>, z.output<TMeta>>;
  args: TArgs;
  item: TItem;
  /** Collections without metadata send `meta: null`. */
  meta?: TMeta;
}) {
  const { resource, args, item } = options;
  const meta = options.meta ?? (z.null() as z.ZodType as TMeta);
  const upserts = z.array(versionedItemSchema(item));
  const delta = z.object({
    upserts,
    removals: z.array(VersionedRemovalSchema),
    meta: meta.optional(),
  });
  return buildSyncSchemas({
    resource,
    args,
    snapshot: z.object({ items: upserts, meta }),
    delta,
    live: delta,
    page: SyncPageRequestSchema satisfies z.ZodType<SyncPageRequest>,
  });
}
