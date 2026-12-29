import { describe, expect, it } from "vitest";
import { createSqliteAdapter } from "./sqlite-ops";

function createFakeDesktopSqlite() {
  const calls: Array<{ sql: string; params: string }> = [];
  const rowsByTable = new Map<string, Array<Record<string, unknown>>>([
    [
      "rows",
      [
        { id: "dir", payload: "directory" },
        { id: "tl", payload: "timeline" },
      ],
    ],
  ]);

  return {
    calls,
    sqlite(sql: string, params: string): string {
      calls.push({ sql, params });
      if (params === "batch") {
        return "[]";
      }
      const parsedParams = JSON.parse(params) as unknown[];
      if (sql.startsWith("INSERT")) {
        const list = rowsByTable.get("rows") ?? [];
        list.push({ id: String(parsedParams[0]), payload: String(parsedParams[1]) });
        rowsByTable.set("rows", list);
        return "[]";
      }
      if (sql.includes("WHERE id = ?")) {
        const wanted = String(parsedParams[0]);
        return JSON.stringify((rowsByTable.get("rows") ?? []).filter((r) => r.id === wanted));
      }
      return JSON.stringify(rowsByTable.get("rows") ?? []);
    },
  };
}

describe("GPUI sqlite adapter", () => {
  it("supports synchronous getAllSync reads when no transaction is active", async () => {
    const desktop = createFakeDesktopSqlite();
    const { openDatabaseAsync } = createSqliteAdapter(desktop);
    const db = await openDatabaseAsync("paseo-replica-row-store.db");

    expect(db.getAllSync("SELECT * FROM rows WHERE id = ?", ["tl"])).toEqual([
      { id: "tl", payload: "timeline" },
    ]);
  });

  it("executes concurrent getAllAsync reads immediately without stalling behind earlier reads", async () => {
    const desktop = createFakeDesktopSqlite();
    const { openDatabaseAsync } = createSqliteAdapter(desktop);
    const db = await openDatabaseAsync("paseo-replica-row-store.db");

    const order: string[] = [];
    const dirRead = db.getAllAsync("SELECT * FROM rows WHERE id = ?", ["dir"]).then((rows) => {
      order.push(`dir:${rows.length}`);
      return rows;
    });
    const tlRead = db.getAllAsync("SELECT * FROM rows WHERE id = ?", ["tl"]).then((rows) => {
      order.push(`tl:${rows.length}`);
      return rows;
    });

    // Both queries hit Desktop.sqlite synchronously before either .then() runs, so a slow consumer
    // on dirRead cannot starve tlRead's SQLite execution.
    expect(desktop.calls).toHaveLength(2);
    expect(await Promise.all([dirRead, tlRead])).toEqual([
      [{ id: "dir", payload: "directory" }],
      [{ id: "tl", payload: "timeline" }],
    ]);
    expect(order).toEqual(["dir:1", "tl:1"]);
  });

  it("serializes reads behind in-flight writes and blocks getAllSync mid-transaction", async () => {
    const desktop = createFakeDesktopSqlite();
    const { openDatabaseAsync } = createSqliteAdapter(desktop);
    const db = await openDatabaseAsync("paseo-replica-row-store.db");

    let releaseTx!: () => void;
    const txReady = new Promise<void>((resolve) => {
      releaseTx = resolve;
    });
    let syncThrewInsideTx = false;

    const tx = db.withExclusiveTransactionAsync(async (connection) => {
      await connection.runAsync("INSERT INTO rows VALUES (?, ?)", ["new-row", "value"]);
      try {
        db.getAllSync("SELECT * FROM rows");
      } catch {
        syncThrewInsideTx = true;
      }
      await txReady;
    });

    // Wait until the transaction has started and is paused on txReady.
    await Promise.resolve();
    await Promise.resolve();
    const readAfterWrite = db.getAllAsync("SELECT * FROM rows WHERE id = ?", ["new-row"]);

    let readSettledBeforeCommit = false;
    void readAfterWrite.then((rows) => {
      readSettledBeforeCommit = true;
      return rows;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(readSettledBeforeCommit).toBe(false);

    releaseTx();
    await tx;
    expect(syncThrewInsideTx).toBe(true);
    expect(await readAfterWrite).toEqual([{ id: "new-row", payload: "value" }]);
    // Once the transaction commits, synchronous reads work again.
    expect(db.getAllSync("SELECT * FROM rows WHERE id = ?", ["new-row"])).toEqual([
      { id: "new-row", payload: "value" },
    ]);
  });

  it("rejects unknown database names", async () => {
    const desktop = createFakeDesktopSqlite();
    const { openDatabaseAsync } = createSqliteAdapter(desktop);
    await expect(openDatabaseAsync("other.db")).rejects.toThrow("Unknown GPUI database");
  });
});
