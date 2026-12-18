import path from "node:path";

import { createTempDirSync, removeTempDirSync } from "../../test-utils/temp-dir.js";

let directory: string | undefined;
let count = 0;

/** A path for a test database that no other test uses, in a directory removed at process exit. */
export function nextTestDatabasePath(): string {
  if (!directory) {
    const created = createTempDirSync("paseo-database-", { cleanup: "manual" });
    directory = created;
    process.once("exit", () => removeTempDirSync(created));
  }
  count += 1;
  return path.join(directory, `test-${count}.db`);
}
