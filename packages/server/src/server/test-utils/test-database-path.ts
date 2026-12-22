import path from "node:path";

import { createTempDirSync, removeTempDir, removeTempDirSync } from "../../test-utils/temp-dir.js";

let directory: string | undefined;
let count = 0;
let exitCleanupRegistered = false;

/** A path for a test database that no other test uses, in a directory removed at suite end. */
export function nextTestDatabasePath(): string {
  if (!directory) {
    directory = createTempDirSync("paseo-database-", { cleanup: "manual" });
    registerExitCleanup();
  }
  count += 1;
  return path.join(directory, `test-${count}.db`);
}

/**
 * Remove the worker-shared test database directory.
 * Called from Vitest `afterAll` setup because `pool: "forks"` terminates workers via `kill()`
 * and bypasses `process.once("exit")`.
 */
export async function cleanupTestDatabaseDirectory(): Promise<void> {
  const current = directory;
  if (current === undefined) {
    return;
  }
  await removeTempDir(current);
  if (directory === current) {
    directory = undefined;
    count = 0;
  }
}

function registerExitCleanup(): void {
  if (exitCleanupRegistered) {
    return;
  }
  exitCleanupRegistered = true;
  process.once("exit", () => {
    const current = directory;
    directory = undefined;
    count = 0;
    if (current === undefined) {
      return;
    }
    try {
      removeTempDirSync(current);
    } catch {
      // Best-effort cleanup during worker exit.
    }
  });
}
