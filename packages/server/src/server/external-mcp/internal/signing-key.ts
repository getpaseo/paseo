import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { writePrivateFileAtomic } from "../../private-files.js";

const KEY_BYTES = 32;

/**
 * The key that signs OAuth client IDs. It persists so registered apps keep working across
 * restarts. Deleting the file signs every registered app out of the sign-in flow, not out of
 * their issued tokens.
 */
export async function loadSigningKey(filePath: string): Promise<Buffer> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return await createSigningKey(filePath);
  }
  const stored = Buffer.from(text.trim(), "base64url");
  // A new key signs every registered app out, so only a missing file gets one.
  if (stored.length !== KEY_BYTES) {
    throw new Error(
      `${filePath} does not hold a valid signing key. Delete it to create a new one.`,
    );
  }
  return stored;
}

async function createSigningKey(filePath: string): Promise<Buffer> {
  const key = randomBytes(KEY_BYTES);
  await writePrivateFileAtomic(filePath, `${key.toString("base64url")}\n`);
  return key;
}
