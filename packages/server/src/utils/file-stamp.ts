import { stat } from "node:fs/promises";

/** Changes when a file is rewritten or replaced. Undefined when it cannot be read. */
export async function readFileStamp(filePath: string): Promise<string | undefined> {
  try {
    const { mtimeMs, size } = await stat(filePath);
    return `${mtimeMs}:${size}`;
  } catch {
    return undefined;
  }
}
