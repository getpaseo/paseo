export function createSqlite(desktop) {
  let writeTail = Promise.resolve();
  let pendingWrites = 0;
  let inTransaction = false;

  // Read-vs-write invariant:
  // - Writes (`execAsync`, `runAsync`) and `withExclusiveTransactionAsync` run
  //   serially in FIFO order on `writeTail`.
  // - `pendingWrites` counts every queued or active write/transaction;
  //   `inTransaction` is true from just before `BEGIN IMMEDIATE` until after
  //   `COMMIT`/`ROLLBACK` completes (or `BEGIN IMMEDIATE` fails).
  // - When `pendingWrites === 0 && !inTransaction`, `getAllAsync` runs
  //   immediately without touching `writeTail`, so concurrent reads never
  //   serialize behind earlier reads.
  // - When a write or transaction is queued or active, `getAllAsync` awaits the
  //   current `writeTail` snapshot so it strictly waits for work queued ahead
  //   of it. When that snapshot settles and `!inTransaction`, it breaks out and
  //   runs before later writes queued behind it, so a write stream cannot starve
  //   reads and reads never execute while an exclusive transaction is active.
  // - `getAllSync` executes directly on the shared connection without awaiting;
  //   callers such as `row-store-sqlite` guard sync reads during async writes.
  function enqueueWrite(operation) {
    pendingWrites += 1;
    const result = writeTail.then(operation);
    const finish = () => {
      pendingWrites -= 1;
    };
    writeTail = result.then(finish, finish);
    return result;
  }

  const connection = {
    async execAsync(sql) {
      desktop.sqlite(sql, "batch");
    },
    async runAsync(sql, params = []) {
      desktop.sqlite(sql, JSON.stringify(params));
    },
    async getAllAsync(sql, params = []) {
      return JSON.parse(desktop.sqlite(sql, JSON.stringify(params)));
    },
    getAllSync(sql, params = []) {
      return JSON.parse(desktop.sqlite(sql, JSON.stringify(params)));
    },
  };

  async function getAllAsync(sql, params = []) {
    if (pendingWrites === 0 && !inTransaction) {
      return connection.getAllAsync(sql, params);
    }
    await writeTail;
    // Only wait again if an exclusive transaction is still active; later
    // queued writes should not starve reads that already waited their turn.
    if (inTransaction) {
      return getAllAsync(sql, params);
    }
    return connection.getAllAsync(sql, params);
  }

  async function openDatabaseAsync(name) {
    if (name !== "paseo-replica-row-store.db") {
      throw new Error(`Unknown GPUI database: ${name}`);
    }
    return {
      execAsync: (...args) => enqueueWrite(() => connection.execAsync(...args)),
      runAsync: (...args) => enqueueWrite(() => connection.runAsync(...args)),
      getAllAsync,
      getAllSync: (...args) => connection.getAllSync(...args),
      withExclusiveTransactionAsync: (operation) =>
        enqueueWrite(async () => {
          let started = false;
          inTransaction = true;
          try {
            await connection.execAsync("BEGIN IMMEDIATE");
            started = true;
            await operation(connection);
            await connection.execAsync("COMMIT");
          } catch (error) {
            if (started) {
              await connection.execAsync("ROLLBACK");
            }
            throw error;
          } finally {
            inTransaction = false;
          }
        }),
    };
  }

  return { openDatabaseAsync };
}
