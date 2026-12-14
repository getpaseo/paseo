import { describe, expect, it } from "vitest";
import { Buffer } from "buffer";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import { compactProviderSnapshot } from "@getpaseo/protocol/provider-snapshot-codec";
import { createProviderSnapshotCache, type ProviderSnapshotCache } from "./provider-snapshot-cache";

const SNAPSHOT_KEY_PREFIX = "@paseo/provider-snapshot/v2:";
const SNAPSHOT_INDEX_KEY = "@paseo/provider-snapshot-index/v2";
const STORED_INDEX_KEY = "@paseo/provider-snapshot-index/v3";
function createStorage(maxSnapshotBytes = Number.POSITIVE_INFINITY) {
  const values = new Map<string, string>();
  const stats = { getAllKeysCalls: 0, snapshotsRead: [] as string[] };
  function recordRead(key: string) {
    if (key.startsWith(SNAPSHOT_KEY_PREFIX)) stats.snapshotsRead.push(key);
  }
  type Operation = "setItem" | "removeItem" | "multiRemove";
  let failure: { operation: Operation; timing: "before" | "after"; key?: string } | null = null;

  function takeFailure(operation: Operation, timing: "before" | "after", key?: string): boolean {
    if (
      failure?.operation !== operation ||
      failure.timing !== timing ||
      (failure.key !== undefined && failure.key !== key)
    ) {
      return false;
    }
    failure = null;
    return true;
  }

  return {
    values,
    stats,
    failNext(operation: Operation, timing: "before" | "after", key?: string) {
      failure = { operation, timing, key };
    },
    async getItem(key: string) {
      recordRead(key);
      return values.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      if (takeFailure("setItem", "before", key)) throw new Error("Injected setItem failure");
      if (key.startsWith(SNAPSHOT_KEY_PREFIX)) {
        const bytesWithoutReplacement = snapshotBytes(
          new Map([...values].filter(([storedKey]) => storedKey !== key)),
        );
        if (
          bytesWithoutReplacement +
            Buffer.byteLength(key, "utf8") +
            Buffer.byteLength(value, "utf8") >
          maxSnapshotBytes
        ) {
          throw new Error("Injected storage capacity failure");
        }
      }
      values.set(key, value);
      if (takeFailure("setItem", "after", key)) throw new Error("Injected setItem failure");
    },
    async removeItem(key: string) {
      if (takeFailure("removeItem", "before", key)) throw new Error("Injected removeItem failure");
      values.delete(key);
      if (takeFailure("removeItem", "after", key)) throw new Error("Injected removeItem failure");
    },
    async getAllKeys() {
      stats.getAllKeysCalls += 1;
      return [...values.keys()];
    },
    async multiGet(keys: readonly string[]) {
      keys.forEach(recordRead);
      return keys.map((key) => [key, values.get(key) ?? null] as const);
    },
    async multiRemove(keys: readonly string[]) {
      if (takeFailure("multiRemove", "before")) throw new Error("Injected multiRemove failure");
      for (const [index, key] of keys.entries()) {
        values.delete(key);
        if (index === 0 && takeFailure("multiRemove", "after")) {
          throw new Error("Injected partial multiRemove failure");
        }
      }
    },
  };
}

function snapshotEntries(label: string): ProviderSnapshotEntry[] {
  return [
    {
      provider: "pi",
      status: "ready",
      enabled: true,
      models: [
        {
          provider: "pi",
          id: label,
          label: label.repeat(20),
          thinkingOptions: [],
        },
      ],
    },
  ];
}

function snapshotBytes(values: Map<string, string>): number {
  return [...values]
    .filter(([key]) => key.startsWith(SNAPSHOT_KEY_PREFIX))
    .reduce(
      (total, [key, value]) =>
        total + Buffer.byteLength(key, "utf8") + Buffer.byteLength(value, "utf8"),
      0,
    );
}

function expectConsistentSnapshots(values: Map<string, string>): void {
  expect(values.has(SNAPSHOT_INDEX_KEY)).toBe(false);
  for (const [key, value] of values) {
    if (!key.startsWith(SNAPSHOT_KEY_PREFIX)) continue;
    const [serverId, kind] = JSON.parse(key.slice(SNAPSHOT_KEY_PREFIX.length));
    if (kind !== "cwd") continue;
    const { hash } = JSON.parse(value);
    expect(values.has(`${SNAPSHOT_KEY_PREFIX}${JSON.stringify([serverId, "hash", hash])}`)).toBe(
      true,
    );
  }
}

function writeSnapshot(
  cache: ProviderSnapshotCache,
  input: { cwd: string; label: string; generatedAt: string },
): Promise<void> {
  return cache.write({
    serverId: "server-1",
    cwd: input.cwd,
    hash: input.label,
    generatedAt: input.generatedAt,
    compactSnapshot: compactProviderSnapshot(snapshotEntries(input.label)),
  });
}

