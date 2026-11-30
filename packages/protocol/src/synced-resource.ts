import { z } from "zod";

export const SyncedResourceCursorSchema = z.object({
  generation: z.string(),
  afterSeq: z.number().int().nonnegative(),
});
export type SyncedResourceCursor = z.infer<typeof SyncedResourceCursorSchema>;

export const SyncedResourceSubscribeSchema = z.object({
  subscriptionId: z.string().optional(),
});
export type SyncedResourceSubscribe = z.infer<typeof SyncedResourceSubscribeSchema>;

export const SyncedResourceSyncMetaSchema = z.object({
  mode: z.enum(["snapshot", "unchanged"]),
  generation: z.string(),
  seq: z.number().int().nonnegative(),
});
export type SyncedResourceSyncMeta = z.infer<typeof SyncedResourceSyncMetaSchema>;

export type SyncedResourceScopeShape = z.ZodRawShape;

export type SyncedResourceScope<TScope extends SyncedResourceScopeShape> = z.infer<
  z.ZodObject<TScope>
>;

export type SyncedResourceValue<TValue extends z.ZodTypeAny> = z.infer<TValue>;

export function canonicalScopeKey(scope: Record<string, unknown>): string {
  const entries = Object.keys(scope)
    .filter((key) => scope[key] !== undefined)
    .sort()
    .map((key) => [key, scope[key]] as const);
  return JSON.stringify(entries);
}

export function defineSyncedResource<
  const TPrefix extends string,
  TScope extends SyncedResourceScopeShape,
  TValue extends z.ZodTypeAny,
>(options: { prefix: TPrefix; scope: TScope; value: TValue }) {
  const { prefix, scope, value } = options;
  const requestType = `${prefix}.list.request` as `${TPrefix}.list.request`;
  const responseType = `${prefix}.list.response` as `${TPrefix}.list.response`;
  const updateType = `${prefix}.update` as `${TPrefix}.update`;
  const scopeKeys = Object.keys(scope) as ReadonlyArray<keyof TScope & string>;

  const requestSchema = z.object({
    type: z.literal(requestType),
    requestId: z.string(),
    ...scope,
    subscribe: SyncedResourceSubscribeSchema.optional(),
    sync: SyncedResourceCursorSchema.optional(),
  });

  const responseSchema = z.object({
    type: z.literal(responseType),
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
    type: z.literal(updateType),
    payload: z.object({
      subscriptionId: z.string().optional(),
      ...scope,
      generation: z.string(),
      seq: z.number().int().nonnegative(),
      data: value,
    }),
  });

  return {
    prefix,
    scope,
    scopeKeys,
    value,
    requestType,
    responseType,
    updateType,
    requestSchema,
    responseSchema,
    updateSchema,
    scopeKey(input: SyncedResourceScope<TScope>): string {
      return canonicalScopeKey(input as Record<string, unknown>);
    },
    pickScope(input: SyncedResourceScope<TScope>): SyncedResourceScope<TScope> {
      const picked: Record<string, unknown> = {};
      for (const key of scopeKeys) {
        const val = (input as Record<string, unknown>)[key];
        if (val !== undefined) picked[key] = val;
      }
      return picked as SyncedResourceScope<TScope>;
    },
  };
}

export type SyncedResourceDefinition<
  TPrefix extends string = string,
  TScope extends SyncedResourceScopeShape = SyncedResourceScopeShape,
  TValue extends z.ZodTypeAny = z.ZodTypeAny,
> = ReturnType<typeof defineSyncedResource<TPrefix, TScope, TValue>>;
