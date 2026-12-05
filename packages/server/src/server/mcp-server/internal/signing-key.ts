import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { writePrivateFileAtomic } from "../../private-files.js";

const KEY_BYTES = 32;

/**
 * The key that signs OAuth client IDs and standalone authorization tokens. It persists so
 * registered apps keep working across restarts. Deleting the file signs every registered app out
 * of the sign-in flow, not out of their issued tokens.
 */
export async function loadSigningKey(filePath: string): Promise<Buffer> {
  try {
    const stored = Buffer.from((await readFile(filePath, "utf8")).trim(), "base64url");
    if (stored.length === KEY_BYTES) return stored;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const key = randomBytes(KEY_BYTES);
  await writePrivateFileAtomic(filePath, `${key.toString("base64url")}\n`);
  return key;
}