describe("provider snapshot cache", () => {
  it("normalizes duplicate model identities in live, legacy and persisted catalogs", async () => {
    const storage = createStorage();
    const entries = snapshotEntries("shared");
    const first = entries[0].models![0];
    entries[0].models!.push({ ...first, label: "Duplicate" });
    const compactSnapshot = compactProviderSnapshot(entries);
    const payload = { requestId: "catalog", generatedAt: "2026-09-01T00:00:00.000Z", entries };
    const cache = createProviderSnapshotCache(storage);
    const legacy = await cache.materialize("server-1", payload);
    expect(legacy.entries[0].models).toEqual([first]);
    const live = await cache.materialize("server-1", {
      ...payload,
      snapshotHash: "old-hash",
      compactSnapshot,
    });
    expect(live.entries[0].models).toEqual([first]);
    expect(live.compactSnapshot).toEqual(compactSnapshot);
    await cache.write({
      serverId: "server-1",
      cwd: "/repo",
      hash: "old-hash",
      generatedAt: payload.generatedAt,
      compactSnapshot,
    });
    const restarted = createProviderSnapshotCache(storage);
    const saved = await restarted.read("server-1", "/repo");
    expect(saved?.entries[0].models).toEqual([first]);
    const unchanged = await restarted.materialize("server-1", {
      ...payload,
      entries: [],
      snapshotHash: "old-hash",
      notModified: true,
    });
    expect(unchanged.entries[0].models).toEqual([first]);
    expect(unchanged.snapshotHash).toBe("old-hash");
  });

  it("removes externally lost body references and retains independent orphan bodies on reconciliation", async () => {
    const storage = createStorage();
    const cache = createProviderSnapshotCache(storage);
    await writeSnapshot(cache, {
      cwd: "/lost",
      label: "lost",
      generatedAt: "2026-09-01T00:00:00.000Z",
    });
    await writeSnapshot(cache, {
      cwd: "/orphan",
      label: "orphan",
      generatedAt: "2026-09-02T00:00:00.000Z",
    });
    storage.values.delete(`${SNAPSHOT_KEY_PREFIX}["server-1","hash","lost"]`);
    storage.values.delete(`${SNAPSHOT_KEY_PREFIX}["server-1","cwd","/orphan"]`);

    await expect(cache.read("server-1", "/lost")).resolves.toBeNull();
    expect(storage.values.has(`${SNAPSHOT_KEY_PREFIX}["server-1","cwd","/lost"]`)).toBe(false);
    const restarted = createProviderSnapshotCache(storage);
    await expect(restarted.readHash("server-1", "orphan")).resolves.not.toBeNull();
    expectConsistentSnapshots(storage.values);
  });

  it.each(["live", "restart", "late association"])(
    "retains recently reused bodies under pressure (%s)",
    async (variant) => {
      const storage = createStorage();
      const seed = async (cache: ProviderSnapshotCache) => {
        await writeSnapshot(cache, {
          cwd: "/a",
          label: "aaa",
          generatedAt: "2026-09-01T00:00:00.000Z",
        });
        await writeSnapshot(cache, {
          cwd: "/b",
          label: "bbb",
          generatedAt: "2026-09-02T00:00:00.000Z",
        });
      };
      await seed(createProviderSnapshotCache(storage));
      const maxBytes = snapshotBytes(storage.values);
      let cache = createProviderSnapshotCache(storage, { maxBytes });
      await writeSnapshot(cache, {
        cwd: "/c",
        label: "aaa",
        generatedAt: "2026-09-03T00:00:00.000Z",
      });
      if (variant === "restart") cache = createProviderSnapshotCache(storage, { maxBytes });
      if (variant === "late association") {
        await writeSnapshot(cache, {
          cwd: "/a",
          label: "aaa",
          generatedAt: "2026-09-01T00:00:00.000Z",
        });
      }
      await writeSnapshot(cache, {
        cwd: "/d",
        label: "ccc",
        generatedAt: "2026-09-04T00:00:00.000Z",
      });

      await expect(cache.read("server-1", "/c")).resolves.toMatchObject({ hash: "aaa" });
      await expect(cache.read("server-1", "/d")).resolves.toMatchObject({ hash: "ccc" });
      await expect(cache.readHash("server-1", "bbb")).resolves.toBeNull();
      expect(snapshotBytes(storage.values)).toBeLessThanOrEqual(maxBytes);
      expectConsistentSnapshots(storage.values);
    },
  );

  it("keeps a reusable body when its directory association cannot fit beside it", async () => {
    const input = { cwd: "/repo", label: "shared", generatedAt: "2026-09-06T12:00:00.000Z" };
    const stagingStorage = createStorage();
    await writeSnapshot(createProviderSnapshotCache(stagingStorage), input);
    const maxBytes = snapshotBytes(stagingStorage.values) - 1;
    const storage = createStorage(maxBytes);
    const cache = createProviderSnapshotCache(storage, { maxBytes });

    await writeSnapshot(cache, input);

    await expect(cache.readHash("server-1", "shared")).resolves.not.toBeNull();
    await expect(cache.read("server-1", "/repo")).resolves.toBeNull();
    expect([...storage.values.keys()].filter((key) => key.includes('"cwd"'))).toEqual([]);
    expect(snapshotBytes(storage.values)).toBeLessThanOrEqual(maxBytes);
    expectConsistentSnapshots(storage.values);
    const restarted = createProviderSnapshotCache(storage, { maxBytes });
    await expect(restarted.readHash("server-1", "shared")).resolves.not.toBeNull();
  });

  it("round-trips compact snapshots with shared thinking option references", async () => {
    const thinkingOptions = [{ id: "high", label: "High", isDefault: true }];
    const entries: ProviderSnapshotEntry[] = [
      {
        provider: "pi",
        status: "ready",
        enabled: true,
        models: ["one", "two"].map((id) => ({
          provider: "pi",
          id,
          label: id,
          thinkingOptions,
          defaultThinkingOptionId: "high",
        })),
      },
    ];
    const storage = createStorage();
    const cache = createProviderSnapshotCache(storage);

    await cache.write({
      serverId: "server-1",
      cwd: "/repo",
      hash: "snapshot-hash",
      generatedAt: "2026-08-04T00:00:00.000Z",
      compactSnapshot: compactProviderSnapshot(entries),
    });
    const cached = await cache.read("server-1", "/repo");

    expect(cached?.entries).toEqual(entries);
    expect(cached?.entries[0]?.models?.[0]?.thinkingOptions).toBe(
      cached?.entries[0]?.models?.[1]?.thinkingOptions,
    );
  });

  it("discards an invalid cache record", async () => {
    const storage = createStorage();
    const cache = createProviderSnapshotCache(storage);
    storage.values.set('@paseo/provider-snapshot/v1:["server-1","/repo"]', "not json");

    await expect(cache.read("server-1", "/repo")).resolves.toBeNull();
    expect([...storage.values.keys()].some((key) => key.startsWith(SNAPSHOT_KEY_PREFIX))).toBe(
      false,
    );
  });

  it("evicts the oldest snapshots to keep the cache within its byte budget", async () => {
    const storage = createStorage();
    const maxBytes = 1_000;
    const cache = createProviderSnapshotCache(storage, { maxBytes });

    await Promise.all([
      cache.write({
        serverId: "server-1",
        cwd: "/oldest",
        hash: "oldest",
        generatedAt: "2026-08-01T00:00:00.000Z",
        compactSnapshot: compactProviderSnapshot(snapshotEntries("oldest")),
      }),
      cache.write({
        serverId: "server-1",
        cwd: "/middle",
        hash: "middle",
        generatedAt: "2026-08-02T00:00:00.000Z",
        compactSnapshot: compactProviderSnapshot(snapshotEntries("middle")),
      }),
      cache.write({
        serverId: "server-1",
        cwd: "/newest",
        hash: "newest",
        generatedAt: "2026-08-03T00:00:00.000Z",
        compactSnapshot: compactProviderSnapshot(snapshotEntries("newest")),
      }),
    ]);

    await expect(cache.read("server-1", "/oldest")).resolves.toBeNull();
    await expect(cache.read("server-1", "/newest")).resolves.not.toBeNull();
    expect(snapshotBytes(storage.values)).toBeLessThanOrEqual(maxBytes);
    expectConsistentSnapshots(storage.values);
    expect(storage.stats.getAllKeysCalls).toBe(1);
  });

  it("clears unindexed snapshots once when creating the cache index", async () => {
    const storage = createStorage();
    storage.values.set('@paseo/provider-snapshot/v1:["server-1","/legacy"]', "legacy");
    const cache = createProviderSnapshotCache(storage);

    await cache.write({
      serverId: "server-1",
      cwd: "/current",
      hash: "current",
      generatedAt: "2026-08-03T00:00:00.000Z",
      compactSnapshot: compactProviderSnapshot(snapshotEntries("current")),
    });

    expect(storage.values.has('@paseo/provider-snapshot/v1:["server-1","/legacy"]')).toBe(false);
    await expect(cache.read("server-1", "/current")).resolves.not.toBeNull();
    expectConsistentSnapshots(storage.values);
  });

  it("clears unindexed snapshots on the first read", async () => {
    const storage = createStorage();
    storage.values.set('@paseo/provider-snapshot/v1:["server-1","/legacy"]', "legacy");
    const cache = createProviderSnapshotCache(storage);

    await expect(cache.read("server-1", "/legacy")).resolves.toBeNull();

    expect(storage.values.has('@paseo/provider-snapshot/v1:["server-1","/legacy"]')).toBe(false);
    expectConsistentSnapshots(storage.values);
    expect(storage.stats.getAllKeysCalls).toBe(1);
  });

  it("initializes the cache index once when the first read and write race", async () => {
    const storage = createStorage();
    storage.values.set('@paseo/provider-snapshot/v1:["server-1","/legacy"]', "legacy");
    const cache = createProviderSnapshotCache(storage);

    await Promise.all([
      cache.read("server-1", "/legacy"),
      writeSnapshot(cache, {
        cwd: "/current",
        label: "current",
        generatedAt: "2026-08-02T00:00:00.000Z",
      }),
    ]);

    await expect(cache.read("server-1", "/current")).resolves.not.toBeNull();
    expectConsistentSnapshots(storage.values);
    expect(storage.stats.getAllKeysCalls).toBe(1);
  });

  it("reads only the requested snapshot after a restart and still enforces the budget", async () => {
    const storage = createStorage();
    const cache = createProviderSnapshotCache(storage);
    for (const [day, label] of ["one", "two", "three"].entries()) {
      await writeSnapshot(cache, {
        cwd: `/${label}`,
        label,
        generatedAt: `2026-08-0${day + 1}T00:00:00.000Z`,
      });
    }
    const maxBytes = snapshotBytes(storage.values);
    storage.stats.snapshotsRead.length = 0;

    const restarted = createProviderSnapshotCache(storage, { maxBytes });
    await expect(restarted.read("server-1", "/two")).resolves.toMatchObject({ hash: "two" });

    expect(storage.stats.snapshotsRead).toEqual([
      `${SNAPSHOT_KEY_PREFIX}["server-1","cwd","/two"]`,
      `${SNAPSHOT_KEY_PREFIX}["server-1","hash","two"]`,
    ]);
    await writeSnapshot(restarted, {
      cwd: "/four",
      label: "four",
      generatedAt: "2026-08-04T00:00:00.000Z",
    });
    await expect(restarted.read("server-1", "/one")).resolves.toBeNull();
    await expect(restarted.read("server-1", "/four")).resolves.not.toBeNull();
    expect(snapshotBytes(storage.values)).toBeLessThanOrEqual(maxBytes);
    expectConsistentSnapshots(storage.values);
  });

  it("counts snapshots that another cache instance stored after a restart", async () => {
    const storage = createStorage();
    const first = createProviderSnapshotCache(storage);
    const second = createProviderSnapshotCache(storage);
    await second.read("server-1", "/none");
    await writeSnapshot(first, {
      cwd: "/first",
      label: "first",
      generatedAt: "2026-08-01T00:00:00.000Z",
    });
    await writeSnapshot(second, {
      cwd: "/second",
      label: "second",
      generatedAt: "2026-08-02T00:00:00.000Z",
    });
    const maxBytes = snapshotBytes(storage.values) - 1;

    const restarted = createProviderSnapshotCache(storage, { maxBytes });

    await expect(restarted.read("server-1", "/second")).resolves.toMatchObject({ hash: "second" });
    await expect(restarted.read("server-1", "/first")).resolves.toBeNull();
    expect(snapshotBytes(storage.values)).toBeLessThanOrEqual(maxBytes);
    expectConsistentSnapshots(storage.values);
  });

  it("replaces an indexed snapshot without counting both versions", async () => {
    const storage = createStorage();
    const maxBytes = 1_000;
    const cache = createProviderSnapshotCache(storage, { maxBytes });

    await writeSnapshot(cache, {
      cwd: "/repo",
      label: "first",
      generatedAt: "2026-08-01T00:00:00.000Z",
    });
    await writeSnapshot(cache, {
      cwd: "/repo",
      label: "replacement-is-larger",
      generatedAt: "2026-08-02T00:00:00.000Z",
    });

    await expect(cache.read("server-1", "/repo")).resolves.toMatchObject({
      hash: "replacement-is-larger",
    });
    expect(snapshotBytes(storage.values)).toBeLessThanOrEqual(maxBytes);
    expect(
      [...storage.values.keys()].filter((key) => key.startsWith(SNAPSHOT_KEY_PREFIX)),
    ).toHaveLength(2);
    expectConsistentSnapshots(storage.values);
  });

  it("removes the previous value when a replacement exceeds the entire budget", async () => {
    const storage = createStorage();
    const cache = createProviderSnapshotCache(storage, { maxBytes: 1_000 });
    await writeSnapshot(cache, {
      cwd: "/repo",
      label: "cached",
      generatedAt: "2026-08-01T00:00:00.000Z",
    });

    const tinyCache = createProviderSnapshotCache(storage, { maxBytes: 1 });
    await writeSnapshot(tinyCache, {
      cwd: "/repo",
      label: "too-large",
      generatedAt: "2026-08-02T00:00:00.000Z",
    });

    await expect(tinyCache.read("server-1", "/repo")).resolves.toBeNull();
    expect(snapshotBytes(storage.values)).toBe(0);
    expectConsistentSnapshots(storage.values);
  });

  it("removes obsolete index data before accepting another snapshot", async () => {
    const storage = createStorage();
    storage.values.set(SNAPSHOT_INDEX_KEY, "corrupt");
    storage.values.set(`${SNAPSHOT_KEY_PREFIX}legacy`, "legacy");
    const cache = createProviderSnapshotCache(storage);

    await writeSnapshot(cache, {
      cwd: "/current",
      label: "current",
      generatedAt: "2026-08-02T00:00:00.000Z",
    });

    expect(storage.values.has(`${SNAPSHOT_KEY_PREFIX}legacy`)).toBe(false);
    await expect(cache.read("server-1", "/current")).resolves.not.toBeNull();
    expectConsistentSnapshots(storage.values);
    expect(storage.stats.getAllKeysCalls).toBe(1);
  });

  it("measures UTF-8 bytes rather than JavaScript string length", async () => {
    const stagingStorage = createStorage();
    const stagingCache = createProviderSnapshotCache(stagingStorage);
    await writeSnapshot(stagingCache, {
      cwd: "/emoji",
      label: "🧨".repeat(100),
      generatedAt: "2026-08-02T00:00:00.000Z",
    });
    const storedSnapshot = [...stagingStorage.values].find(([key]) =>
      key.startsWith(SNAPSHOT_KEY_PREFIX),
    );
    if (!storedSnapshot) throw new Error("Expected staged provider snapshot");
    const [key, value] = storedSnapshot;
    const codeUnitBytes = key.length + value.length;
    const utf8Bytes = Buffer.byteLength(key, "utf8") + Buffer.byteLength(value, "utf8");
    expect(utf8Bytes).toBeGreaterThan(codeUnitBytes);

    const storage = createStorage();
    const cache = createProviderSnapshotCache(storage, { maxBytes: codeUnitBytes });
    await writeSnapshot(cache, {
      cwd: "/emoji",
      label: "🧨".repeat(100),
      generatedAt: "2026-08-02T00:00:00.000Z",
    });

    await expect(cache.read("server-1", "/emoji")).resolves.toBeNull();
    expectConsistentSnapshots(storage.values);
  });

  it("keeps hundreds of concurrent writes bounded without rescanning snapshots", async () => {
    const storage = createStorage();
    const maxBytes = 8_000;
    const cache = createProviderSnapshotCache(storage, { maxBytes });
    const writes = Array.from({ length: 250 }, (_, index) =>
      writeSnapshot(cache, {
        cwd: `/repo-${index}`,
        label: `snapshot-${index}-${"x".repeat(index % 40)}`,
        generatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      }),
    );

    await Promise.all(writes);

    expect(snapshotBytes(storage.values)).toBeLessThanOrEqual(maxBytes);
    await expect(cache.read("server-1", "/repo-249")).resolves.not.toBeNull();
    expectConsistentSnapshots(storage.values);
    expect(storage.stats.getAllKeysCalls).toBe(1);
  });

  it.each(["before", "after"] as const)(
    "recovers when a snapshot write fails %s its side effect",
    async (timing) => {
      const storage = createStorage();
      const cache = createProviderSnapshotCache(storage, { maxBytes: 2_000 });
      await writeSnapshot(cache, {
        cwd: "/stable",
        label: "stable",
        generatedAt: "2026-08-01T00:00:00.000Z",
      });
      const failedKey = `${SNAPSHOT_KEY_PREFIX}["server-1","cwd","/failed"]`;
      storage.failNext("setItem", timing, failedKey);

      await writeSnapshot(cache, {
        cwd: "/failed",
        label: "failed",
        generatedAt: "2026-08-02T00:00:00.000Z",
      });

      const restarted = createProviderSnapshotCache(storage, { maxBytes: 2_000 });
      await writeSnapshot(restarted, {
        cwd: "/next",
        label: "next",
        generatedAt: "2026-08-03T00:00:00.000Z",
      });
      await expect(restarted.read("server-1", "/stable")).resolves.not.toBeNull();
      await expect(restarted.read("server-1", "/next")).resolves.not.toBeNull();
      expect(snapshotBytes(storage.values)).toBeLessThanOrEqual(2_000);
      expectConsistentSnapshots(storage.values);
    },
  );

  it("repairs partial eviction, stale index metadata, and preserves unrelated storage", async () => {
    const storage = createStorage();
    const maxBytes = 1_000;
    const cache = createProviderSnapshotCache(storage, { maxBytes });
    storage.values.set("@paseo/unrelated", "keep-me");
    await writeSnapshot(cache, {
      cwd: "/oldest",
      label: "oldest",
      generatedAt: "2026-08-01T00:00:00.000Z",
    });
    await writeSnapshot(cache, {
      cwd: "/middle",
      label: "middle",
      generatedAt: "2026-08-02T00:00:00.000Z",
    });
    storage.failNext("multiRemove", "after");
    await writeSnapshot(cache, {
      cwd: "/large-newest",
      label: "newest",
      generatedAt: "2026-08-03T00:00:00.000Z",
    });
    storage.values.set(
      SNAPSHOT_INDEX_KEY,
      JSON.stringify({
        version: 1,
        entries: [{ key: `${SNAPSHOT_KEY_PREFIX}phantom`, bytes: 999_999, writtenAt: "bad" }],
      }),
    );
    storage.values.set(
      STORED_INDEX_KEY,
      JSON.stringify({
        version: 3,
        entries: [{ key: `${SNAPSHOT_KEY_PREFIX}phantom`, bytes: 999_999, writtenAt: "bad" }],
      }),
    );

    const restarted = createProviderSnapshotCache(storage, { maxBytes });
    await writeSnapshot(restarted, {
      cwd: "/final",
      label: "final",
      generatedAt: "2026-08-04T00:00:00.000Z",
    });

    expect(storage.values.get("@paseo/unrelated")).toBe("keep-me");
    expect(snapshotBytes(storage.values)).toBeLessThanOrEqual(maxBytes);
    expectConsistentSnapshots(storage.values);
    await expect(restarted.read("server-1", "/final")).resolves.not.toBeNull();
  });

  it("evicts before writing when storage has no temporary headroom", async () => {
    const maxBytes = 1_000;
    const storage = createStorage(maxBytes);
    const cache = createProviderSnapshotCache(storage, { maxBytes });
    await writeSnapshot(cache, {
      cwd: "/oldest",
      label: "oldest",
      generatedAt: "2026-08-01T00:00:00.000Z",
    });
    await writeSnapshot(cache, {
      cwd: "/middle",
      label: "middle",
      generatedAt: "2026-08-02T00:00:00.000Z",
    });

    await writeSnapshot(cache, {
      cwd: "/newest",
      label: "newest",
      generatedAt: "2026-08-03T00:00:00.000Z",
    });

    await expect(cache.read("server-1", "/newest")).resolves.not.toBeNull();
    expect(snapshotBytes(storage.values)).toBeLessThanOrEqual(maxBytes);
    expectConsistentSnapshots(storage.values);
  });

  it.each(["before", "after"] as const)(
    "recovers when invalid-record cleanup fails %s deletion",
    async (timing) => {
      const storage = createStorage();
      const key = `${SNAPSHOT_KEY_PREFIX}["server-1","cwd","/invalid"]`;
      storage.values.set(key, "invalid");
      storage.failNext("multiRemove", timing);
      const cache = createProviderSnapshotCache(storage);

      await expect(cache.read("server-1", "/invalid")).resolves.toBeNull();
      await writeSnapshot(cache, {
        cwd: "/recovered",
        label: "recovered",
        generatedAt: "2026-08-03T00:00:00.000Z",
      });

      expect(storage.values.has(key)).toBe(false);
      await expect(cache.read("server-1", "/recovered")).resolves.not.toBeNull();
      expectConsistentSnapshots(storage.values);
    },
  );

  it("cleans up many orphan references and promotes body timestamps during reconciliation", async () => {
    const storage = createStorage();
    const indexEntries: Array<{ key: string; bytes: number; writtenAt: string; body?: string }> =
      [];
    const compact = compactProviderSnapshot(snapshotEntries("shared"));

    for (let i = 0; i < 40; i++) {
      const hash = `body-${i}`;
      const bodyKey = `${SNAPSHOT_KEY_PREFIX}${JSON.stringify(["server-1", "hash", hash])}`;
      const bodyValue = JSON.stringify({
        version: 2,
        hash,
        generatedAt: `2026-08-01T00:${String(i).padStart(2, "0")}:00.000Z`,
        compactSnapshot: compact,
      });
      storage.values.set(bodyKey, bodyValue);
      indexEntries.push({
        key: bodyKey,
        bytes: Buffer.byteLength(bodyKey, "utf8") + Buffer.byteLength(bodyValue, "utf8"),
        writtenAt: `2026-08-01T00:${String(i).padStart(2, "0")}:00.000Z`,
      });

      const refKey = `${SNAPSHOT_KEY_PREFIX}${JSON.stringify(["server-1", "cwd", `/valid-${i}`])}`;
      const refTime = `2026-08-02T00:${String(i).padStart(2, "0")}:00.000Z`;
      const refValue = JSON.stringify({
        version: 2,
        hash,
        generatedAt: refTime,
      });
      storage.values.set(refKey, refValue);
      indexEntries.push({
        key: refKey,
        bytes: Buffer.byteLength(refKey, "utf8") + Buffer.byteLength(refValue, "utf8"),
        writtenAt: refTime,
        body: bodyKey,
      });
    }

    // Add 40 orphan references pointing to missing bodies.
    for (let i = 0; i < 40; i++) {
      const missingBodyKey = `${SNAPSHOT_KEY_PREFIX}${JSON.stringify(["server-1", "hash", `missing-${i}`])}`;
      const orphanKey = `${SNAPSHOT_KEY_PREFIX}${JSON.stringify(["server-1", "cwd", `/orphan-${i}`])}`;
      const orphanValue = JSON.stringify({
        version: 2,
        hash: `missing-${i}`,
        generatedAt: `2026-08-03T00:${String(i).padStart(2, "0")}:00.000Z`,
      });
      storage.values.set(orphanKey, orphanValue);
      indexEntries.push({
        key: orphanKey,
        bytes: Buffer.byteLength(orphanKey, "utf8") + Buffer.byteLength(orphanValue, "utf8"),
        writtenAt: `2026-08-03T00:${String(i).padStart(2, "0")}:00.000Z`,
        body: missingBodyKey,
      });
    }

    storage.values.set(STORED_INDEX_KEY, JSON.stringify({ version: 3, entries: indexEntries }));

    const cache = createProviderSnapshotCache(storage);
    await expect(cache.read("server-1", "/orphan-0")).resolves.toBeNull();
    await expect(cache.read("server-1", "/valid-39")).resolves.toMatchObject({ hash: "body-39" });

    for (let i = 0; i < 40; i++) {
      expect(
        storage.values.has(
          `${SNAPSHOT_KEY_PREFIX}${JSON.stringify(["server-1", "cwd", `/orphan-${i}`])}`,
        ),
      ).toBe(false);
    }
    const committedIndex = JSON.parse(storage.values.get(STORED_INDEX_KEY)!) as {
      version: number;
      entries: Array<{ key: string; writtenAt: string; body?: string }>;
    };
    expect(committedIndex.entries).toHaveLength(80);
    // Body timestamps were promoted to match their newer references.
    const body0 = committedIndex.entries.find(
      (entry) =>
        entry.key === `${SNAPSHOT_KEY_PREFIX}${JSON.stringify(["server-1", "hash", "body-0"])}`,
    );
    expect(body0?.writtenAt).toBe("2026-08-02T00:00:00.000Z");
    expectConsistentSnapshots(storage.values);
  });

  it("evicts oldest entries in reconciliation while evicting references before equally recent bodies", async () => {
    const storage = createStorage();
    const seedCache = createProviderSnapshotCache(storage);
    for (let i = 0; i < 20; i++) {
      await writeSnapshot(seedCache, {
        cwd: `/repo-${String(i).padStart(2, "0")}`,
        label: `snap-${String(i).padStart(2, "0")}`,
        generatedAt: `2026-08-01T00:${String(i).padStart(2, "0")}:00.000Z`,
      });
    }

    const totalBefore = snapshotBytes(storage.values);
    const maxBytes = Math.floor(totalBefore * 0.35);
    const reconciled = createProviderSnapshotCache(storage, { maxBytes });
    await expect(reconciled.read("server-1", "/repo-00")).resolves.toBeNull();
    await expect(reconciled.read("server-1", "/repo-19")).resolves.toMatchObject({
      hash: "snap-19",
    });
    expect(snapshotBytes(storage.values)).toBeLessThanOrEqual(maxBytes);
    expectConsistentSnapshots(storage.values);
  });

  it("matches the baseline cache across randomized writes, restarts, orphans, and evictions", async () => {
    interface BaselineIndexEntry {
      key: string;
      bytes: number;
      writtenAt: string;
      body?: string;
    }
    interface BaselineStored {
      version: 2;
      hash: string;
      generatedAt: string;
      compactSnapshot?: ReturnType<typeof compactProviderSnapshot>;
      fetchedAt?: Record<string, string>;
    }

    function oldestFirstBaseline(left: BaselineIndexEntry, right: BaselineIndexEntry): number {
      if (left.writtenAt !== right.writtenAt) return left.writtenAt < right.writtenAt ? -1 : 1;
      const leftIsReference = left.body !== undefined;
      if (leftIsReference !== (right.body !== undefined)) return leftIsReference ? -1 : 1;
      if (left.key === right.key) return 0;
      return left.key < right.key ? -1 : 1;
    }

    function parseBaselineUnindexed(
      values: ReadonlyArray<readonly [string, string | null]>,
      entries: BaselineIndexEntry[],
      keysToRemove: string[],
    ): void {
      for (const [key, value] of values) {
        if (value === null) continue;
        try {
          const stored = JSON.parse(value) as BaselineStored;
          const [serverId, kind, identity] = JSON.parse(key.slice(SNAPSHOT_KEY_PREFIX.length)) as [
            string,
            "cwd" | "hash",
            string | null,
          ];
          const valid =
            stored.version === 2 &&
            typeof stored.hash === "string" &&
            typeof stored.generatedAt === "string" &&
            (kind === "hash"
              ? Boolean(stored.compactSnapshot) && identity === stored.hash
              : !stored.compactSnapshot);
          if (!valid) {
            keysToRemove.push(key);
            continue;
          }
          entries.push({
            key,
            bytes: Buffer.byteLength(key, "utf8") + Buffer.byteLength(value, "utf8"),
            writtenAt: stored.generatedAt,
            ...(kind === "cwd"
              ? {
                  body: `${SNAPSHOT_KEY_PREFIX}${JSON.stringify([serverId, "hash", stored.hash])}`,
                }
              : {}),
          });
        } catch {
          keysToRemove.push(key);
        }
      }
    }

    function createBaselineCache(
      storage: ReturnType<typeof createStorage>,
      maxBytes: number,
    ): {
      reconcile(): Promise<void>;
      write(input: {
        serverId: string;
        cwd: string | null;
        hash: string;
        generatedAt: string;
        compactSnapshot: ReturnType<typeof compactProviderSnapshot>;
      }): Promise<void>;
    } {
      let index: BaselineIndexEntry[] | null = null;
      let storedIndex: string | null = null;

      async function commitIndex(entries: BaselineIndexEntry[]): Promise<void> {
        const serialized = JSON.stringify({ version: 3, entries });
        if (serialized !== storedIndex) {
          await storage.setItem(STORED_INDEX_KEY, serialized);
          storedIndex = serialized;
        }
        index = entries;
      }

      async function reconcile(): Promise<void> {
        const allKeys = await storage.getAllKeys();
        const legacyKeys = allKeys.filter(
          (key) =>
            key.startsWith("@paseo/provider-snapshot/v1:") ||
            key === "@paseo/provider-snapshot-index/v1" ||
            key === "@paseo/provider-snapshot-index/v2",
        );
        if (legacyKeys.length) await storage.multiRemove(legacyKeys);
        const keys = allKeys.filter((key) => key.startsWith(SNAPSHOT_KEY_PREFIX));
        storedIndex = allKeys.includes(STORED_INDEX_KEY)
          ? await storage.getItem(STORED_INDEX_KEY)
          : null;
        const storedKeys = new Set(keys);
        const parsed: BaselineIndexEntry[] = storedIndex
          ? ((JSON.parse(storedIndex) as { version: number; entries: BaselineIndexEntry[] })
              .entries ?? [])
          : [];
        const entries = parsed.filter((entry) => storedKeys.has(entry.key));
        const indexedKeys = new Set(entries.map((entry) => entry.key));
        const unindexedKeys = keys.filter((key) => !indexedKeys.has(key));
        const values = unindexedKeys.length > 0 ? await storage.multiGet(unindexedKeys) : [];
        const keysToRemove: string[] = [];
        parseBaselineUnindexed(values, entries, keysToRemove);
        for (const reference of entries) {
          if (reference.body === undefined) continue;
          const body = entries.find((entry) => entry.key === reference.body);
          if (!body) keysToRemove.push(reference.key);
          else if (body.writtenAt < reference.writtenAt) body.writtenAt = reference.writtenAt;
        }
        const retainedEntries = entries
          .filter((entry) => !keysToRemove.includes(entry.key))
          .sort(oldestFirstBaseline);
        let totalBytes = retainedEntries.reduce((total, entry) => total + entry.bytes, 0);
        while (totalBytes > maxBytes) {
          const evicted = retainedEntries.shift();
          if (!evicted) break;
          totalBytes -= evicted.bytes;
          keysToRemove.push(evicted.key);
        }
        if (keysToRemove.length > 0) await storage.multiRemove(keysToRemove);
        await commitIndex(retainedEntries);
      }

      async function write(input: {
        serverId: string;
        cwd: string | null;
        hash: string;
        generatedAt: string;
        compactSnapshot: ReturnType<typeof compactProviderSnapshot>;
      }): Promise<void> {
        if (index === null) await reconcile();
        const currentIndex = index!;
        const key = `${SNAPSHOT_KEY_PREFIX}${JSON.stringify([input.serverId, "cwd", input.cwd])}`;
        const requiredBodyKey = `${SNAPSHOT_KEY_PREFIX}${JSON.stringify([input.serverId, "hash", input.hash])}`;
        const prepare = (recordKey: string, record: BaselineStored) => {
          const value = JSON.stringify(record);
          return {
            key: recordKey,
            bytes: Buffer.byteLength(recordKey, "utf8") + Buffer.byteLength(value, "utf8"),
            writtenAt: record.generatedAt,
            value,
          };
        };
        const incoming = {
          ...prepare(key, {
            version: 2,
            hash: input.hash,
            generatedAt: input.generatedAt,
          }),
          body: requiredBodyKey,
        };
        const body =
          currentIndex.find((entry) => entry.key === requiredBodyKey) ??
          prepare(requiredBodyKey, {
            version: 2,
            hash: input.hash,
            generatedAt: input.generatedAt,
            compactSnapshot: input.compactSnapshot,
          });
        let admitted: Array<BaselineIndexEntry & { value?: string }> = [body, incoming];
        if (admitted.reduce((bytes, entry) => bytes + entry.bytes, 0) > maxBytes) {
          admitted = body.bytes <= maxBytes ? [body] : [];
        } else {
          admitted = [
            {
              ...body,
              writtenAt: body.writtenAt > input.generatedAt ? body.writtenAt : input.generatedAt,
            },
            incoming,
          ];
        }
        const replacedKeys = new Set([key, requiredBodyKey]);
        const retainedEntries = currentIndex.filter((entry) => !replacedKeys.has(entry.key));
        let projectedBytes = [...retainedEntries, ...admitted].reduce(
          (total, entry) => total + entry.bytes,
          0,
        );
        const admittedKeys = new Set(admitted.map((entry) => entry.key));
        const keysToRemove = [...replacedKeys].filter((replaced) => !admittedKeys.has(replaced));
        if (projectedBytes > maxBytes) {
          for (const candidate of [...retainedEntries].sort(oldestFirstBaseline)) {
            if (projectedBytes <= maxBytes) break;
            projectedBytes -= candidate.bytes;
            keysToRemove.push(candidate.key);
          }
        }
        const removedKeys = new Set(keysToRemove);
        if (keysToRemove.length > 0) await storage.multiRemove(keysToRemove);
        for (const entry of admitted) {
          if (entry.value !== undefined) await storage.setItem(entry.key, entry.value);
        }
        await commitIndex([
          ...retainedEntries.filter((entry) => !removedKeys.has(entry.key)),
          ...admitted.map(({ value: _value, ...entry }) => entry),
        ]);
      }

      return { reconcile, write };
    }

    let state = 0x12345678;
    const nextRand = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    const maxBytes = 6_000;
    const baseStorage = createStorage();
    const optStorage = createStorage();
    let baseCache = createBaselineCache(baseStorage, maxBytes);
    let optCache = createProviderSnapshotCache(optStorage, { maxBytes });

    const hashPool = Array.from({ length: 18 }, (_, i) => `hash-${i}-${"x".repeat((i % 5) * 4)}`);
    const cwdPool = Array.from({ length: 24 }, (_, i) => `/workspace/repo-${i}`);
    const compactPool = hashPool.map((label) => compactProviderSnapshot(snapshotEntries(label)));

    for (let step = 0; step < 120; step++) {
      if (step === 40 || step === 80) {
        // Inject an orphan body deletion, a legacy key, and an invalid unindexed key, then restart.
        const hashKeys = [...baseStorage.values.keys()].filter((k) => k.includes('"hash"'));
        if (hashKeys.length > 0) {
          const dropKey = hashKeys[Math.floor(nextRand() * hashKeys.length)]!;
          baseStorage.values.delete(dropKey);
          optStorage.values.delete(dropKey);
        }
        const corruptKey = `${SNAPSHOT_KEY_PREFIX}${JSON.stringify(["server-1", "cwd", `/corrupt-${step}`])}`;
        baseStorage.values.set(corruptKey, "{invalid");
        optStorage.values.set(corruptKey, "{invalid");
        const legacyKey = `@paseo/provider-snapshot/v1:${step}`;
        baseStorage.values.set(legacyKey, "legacy");
        optStorage.values.set(legacyKey, "legacy");

        const restartBudget = step === 80 ? 3_500 : maxBytes;
        baseCache = createBaselineCache(baseStorage, restartBudget);
        optCache = createProviderSnapshotCache(optStorage, { maxBytes: restartBudget });
        await baseCache.reconcile();
        await optCache.read("server-1", "/nonexistent");

        expect(optStorage.values.get(STORED_INDEX_KEY)).toBe(
          baseStorage.values.get(STORED_INDEX_KEY),
        );
        expect([...optStorage.values.entries()].sort()).toEqual(
          [...baseStorage.values.entries()].sort(),
        );
        continue;
      }

      const hashIdx = Math.floor(nextRand() * hashPool.length);
      const cwdIdx = Math.floor(nextRand() * cwdPool.length);
      // Mix monotonic and out-of-order timestamps, plus occasional exact ties.
      const sec = Math.floor(nextRand() * 30);
      const generatedAt = new Date(Date.UTC(2026, 7, 1, 0, 0, sec)).toISOString();
      const writeInput = {
        serverId: "server-1",
        cwd: cwdPool[cwdIdx]!,
        hash: hashPool[hashIdx]!,
        generatedAt,
        compactSnapshot: compactPool[hashIdx]!,
      };
      await baseCache.write(writeInput);
      await optCache.write(writeInput);

      expect(optStorage.values.get(STORED_INDEX_KEY)).toBe(
        baseStorage.values.get(STORED_INDEX_KEY),
      );
      expect([...optStorage.values.entries()].sort()).toEqual(
        [...baseStorage.values.entries()].sort(),
      );
    }
  });
});

