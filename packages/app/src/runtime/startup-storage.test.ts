import { describe, expect, it, vi } from "vitest";
import { createStartupStorage, type StartupAsyncStorageBackend } from "./startup-storage";

function createMemoryBackend(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  const getItem = vi.fn(async (key: string) => map.get(key) ?? null);
  const setItem = vi.fn(async (key: string, value: string) => {
    map.set(key, value);
  });
  const removeItem = vi.fn(async (key: string) => {
    map.delete(key);
  });
  const multiGet = vi.fn(async (keys: readonly string[]) =>
    keys.map((key) => [key, map.get(key) ?? null] as const),
  );
  const backend: StartupAsyncStorageBackend = {
    getItem,
    setItem,
    removeItem,
    multiGet,
  };
  return { map, backend, getItem, setItem, removeItem, multiGet };
}

describe("createStartupStorage", () => {
  it("serves prefetched startup keys from a single multiGet call and consumes each key once", async () => {
    const { map, backend, getItem, multiGet } = createMemoryBackend({
      a: "one",
      b: "two",
    });
    const storage = createStartupStorage(backend);

    storage.prefetch(["a", "b", "missing"]);

    const [a, b, missing] = await Promise.all([
      storage.getItem("a"),
      storage.getItem("b"),
      storage.getItem("missing"),
    ]);

    expect(a).toBe("one");
    expect(b).toBe("two");
    expect(missing).toBeNull();
    expect(multiGet).toHaveBeenCalledTimes(1);
    expect(multiGet).toHaveBeenCalledWith(["a", "b", "missing"]);
    expect(getItem).not.toHaveBeenCalled();

    // A later read must hit the live backend so cross-tab writes are never shadowed.
    map.set("a", "updated-elsewhere");
    expect(await storage.getItem("a")).toBe("updated-elsewhere");
    expect(getItem).toHaveBeenCalledExactlyOnceWith("a");
  });

  it("evicts prefetched keys on write or remove before the first read", async () => {
    const { backend, getItem } = createMemoryBackend({ a: "stale", b: "stale" });
    const storage = createStartupStorage(backend);

    storage.prefetch(["a", "b"]);
    await storage.setItem("a", "fresh");
    await storage.removeItem("b");

    expect(await storage.getItem("a")).toBe("fresh");
    expect(await storage.getItem("b")).toBeNull();
    expect(getItem).toHaveBeenCalledWith("a");
    expect(getItem).toHaveBeenCalledWith("b");
  });

  it("falls back to getItem when multiGet rejects or is unavailable", async () => {
    const { backend, getItem, multiGet } = createMemoryBackend({ a: "recovered" });
    multiGet.mockRejectedValueOnce(new Error("multiGet failed"));
    const storage = createStartupStorage(backend);

    storage.prefetch(["a"]);
    expect(await storage.getItem("a")).toBe("recovered");
    expect(getItem).toHaveBeenCalledExactlyOnceWith("a");

    const withoutMultiGet = createStartupStorage({
      getItem: backend.getItem,
      setItem: backend.setItem,
      removeItem: backend.removeItem,
    });
    withoutMultiGet.prefetch(["a"]);
    expect(await withoutMultiGet.getItem("a")).toBe("recovered");
  });

  it("drops unconsumed prefetched keys when the prefetch handle is disposed", async () => {
    const { map, backend, getItem } = createMemoryBackend({ unused: "old" });
    const storage = createStartupStorage(backend);

    const finishPrefetch = storage.prefetch(["unused"]);
    finishPrefetch();

    map.set("unused", "new");
    expect(await storage.getItem("unused")).toBe("new");
    expect(getItem).toHaveBeenCalledExactlyOnceWith("unused");
  });
});
