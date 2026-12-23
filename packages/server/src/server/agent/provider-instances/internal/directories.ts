import { rm, mkdir, lstat, rmdir } from "node:fs/promises";
import path from "node:path";
import { PROVIDER_ID_PATTERN } from "@getpaseo/protocol/provider-config";
import { ensurePrivateDirectoryAsync } from "../../../private-files.js";

export interface InstanceDirectories {
  /**
   * The instance's directory path, without creating it. The daemon home keeps the spelling it was
   * given, because Linux treats composed and decomposed forms as different directories. Throws on
   * an invalid instance ID.
   */
  pathFor(id: string): string;
  /** Create the directory (mode 0700) if needed and return its path. */
  ensure(
    id: string,
    options: { legacy: boolean; recordOwnership?: () => Promise<void> },
  ): Promise<string>;
  /** Delete the directory and everything in it. Succeeds when it is already gone. */
  remove(id: string): Promise<void>;
}

export function createInstanceDirectories(paseoHome: string): InstanceDirectories {
  const root = path.join(path.resolve(paseoHome), "providers");

  function pathFor(id: string): string {
    // The ID pattern has no separators or dots, so a valid ID cannot leave `providers/`.
    if (!PROVIDER_ID_PATTERN.test(id)) {
      throw new Error(`Provider ID "${id}" must match ${PROVIDER_ID_PATTERN}.`);
    }
    return path.join(root, id);
  }

  return {
    pathFor,
    async ensure(id, { legacy, recordOwnership }) {
      const directory = pathFor(id);
      await ensurePrivateDirectoryAsync(path.dirname(directory));
      if (legacy) {
        await ensurePrivateDirectoryAsync(directory);
        await recordOwnership?.();
      } else if (recordOwnership) {
        await mkdir(directory, { mode: 0o700 });
        try {
          await recordOwnership();
        } catch (error) {
          // Only undo our exclusive creation, and only while the directory is empty.
          await rmdir(directory);
          throw error;
        }
      } else {
        const existing = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (existing?.isSymbolicLink()) {
          throw new Error("Cannot manage a symlinked provider directory.");
        }
        await ensurePrivateDirectoryAsync(directory);
      }
      return directory;
    },
    async remove(id) {
      await rm(pathFor(id), { recursive: true, force: true });
    },
  };
}