it("stores and expands identical content once across directory associations", async () => {
  const storage = createStorage();
  const cache = createProviderSnapshotCache(storage);
  for (const cwd of ["/a", "/b", "/c"]) {
    await writeSnapshot(cache, { cwd, label: "shared", generatedAt: "2026-09-06T12:00:00.000Z" });
  }
  const a = await cache.read("server-1", "/a");
  const b = await cache.read("server-1", "/b");
  expect(a?.entries[0]?.models).toBe(b?.entries[0]?.models);
  expect(
    [...storage.values.values()].filter((value) => value.includes('"compactSnapshot"')),
  ).toHaveLength(1);
});

it("names a server's held bodies newest first, within a bounded request", async () => {
  const storage = createStorage();
  const cache = createProviderSnapshotCache(storage);
  const day = (index: number) => `2026-09-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`;
  for (let index = 0; index < 20; index++) {
    await writeSnapshot(cache, {
      cwd: "/repo",
      label: `catalog-${index}`,
      generatedAt: day(index),
    });
  }
  await cache.write({
    serverId: "server-2",
    cwd: "/repo",
    hash: "other-server",
    generatedAt: day(27),
    compactSnapshot: compactProviderSnapshot(snapshotEntries("other-server")),
  });
  // A directory confirming an old body makes it current again.
  await writeSnapshot(cache, { cwd: "/worktree", label: "catalog-0", generatedAt: day(28) });

  const known = await cache.knownHashes("server-1");
  expect(known).toHaveLength(16);
  expect(known.slice(0, 3)).toEqual(["catalog-0", "catalog-19", "catalog-18"]);
  expect(await createProviderSnapshotCache(storage).knownHashes("server-1")).toEqual(known);
  expect(await cache.knownHashes("server-2")).toEqual(["other-server"]);
  expect(await cache.knownHashes("server-3")).toEqual([]);
});

