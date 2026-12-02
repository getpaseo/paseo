import { mkdir, stat } from "node:fs/promises";

export interface EnsureDirectoryFileSystem {
  stat(path: string): Promise<{ isDirectory(): boolean }>;
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
}

const nodeEnsureDirectoryFileSystem: EnsureDirectoryFileSystem = { stat, mkdir };

/**
 * Create a directory only when it is missing.
 *
 * `mkdir(recursive: true)` cannot create an existing filesystem root: on Windows
 * `mkdir("D:\\")` fails with `EPERM`, and the recursive mkdir does not swallow it.
 * An existing root therefore has to be recognized before calling `mkdir`.
 */
export async function ensureDirectory(
  directoryPath: string,
  fileSystem: EnsureDirectoryFileSystem = nodeEnsureDirectoryFileSystem,
): Promise<void> {
  const info = await fileSystem.stat(directoryPath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (info?.isDirectory()) {
    return;
  }
  await fileSystem.mkdir(directoryPath, { recursive: true });
}
