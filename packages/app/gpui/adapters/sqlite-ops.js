export function createSqlite(desktop) {
  let writeTail = Promise.resolve();
  let pendingWrites = 0;

  // Read-vs-write invariant:
  // - Writes (`execAsync`, `runAsync`) and `withExclusiveTransactionAsync` run
  //   serially in FIFO order on `writeTail`.
  // - `pendingWrites` counts every queued or active write/transaction; it is
  //   incremented synchronously on enqueue and decremented before `writeTail`
  //   settles.
  // - When `pendingWrites === 0`, `getAllAsync` executes immediately without
  //   touching `writeTail`, so concurrent reads never serialize behind earlier
  //   reads.
  // - When `pendingWrites > 0`, `getAllAsync` awaits the current `writeTail`
  //   snapshot so it strictly waits for all work queued ahead of it. Because
  //   the read registers on that snapshot before later writes can register, it
  //   resumes and runs the synchronous bridge call before any later write or
  //   transaction begins — preventing both write-stream starvation and reads
  //   during an active exclusive transaction.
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
    getAllSync(sql, params = []) {
      return JSON.parse(desktop.sqlite(sql, JSON.stringify(params)));
    },
    async getAllAsync(sql, params = []) {
      return connection.getAllSync(sql, params);
    },
  };

  async function getAllAsync(sql, params = []) {
    if (pendingWrites > 0) {
      await writeTail;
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
          }
        }),
    };
  }

  return { openDatabaseAsync };
}