it("names held bodies on an engine without Array.prototype.toSorted", async () => {
  const cache = createProviderSnapshotCache(createStorage());
  await writeSnapshot(cache, {
    cwd: "/repo",
    label: "older",
    generatedAt: "2026-09-06T00:00:00.000Z",
  });
  await writeSnapshot(cache, {
    cwd: "/worktree",
    label: "newer",
    generatedAt: "2026-09-07T00:00:00.000Z",
  });
  const held = await cache.readHash("server-1", "newer");
  const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, "toSorted");
  Reflect.deleteProperty(Array.prototype, "toSorted");

  try {
    expect(await cache.knownHashes("server-1")).toEqual(["newer", "older"]);
    expect(await cache.readHash("server-1", "newer")).toBe(held);
  } finally {
    if (descriptor) Reflect.defineProperty(Array.prototype, "toSorted", descriptor);
  }
});

it("coalesces missing bodies and keeps a newer pushed association when an older pull completes", async () => {
  const { QueryClient, QueryObserver } = await import("@tanstack/react-query");
  const { applyProvidersSnapshotUpdate } = await import("./push-router");
  const { fetchProvidersSnapshot, providersSnapshotQueryKey } =
    await import("./providers-snapshot");
  const storage = createStorage();
  const cache = createProviderSnapshotCache(storage);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const serverId = "shared-host";
  const snapshot = (hash: string, fetchedAt = "2026-09-06T12:00:00.000Z") => ({
    entries: [],
    snapshotHash: hash,
    compactSnapshot: compactProviderSnapshot(snapshotEntries(hash)),
    generatedAt: fetchedAt,
    fetchedAt: { pi: fetchedAt },
    requestId: hash,
  });
  // Announcements only download for directories a screen is showing.
  const unsubscribers = ["/a", "/b", "/c"].map((cwd) => {
    const queryKey = providersSnapshotQueryKey(serverId, cwd);
    queryClient.setQueryData(queryKey, snapshot("seed"));
    return new QueryObserver(queryClient, {
      queryKey,
      queryFn: async () => snapshot("seed"),
      staleTime: Infinity,
    }).subscribe(() => {});
  });
  let transfers = 0;
  const client = {
    async getProvidersSnapshot() {
      transfers++;
      return snapshot("shared");
    },
  };
  const announce = (cwd: string, hash: string, fetchedAt = "2026-09-06T12:00:00.000Z") =>
    applyProvidersSnapshotUpdate({
      serverId,
      queryClient,
      cache,
      client,
      message: {
        type: "providers_snapshot_update",
        payload: {
          cwd,
          entries: [],
          snapshotHash: hash,
          generatedAt: fetchedAt,
          fetchedAt: { pi: fetchedAt },
        },
      },
    });
  try {
    await Promise.all(["/a", "/b", "/c"].map((cwd) => announce(cwd, "shared")));
    expect(transfers).toBe(1);
    const first = await cache.read(serverId, "/a");
    const second = await cache.read(serverId, "/b");
    expect(first!.entries[0]!.models).toBe(second!.entries[0]!.models);
    expect(
      queryClient.getQueryData<{ compactSnapshot: unknown }>(
        providersSnapshotQueryKey(serverId, "/a"),
      )!.compactSnapshot,
    ).toBe(first!.compactSnapshot);
    expect(
      [...storage.values.values()].filter((value) => value.includes('"compactSnapshot"')),
    ).toHaveLength(1);
    await Promise.all(
      ["/a", "/b", "/c"].map((cwd) => announce(cwd, "shared", "2026-09-06T13:00:00.000Z")),
    );
    expect(transfers).toBe(1);
    expect((await cache.read(serverId, "/a"))!.entries[0]!.fetchedAt).toBe(
      "2026-09-06T13:00:00.000Z",
    );

    await queryClient.refetchQueries({
      queryKey: providersSnapshotQueryKey(serverId, "/b"),
      exact: true,
    });
    expect(transfers).toBe(2);

    let release!: (value: ReturnType<typeof snapshot>) => void;
    let began!: () => void;
    const started = new Promise<void>((resolve) => {
      began = resolve;
    });
    const oldClient = {
      getProvidersSnapshot() {
        began();
        return new Promise<ReturnType<typeof snapshot>>((resolve) => {
          release = resolve;
        });
      },
    };
    const queryKey = providersSnapshotQueryKey(serverId, "/a");
    const old = queryClient.fetchQuery({
      queryKey,
      staleTime: 0,
      queryFn: ({ signal }) =>
        fetchProvidersSnapshot({
          serverId,
          cwd: "/a",
          queryClient,
          cache,
          client: oldClient,
          signal,
        }),
    });
    const cancelled = old.catch(() => undefined);
    await started;
    await applyProvidersSnapshotUpdate({
      serverId,
      queryClient,
      cache,
      client,
      message: { type: "providers_snapshot_update", payload: { ...snapshot("new"), cwd: "/a" } },
    });
    release(snapshot("old"));
    await cancelled;
    // Drain the same public cache queue after the old transport finishes.
    await cache.read(serverId, "/a");
    expect((await cache.read(serverId, "/a"))!.hash).toBe("new");
    expect(queryClient.getQueryData(queryKey)).toMatchObject({
      snapshotHash: "new",
      entries: [{ models: [{ id: "new" }] }],
    });
    expect((await cache.read(serverId, "/b"))!.hash).toBe("shared");

    const restarted = createProviderSnapshotCache(storage);
    expect((await restarted.read(serverId, "/a"))!.hash).toBe("new");
    const evicted = createProviderSnapshotCache(storage, { maxBytes: 1 });
    expect(await evicted.read(serverId, "/b")).toBeNull();
    await applyProvidersSnapshotUpdate({
      serverId,
      queryClient,
      cache: evicted,
      client,
      message: {
        type: "providers_snapshot_update",
        payload: {
          cwd: "/b",
          entries: [],
          snapshotHash: "shared",
          generatedAt: "2026-09-06T14:00:00.000Z",
        },
      },
    });
    expect(transfers).toBe(3);
    expect(queryClient.getQueryData(providersSnapshotQueryKey(serverId, "/b"))).toMatchObject({
      entries: [{ models: [{ id: "shared" }] }],
    });
  } finally {
    for (const unsubscribe of unsubscribers) unsubscribe();
    queryClient.clear();
  }
});
