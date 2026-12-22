import fs from "node:fs/promises";

import { renameWithWindowsRetry } from "./atomic-file.js";

/** Renames what was imported into `paseo.db` out of the way. Never overwrites an earlier backup. */
export async function moveToBackup(path: string): Promise<void> {
  if (!(await exists(path))) return;
  await renameWithWindowsRetry(path, (await findBackups(path)).next);
}

/** `*.migrated`, then `*.migrated-2` and so on. */
export async function findBackups(path: string): Promise<{ latest: string | null; next: string }> {
  let latest: string | null = null;
  let next = `${path}.migrated`;
  for (let number = 2; await exists(next); number += 1) {
    latest = next;
    next = `${path}.migrated-${number}`;
  }
  return { latest, next };
}

export async function exists(path: string): Promise<boolean> {
  try {
    await fs.access(path);
    return true;
  } catch {
    return false;
  }
}
