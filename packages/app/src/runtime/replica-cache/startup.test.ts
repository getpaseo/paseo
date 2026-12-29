import path from "node:path";
import { build } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import { REPLICA_ROW_STORE_SCHEMA_VERSION } from "./row-store-schema";
import { createSqliteReplicaRowStore } from "./row-store-sqlite";
import { createNodeSqliteDriver } from "./row-store-sqlite.test-driver";

vi.mock("@getpaseo/protocol/messages", () => {
  throw new Error("@getpaseo/protocol/messages must not be evaluated by replica-cache");
});

describe("ReplicaCache startup module isolation", () => {
  it("imports replica-cache and runs cold reads without evaluating @getpaseo/protocol/messages", async () => {
    const { ReplicaCache } = await import("./index");
    const store = createSqliteReplicaRowStore(
      createNodeSqliteDriver(),
      REPLICA_ROW_STORE_SCHEMA_VERSION,
    );
    const cache = new ReplicaCache(store, { clearLegacyCache: async () => undefined });
    cache.setHosts(["srv-1"]);

    const directory = await cache.readDirectory("srv-1");
    expect(directory.agents.size).toBe(0);
    expect(directory.workspaces.size).toBe(0);
    expect(directory.projects.size).toBe(0);
    expect(await cache.readAccounts("srv-1")).toBeUndefined();
    expect(await cache.readTimeline("srv-1", "agent-1")).toBeUndefined();
    expect(await cache.readSyncRow("srv-1", JSON.stringify(["agent.queue", "agent-1"]))).toBeNull();
  });

  it("evicts corrupt JSON, broken envelopes, and schema-version mismatches without loading @getpaseo/protocol/messages", async () => {
    const { ReplicaCache } = await import("./index");
    const driver = createNodeSqliteDriver();
    const store = createSqliteReplicaRowStore(driver, REPLICA_ROW_STORE_SCHEMA_VERSION);
    await store.open();
    await store.apply({
      upserts: [
        { serverId: "srv-1", kind: "agent", id: "corrupt", payload: "{truncated" },
        {
          serverId: "srv-1",
          kind: "workspace",
          id: "bad-env",
          payload: JSON.stringify({ id: "bad-env", scripts: "not-an-array" }),
        },
        {
          serverId: "srv-1",
          kind: "project",
          id: "project-1",
          payload: JSON.stringify({
            projectId: "project-1",
            projectDisplayName: "Paseo",
            projectCustomName: null,
            projectCustomIconRevision: null,
            projectRootPath: "/repo/paseo",
            projectKind: "git",
          }),
        },
        {
          serverId: "srv-1",
          kind: "accounts",
          id: "singleton",
          payload: JSON.stringify({ accounts: "not-an-array" }),
        },
        {
          serverId: "srv-1",
          kind: "sync",
          id: JSON.stringify(["agent.queue", "agent-1"]),
          payload: JSON.stringify({ build: "0.23.0", accountId: null, cursor: null, items: [] }),
        },
      ],
      deletes: [],
    });

    const cache = new ReplicaCache(store, {
      appVersion: "0.23.0",
      clearLegacyCache: async () => undefined,
    });
    cache.setHosts(["srv-1"]);

    const dir = await cache.readDirectory("srv-1");
    expect(dir.agents.size).toBe(0);
    expect(dir.workspaces.size).toBe(0);
    expect(dir.projects.get("project-1")?.projectDisplayName).toBe("Paseo");
    expect(await cache.readAccounts("srv-1")).toBeUndefined();
    expect(await cache.readSyncRow("srv-1", JSON.stringify(["agent.queue", "agent-1"]))).toBeNull();
    expect(await store.read("srv-1", ["agent", "workspace", "accounts", "sync"])).toEqual([]);

    // Opening the same database with a bumped schema version clears all surviving rows cleanly.
    const bumpedStore = createSqliteReplicaRowStore(driver, REPLICA_ROW_STORE_SCHEMA_VERSION + 1);
    const bumpedCache = new ReplicaCache(bumpedStore, { clearLegacyCache: async () => undefined });
    bumpedCache.setHosts(["srv-1"]);
    const afterBump = await bumpedCache.readDirectory("srv-1");
    expect(afterBump.projects.size).toBe(0);
    expect(await bumpedStore.read("srv-1", ["project"])).toEqual([]);
  });

  it("keeps @getpaseo/protocol/messages and @getpaseo/client root out of the bundled replica-cache graph", async () => {
    const appDir = path.resolve(import.meta.dirname, "../../..");
    const result = await build({
      entryPoints: [path.join(import.meta.dirname, "index.ts")],
      bundle: true,
      platform: "node",
      format: "esm",
      metafile: true,
      write: false,
      tsconfig: path.join(appDir, "tsconfig.json"),
      external: [
        "react-native",
        "@react-native-async-storage/async-storage",
        "expo-sqlite",
        "zustand",
        "zustand/*",
        "fast-deep-equal",
      ],
    });

    const inputs = Object.keys(result.metafile.inputs);
    expect(
      inputs.some((file) =>
        /client[/\\](src|dist)[/\\]sync[/\\]partition-codec\.(ts|js)$/.test(file),
      ),
    ).toBe(true);
    expect(
      inputs.some((file) => /protocol[/\\](src|dist)[/\\]sync[/\\]resources\.(ts|js)$/.test(file)),
    ).toBe(true);
    expect(inputs.some((file) => /protocol[/\\](src|dist)[/\\]messages\.(ts|js)$/.test(file))).toBe(
      false,
    );
    expect(inputs.some((file) => /client[/\\](src|dist)[/\\]index\.(ts|js)$/.test(file))).toBe(
      false,
    );
  });
});
