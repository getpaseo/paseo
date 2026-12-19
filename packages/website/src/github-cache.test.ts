import { describe, expect, it } from "vitest";
import { getBlockingColdCache } from "./github-cache";

describe("getBlockingColdCache maxStaleMs", () => {
  it("synchronously revalidates expired entries so pruned Nightly URLs are not served", async () => {
    const store = new Map<string, string>();
    const expiredAt = Date.now() - 2 * 60 * 60 * 1000;
    store.set("channels", JSON.stringify({ fetchedAt: expiredAt, value: "stale-pruned" }));
    const cache = {
      async get(key: string) {
        const raw = store.get(key);
        return raw ? JSON.parse(raw) : null;
      },
      async put(key: string, value: string) {
        store.set(key, value);
      },
    } as unknown as KVNamespace;

    const value = await getBlockingColdCache({
      context: { cache, waitUntil: () => undefined },
      key: "channels",
      isValue: (entry): entry is string => typeof entry === "string",
      fetchFresh: async () => "fresh-nightly",
      maxStaleMs: 60 * 60 * 1000,
    });

    expect(value).toBe("fresh-nightly");
    const persisted = JSON.parse(store.get("channels") ?? "{}") as {
      fetchedAt?: number;
      value?: string;
    };
    expect(persisted.value).toBe("fresh-nightly");
    expect(persisted.fetchedAt).toBeGreaterThan(expiredAt);
  });

  it("falls back to the stale entry when synchronous revalidation fails", async () => {
    const writes: string[] = [];
    const cache = {
      async get() {
        return {
          fetchedAt: Date.now() - 2 * 60 * 60 * 1000,
          value: "cached-fallback",
        };
      },
      async put(key: string) {
        writes.push(key);
      },
    } as unknown as KVNamespace;

    const value = await getBlockingColdCache({
      context: { cache, waitUntil: () => undefined },
      key: "channels",
      isValue: (entry): entry is string => typeof entry === "string",
      fetchFresh: async () => {
        throw new Error("github 503");
      },
      maxStaleMs: 60 * 60 * 1000,
    });

    expect(value).toBe("cached-fallback");
    expect(writes).toEqual([]);
  });

  it("still returns fresh links if persisting to KV fails after revalidation", async () => {
    const cache = {
      async get() {
        return {
          fetchedAt: Date.now() - 2 * 60 * 60 * 1000,
          value: "stale-pruned",
        };
      },
      async put() {
        throw new Error("kv write failed");
      },
    } as unknown as KVNamespace;

    const value = await getBlockingColdCache({
      context: { cache, waitUntil: () => undefined },
      key: "channels",
      isValue: (entry): entry is string => typeof entry === "string",
      fetchFresh: async () => "fresh-nightly",
      maxStaleMs: 60 * 60 * 1000,
    });

    expect(value).toBe("fresh-nightly");
  });
});
