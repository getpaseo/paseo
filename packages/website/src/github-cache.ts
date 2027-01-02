export const GITHUB_CACHE_TTL_MS = 5 * 60 * 1000;
/** How long a failed refresh is remembered. KV accepts no shorter expiry. */
const FAILURE_COOLDOWN_SECONDS = 60;
/** Pages render after these fetches on a cold cache; a slow GitHub must not hold them. */
export const FETCH_TIMEOUT_MS = 5000;

export interface WebsiteCacheContext {
  cache: KVNamespace | null;
  waitUntil: (promise: Promise<unknown>) => void;
}

export interface CachedValue<T> {
  fetchedAt: number;
  value: T;
}

type Validator<T> = (value: unknown) => value is T;

function isCachedValue<T>(value: unknown, isValue: Validator<T>): value is CachedValue<T> {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.fetchedAt === "number" && isValue(record.value);
}

export async function readCachedValue<T>(
  cache: KVNamespace | null,
  key: string,
  isValue: Validator<T>,
): Promise<CachedValue<T> | null> {
  if (!cache) return null;
  const cached = await cache.get(key, { cacheTtl: 60, type: "json" });
  return isCachedValue(cached, isValue) ? cached : null;
}

async function writeCachedValue<T>(
  cache: KVNamespace | null,
  key: string,
  value: T,
): Promise<void> {
  if (!cache) return;
  await cache.put(
    key,
    JSON.stringify({
      fetchedAt: Date.now(),
      value,
    }),
  );
}

interface CacheOptions<T> {
  context: WebsiteCacheContext;
  key: string;
  isValue: Validator<T>;
  fetchFresh: () => Promise<T>;
  /**
   * Optional hard freshness ceiling. Entries older than this revalidate
   * synchronously before returning (falling back to cached on fetch error).
   */
  maxStaleMs?: number;
  /**
   * After a failed fetch, fail without asking again for a minute. For rate
   * limited upstreams, where a request per page view keeps the limit exhausted.
   */
  cooldownOnFailure?: boolean;
}

function failureKey(key: string): string {
  return `${key}:failed`;
}

async function isCoolingDown<T>({ context, key, cooldownOnFailure }: CacheOptions<T>) {
  if (!cooldownOnFailure || !context.cache) return false;
  return (await context.cache.get(failureKey(key), { type: "json" })) !== null;
}

async function startCooldown<T>({ context, key, cooldownOnFailure }: CacheOptions<T>) {
  if (!cooldownOnFailure || !context.cache) return;
  try {
    await context.cache.put(failureKey(key), "true", { expirationTtl: FAILURE_COOLDOWN_SECONDS });
  } catch (error) {
    console.warn(`Cooldown write failed for ${key}`, error);
  }
}

/** Fetch a fresh value and store it. A value that cannot be stored is still returned. */
async function refresh<T>(options: CacheOptions<T>): Promise<T> {
  const { context, key, fetchFresh } = options;
  if (await isCoolingDown(options)) throw new Error(`${key} failed recently; not retrying yet`);
  let fresh: T;
  try {
    fresh = await fetchFresh();
  } catch (error) {
    await startCooldown(options);
    throw error;
  }
  try {
    await writeCachedValue(context.cache, key, fresh);
  } catch (error) {
    console.warn(`Cache write failed for ${key}; serving fresh value`, error);
  }
  return fresh;
}

function refreshInBackground<T>(options: CacheOptions<T>): void {
  options.context.waitUntil(refresh(options).catch(() => undefined));
}

/** Return the cached value, warming the cache in the background when it is empty or stale. */
export async function getNonBlockingColdCache<T>(options: CacheOptions<T>): Promise<T | null> {
  const { context, key, isValue } = options;
  if (!context.cache) return null;
  const cached = await readCachedValue(context.cache, key, isValue);
  if (!cached || Date.now() - cached.fetchedAt > GITHUB_CACHE_TTL_MS) {
    refreshInBackground(options);
  }
  return cached?.value ?? null;
}

export async function getBlockingColdCache<T>(options: CacheOptions<T>): Promise<T> {
  const { context, key, isValue, maxStaleMs } = options;
  const cached = await readCachedValue(context.cache, key, isValue);
  if (!cached) return refresh(options);

  const ageMs = Date.now() - cached.fetchedAt;
  if (maxStaleMs !== undefined && ageMs > maxStaleMs) {
    try {
      return await refresh(options);
    } catch (error) {
      console.warn(`Cache revalidation failed for ${key}; serving stale value`, error);
      return cached.value;
    }
  }
  if (ageMs > GITHUB_CACHE_TTL_MS) {
    refreshInBackground(options);
  }
  return cached.value;
}
