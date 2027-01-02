import fs from "node:fs/promises";

import { renameWithWindowsRetry } from "./atomic-file.js";

/** The newest backup of `path` and the name the next one takes: `*.migrated`, `*.migrated-2`, ... */
export async function findBackups(path: string): Promise<{ latest: string | null; next: string }> {
  let latest: string | null = null;
  let next = `${path}.migrated`;
  for (let number = 2; await exists(next); number += 1) {
    latest = next;
    next = `${path}.migrated-${number}`;
  }
  return { latest, next };
}

/** Renames a file or directory to a backup that overwrites nothing. A missing path is left alone. */
export async function moveToBackup(path: string): Promise<void> {
  if (!(await exists(path))) return;
  await renameWithWindowsRetry(path, (await findBackups(path)).next);
}

/** Throws when it cannot tell, so that is never taken for absent and the work skipped for good. */
export async function exists(path: string): Promise<boolean> {
  try {
    await fs.access(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}
