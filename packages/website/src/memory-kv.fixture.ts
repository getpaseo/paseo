/** In-memory stand-in for the website KV namespace, covering the calls the website makes. */
export function memoryKv(now = () => Date.now()): KVNamespace & { values: Map<string, string> } {
  const values = new Map<string, string>();
  const expiresAt = new Map<string, number>();
  const kv = {
    values,
    get: async (key: string, options?: { type?: string }) => {
      if (now() >= (expiresAt.get(key) ?? Infinity)) values.delete(key);
      const value = values.get(key) ?? null;
      return options?.type === "json" && value !== null ? JSON.parse(value) : value;
    },
    put: async (key: string, value: string, options?: { expirationTtl?: number }) => {
      values.set(key, value);
      expiresAt.set(key, options?.expirationTtl ? now() + options.expirationTtl * 1000 : Infinity);
    },
  };
  return kv as unknown as KVNamespace & { values: Map<string, string> };
}
