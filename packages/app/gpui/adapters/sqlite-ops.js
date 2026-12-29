export function createSqliteAdapter(desktop) {
  let writeTail = Promise.resolve();
  let activeWrites = 0;
  let inTransaction = false;

  function enqueueWrite(operation) {
    activeWrites += 1;
    const result = writeTail.then(async () => {
      try {
        return await operation();
      } finally {
        activeWrites -= 1;
      }
    });
    writeTail = result.catch(() => {});
    return result;
  }

  const connection = {
    getAllSync(sql, params = []) {
      return JSON.parse(desktop.sqlite(sql, JSON.stringify(params)));
    },
    async execAsync(sql) {
      desktop.sqlite(sql, "batch");
    },
    async runAsync(sql, params = []) {
      desktop.sqlite(sql, JSON.stringify(params));
    },
    async getAllAsync(sql, params = []) {
      return connection.getAllSync(sql, params);
    },
  };

  function isTransactionActive() {
    return inTransaction;
  }

  async function openDatabaseAsync(name) {
    if (name !== "paseo-replica-row-store.db") {
      throw new Error(`Unknown GPUI database: ${name}`);
    }
    return {
      getAllSync(sql, params = []) {
        if (inTransaction || activeWrites > 0) {
          throw new Error("Synchronous SQLite read unavailable during active write");
        }
        return connection.getAllSync(sql, params);
      },
      execAsync: (...args) => enqueueWrite(() => connection.execAsync(...args)),
      runAsync: (...args) => enqueueWrite(() => connection.runAsync(...args)),
      async getAllAsync(sql, params = []) {
        if (activeWrites > 0) {
          await writeTail;
        }
        while (isTransactionActive()) {
          await writeTail;
        }
        return connection.getAllSync(sql, params);
      },
      withExclusiveTransactionAsync: (operation) =>
        enqueueWrite(async () => {
          inTransaction = true;
          try {
            await connection.execAsync("BEGIN IMMEDIATE");
            try {
              await operation(connection);
              await connection.execAsync("COMMIT");
            } catch (error) {
              await connection.execAsync("ROLLBACK");
              throw error;
            }
          } finally {
            inTransaction = false;
          }
        }),
    };
  }

  return { openDatabaseAsync };
}
