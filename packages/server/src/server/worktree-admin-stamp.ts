import { worktreeMetadataPathForGitDir } from "../utils/worktree-metadata.js";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

export async function readWorktreeAdminStamp(commonDir: string): Promise<string | null> {
  const directory = join(commonDir, "worktrees");
  try {
    const info = await stat(directory);
    const names = (await readdir(directory)).sort();
    const metadata = await Promise.all(
      names.map(async (name) => {
        try {
          return (await stat(worktreeMetadataPathForGitDir(join(directory, name)))).mtimeMs;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return "-";
          throw error;
        }
      }),
    );
    return JSON.stringify([info.mtimeMs, names, metadata]);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "none" : null;
  }
}

export function worktreeListCacheKey(repoRoot: string, stamp: string | null): string {
  return stamp === null
    ? JSON.stringify(["worktrees", repoRoot])
    : JSON.stringify(["worktrees", repoRoot, stamp]);
}
