import { describe, expect, it } from "vitest";
import { createDeferred } from "@/test-utils/deferred";
import { runReplicaRowStoreContract } from "./row-store.contract";
import { createSqliteReplicaRowStore, type ReplicaSqliteDriver } from "./row-store-sqlite";
import { createNodeSqliteDriver, wrapSqliteDriver } from "./row-store-sqlite.test-driver";

runReplicaRowStoreContract("SQLite", async () => {
  const driver = createNodeSqliteDriver();
  return {
    store: createSqliteReplicaRowStore(driver, 1),
    async openWithSchemaVersion(schemaVersion) {
      const store = createSqliteReplicaRowStore(driver, schemaVersion);
      await store.open();
      return store;
    },
  };
});

describe("SQLite replica row store readSync", () => {
  it("returns undefined before open completes and while open is in flight", async () => {
    const gate = createDeferred();
    const base = createNodeSqliteDriver();
    const driver: ReplicaSqliteDriver = {
      async open() {
        await gate.promise;
        return base.open();
      },
    };
    const store = createSqliteReplicaRowStore(driver, 1);

    expect(store.readSync?.("server-a", ["timeline"], ["agent-1"])).toBeUndefined();

    const opening = store.open();
    expect(store.readSync?.("server-a", ["timeline"], ["agent-1"])).toBeUndefined();

    gate.resolve();
    await opening;
    expect(store.readSync?.("server-a", ["timeline"], ["agent-1"])).toEqual([]);
  });

  it("reads rows synchronously when open and idle, and skips allSync for empty filters", async () => {
    let allSyncCalls = 0;
    const driver = wrapSqliteDriver(createNodeSqliteDriver(), (connection) => ({
      ...connection,
      allSync(sql, params) {
        allSyncCalls += 1;
        return connection.allSync(sql, params);
      },
    }));
    const store = createSqliteReplicaRowStore(driver, 1);
    await store.open();
    await store.apply({
      upserts: [{ serverId: "server-a", kind: "timeline", id: "agent-1", payload: '{"ok":true}' }],
      deletes: [],
    });

    expect(store.readSync?.("server-a", [])).toEqual([]);
    expect(store.readSync?.("server-a", ["timeline"], [])).toEqual([]);
    expect(allSyncCalls).toBe(0);

    expect(store.readSync?.("server-a", ["timeline"], ["agent-1"])).toEqual([
      { serverId: "server-a", kind: "timeline", id: "agent-1", payload: '{"ok":true}' },
    ]);
    expect(allSyncCalls).toBe(1);
  });

  it("returns undefined while a write is in flight and resumes afterward", async () => {
    const entered = createDeferred();
    const release = createDeferred();
    let holdNextWrite = false;
    const driver = wrapSqliteDriver(createNodeSqliteDriver(), (connection) => ({
      ...connection,
      async transaction(operation) {
        if (holdNextWrite) {
          entered.resolve();
          await release.promise;
        }
        return connection.transaction(operation);
      },
    }));
    const store = createSqliteReplicaRowStore(driver, 1);
    await store.open();
    await store.apply({
      upserts: [{ serverId: "server-a", kind: "timeline", id: "agent-1", payload: "v1" }],
      deletes: [],
    });

    holdNextWrite = true;
    const write = store.apply({
      upserts: [{ serverId: "server-a", kind: "timeline", id: "agent-1", payload: "v2" }],
      deletes: [],
    });
    await entered.promise;
    expect(store.readSync?.("server-a", ["timeline"], ["agent-1"])).toBeUndefined();

    release.resolve();
    await write;
    holdNextWrite = false;

    expect(store.readSync?.("server-a", ["timeline"], ["agent-1"])).toEqual([
      { serverId: "server-a", kind: "timeline", id: "agent-1", payload: "v2" },
    ]);
  });

  it("returns undefined while deleteHost, renameHost, or clear is in flight", async () => {
    let entered = createDeferred();
    let release = createDeferred();
    let holdWrites = false;
    const driver = wrapSqliteDriver(createNodeSqliteDriver(), (connection) => ({
      ...connection,
      async run(sql, params) {
        if (holdWrites) {
          entered.resolve();
          await release.promise;
        }
        return connection.run(sql, params);
      },
      async transaction(operation) {
        if (holdWrites) {
          entered.resolve();
          await release.promise;
        }
        return connection.transaction(operation);
      },
    }));
    const store = createSqliteReplicaRowStore(driver, 1);
    await store.open();
    await store.apply({
      upserts: [{ serverId: "server-a", kind: "timeline", id: "agent-1", payload: "v1" }],
      deletes: [],
    });

    holdWrites = true;
    for (const op of [
      () => store.deleteHost("server-b"),
      () => store.renameHost("server-b", "server-c"),
      () => store.clear(),
    ]) {
      entered = createDeferred();
      release = createDeferred();
      const pending = op();
      await entered.promise;
      expect(store.readSync?.("server-a", ["timeline"], ["agent-1"])).toBeUndefined();
      release.resolve();
      await pending;
    }
    holdWrites = false;
    expect(store.readSync?.("server-a", ["timeline"], ["agent-1"])).toEqual([]);
  });

  it("returns undefined when the driver omits allSync", async () => {
    const driver = wrapSqliteDriver(createNodeSqliteDriver(), (connection) => {
      const { allSync: _ignored, ...asyncOnly } = connection;
      return asyncOnly;
    });
    const store = createSqliteReplicaRowStore(driver, 1);
    await store.open();

    expect(store.readSync?.("server-a", ["timeline"], ["agent-1"])).toBeUndefined();
  });

  it("returns undefined when allSync throws", async () => {
    const driver = wrapSqliteDriver(createNodeSqliteDriver(), (connection) => ({
      ...connection,
      allSync() {
        throw new Error("SQLITE_BUSY");
      },
    }));
    const store = createSqliteReplicaRowStore(driver, 1);
    await store.open();
    await store.apply({
      upserts: [{ serverId: "server-a", kind: "timeline", id: "agent-1", payload: "v1" }],
      deletes: [],
    });

    expect(store.readSync?.("server-a", ["timeline"], ["agent-1"])).toBeUndefined();
    expect(await store.read("server-a", ["timeline"], ["agent-1"])).toEqual([
      { serverId: "server-a", kind: "timeline", id: "agent-1", payload: "v1" },
    ]);
  });
});
