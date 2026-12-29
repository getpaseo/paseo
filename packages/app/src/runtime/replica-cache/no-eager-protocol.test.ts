import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReplicaRowStore } from "./row-store";

const noopStore: ReplicaRowStore = {
  open: async () => undefined,
  readIndex: async () => [],
  read: async () => [],
  apply: async () => undefined,
  deleteHost: async () => undefined,
  renameHost: async () => undefined,
  clear: async () => undefined,
};

afterEach(() => {
  vi.doUnmock("@getpaseo/protocol/messages");
  vi.doUnmock("zod");
  vi.resetModules();
});

describe("ReplicaCache startup module graph", () => {
  it("does not evaluate @getpaseo/protocol/messages on import or construction", async () => {
    vi.resetModules();
    vi.doMock("@getpaseo/protocol/messages", () => {
      throw new Error("ReplicaCache must not eagerly import @getpaseo/protocol/messages");
    });

    const { ReplicaCache } = await import("./index");
    const cache = new ReplicaCache(noopStore, {
      clearLegacyCache: async () => undefined,
    });
    expect(cache).toBeInstanceOf(ReplicaCache);
  });

  it("does not evaluate zod in row-validators or sync-persistence", async () => {
    vi.resetModules();
    vi.doMock("zod", () => {
      throw new Error("replica-cache validators must not import zod");
    });

    const validators = await import("./row-validators");
    const syncPersistence = await import("./sync-persistence");
    expect(typeof validators.parseStoredAgent).toBe("function");
    expect(typeof syncPersistence.parseStoredSyncRow).toBe("function");
  });
});
