import { z } from "zod";
import {
  canonicalScopeKey,
  createSyncedResourceDescriptor,
  type SyncedResourceCursor,
  type SyncedResourceDescriptor,
  type SyncedResourceSubscribe,
  type SyncedResourceSyncMeta,
} from "./synced-resource-descriptor.js";

export {
  canonicalScopeKey,
  createSyncedResourceDescriptor,
  type SyncedResourceCursor,
  type SyncedResourceDescriptor,
  type SyncedResourceSubscribe,
  type SyncedResourceSyncMeta,
};

export const SyncedResourceCursorSchema = z.object({
  generation: z.string(),
  afterSeq: z.number().int().nonnegative(),
});

export const SyncedResourceSubscribeSchema = z.object({
  subscriptionId: z.string().optional(),
});

export const SyncedResourceSyncMetaSchema = z.object({
  mode: z.enum(["snapshot", "unchanged"]),
  generation: z.string(),
  seq: z.number().int().nonnegative(),
});

export type SyncedResourceScopeShape = z.ZodRawShape;

export type SyncedResourceScope<TScope extends SyncedResourceScopeShape> = z.infer<
  z.ZodObject<TScope>
>;

export type SyncedResourceValue<TValue extends z.ZodTypeAny> = z.infer<TValue>;

export function defineSyncedResource<
  const TPrefix extends string,
  TScope extends SyncedResourceScopeShape,
  TValue extends z.ZodTypeAny,
>(options: { prefix: TPrefix; scope: TScope; value: TValue }) {
  const { prefix, scope, value } = options;
  const scopeKeys = Object.keys(scope) as unknown as ReadonlyArray<
    keyof SyncedResourceScope<TScope> & string
  >;
  const descriptor = createSyncedResourceDescriptor<
    TPrefix,
    SyncedResourceScope<TScope>,
    SyncedResourceValue<TValue>
  >({
    prefix,
    scopeKeys,
  });

  const requestSchema = z.object({
    type: z.literal(descriptor.requestType),
    requestId: z.string(),
    ...scope,
    subscribe: SyncedResourceSubscribeSchema.optional(),
    sync: SyncedResourceCursorSchema.optional(),
  });

  const responseSchema = z.object({
    type: z.literal(descriptor.responseType),
    payload: z.object({
      requestId: z.string(),
      subscriptionId: z.string().optional(),
      ...scope,
      sync: SyncedResourceSyncMetaSchema.optional(),
      data: value.optional(),
      error: z.string().nullable(),
    }),
  });

  const updateSchema = z.object({
    type: z.literal(descriptor.updateType),
    payload: z.object({
      subscriptionId: z.string().optional(),
      ...scope,
      generation: z.string(),
      seq: z.number().int().nonnegative(),
      data: value,
    }),
  });

  return {
    ...descriptor,
    scope,
    value,
    requestSchema,
    responseSchema,
    updateSchema,
  };
}

export type SyncedResourceDefinition<
  TPrefix extends string = string,
  TScope extends SyncedResourceScopeShape = SyncedResourceScopeShape,
  TValue extends z.ZodTypeAny = z.ZodTypeAny,
> = ReturnType<typeof defineSyncedResource<TPrefix, TScope, TValue>>;
