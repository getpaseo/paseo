import { mkdir, stat } from "node:fs/promises";

/**
 * Create a directory only when it is missing.
 *
 * `mkdir(recursive: true)` cannot create an existing filesystem root: on Windows
 * `mkdir("D:\\")` fails with `EPERM`, and the recursive mkdir does not swallow it.
 * An existing root therefore has to be recognized before calling `mkdir`.
 */
export async function ensureDirectory(directoryPath: string): Promise<void> {
  const info = await stat(directoryPath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (info?.isDirectory()) {
    return;
  }
  await mkdir(directoryPath, { recursive: true });
}
