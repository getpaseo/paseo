export interface SyncedResourceCursor {
  generation: string;
  afterSeq: number;
}

export interface SyncedResourceSubscribe {
  subscriptionId?: string;
}

export interface SyncedResourceSyncMeta {
  mode: "snapshot" | "unchanged";
  generation: string;
  seq: number;
}

export interface SyncedResourceDescriptor<
  TPrefix extends string = string,
  TScope extends Record<string, unknown> = Record<string, unknown>,
  TValue = unknown,
> {
  readonly prefix: TPrefix;
  readonly scopeKeys: ReadonlyArray<keyof TScope & string>;
  readonly requestType: `${TPrefix}.list.request`;
  readonly responseType: `${TPrefix}.list.response`;
  readonly updateType: `${TPrefix}.update`;
  scopeKey(input: TScope): string;
  pickScope(input: TScope): TScope;
  /** Phantom type witness so callers infer TValue without importing runtime Zod schemas. */
  readonly __valueType?: TValue;
}

export function canonicalScopeKey(scope: Record<string, unknown>): string {
  const entries = Object.keys(scope)
    .filter((key) => scope[key] !== undefined)
    .sort()
    .map((key) => [key, scope[key]] as const);
  return JSON.stringify(entries);
}

export function createSyncedResourceDescriptor<
  const TPrefix extends string,
  TScope extends Record<string, unknown>,
  TValue,
>(options: {
  prefix: TPrefix;
  scopeKeys: ReadonlyArray<keyof TScope & string>;
}): SyncedResourceDescriptor<TPrefix, TScope, TValue> {
  const { prefix, scopeKeys } = options;
  const requestType = `${prefix}.list.request` as `${TPrefix}.list.request`;
  const responseType = `${prefix}.list.response` as `${TPrefix}.list.response`;
  const updateType = `${prefix}.update` as `${TPrefix}.update`;

  return {
    prefix,
    scopeKeys,
    requestType,
    responseType,
    updateType,
    scopeKey(input: TScope): string {
      return canonicalScopeKey(input);
    },
    pickScope(input: TScope): TScope {
      const picked: Record<string, unknown> = {};
      for (const key of scopeKeys) {
        const val = input[key];
        if (val !== undefined) picked[key] = val;
      }
      return picked as TScope;
    },
  };
}
