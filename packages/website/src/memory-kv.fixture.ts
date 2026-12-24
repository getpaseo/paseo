/** The slice of Workers KV the website cache uses, including expiry, held in memory. */
export function memoryKv(): KVNamespace {
  const entries = new Map<string, { value: string; expiresAt: number }>();
  return {
    async get(key: string) {
      const entry = entries.get(key);
      if (!entry || entry.expiresAt <= Date.now()) return null;
      return JSON.parse(entry.value) as unknown;
    },
    async put(key: string, value: string, options?: { expirationTtl?: number }) {
      const ttlMs = (options?.expirationTtl ?? Number.POSITIVE_INFINITY) * 1000;
      entries.set(key, { value, expiresAt: Date.now() + ttlMs });
    },
  } as unknown as KVNamespace;
}
