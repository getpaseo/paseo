import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";

import { createTempDir } from "../test-utils/temp-dir.js";
import { moveToBackup } from "./file-backup.js";

// Windows reports a path below a file as missing, so it has no cheap error other than that one.
test.skipIf(process.platform === "win32")(
  "a path that cannot be checked is not taken for absent",
  async () => {
    const file = join(await createTempDir("file-backup-"), "file");
    await writeFile(file, "");

    await expect(moveToBackup(join(file, "receipts"))).rejects.toThrow("ENOTDIR");
  },
);
