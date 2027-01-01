import { lstat, readlink, symlink as nodeSymlink } from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";

export type StaticEntryStatus = "linked" | "already_linked" | "missing_source" | "kept_existing";

export interface StaticEntryResult {
  entry: string;
  status: StaticEntryStatus;
}

export interface LinkStaticEntriesOptions {
  sourceDir: string;
  targetDir: string;
  /** Names of static entries (single path segments). Nothing outside this list is linked. */
  entries: readonly string[];
  symlink?: typeof nodeSymlink;
}

/** The platform refused to create a symlink, which on Windows means a missing privilege. */
export class SymlinkUnavailableError extends Error {
  constructor(options: { entry: string; cause: unknown }) {
    super(
      `Cannot link "${options.entry}": this system does not allow creating symbolic links. ` +
        "On Windows, enable Developer Mode or run with permission to create symlinks.",
      { cause: options.cause },
    );
    this.name = "SymlinkUnavailableError";
  }
}

const SYMLINK_DENIED_CODES = new Set(["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP"]);

async function statIfPresent(target: string): Promise<Stats | undefined> {
  try {
    return await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Link read-mostly entries (instructions, skills) from one directory into another. It links what
 * it is told to and nothing else, and never replaces anything already at the destination, so a
 * caller that keeps mutable state out of `entries` can never share it.
 */
export async function linkStaticEntries(
  options: LinkStaticEntriesOptions,
): Promise<StaticEntryResult[]> {
  const { sourceDir, targetDir, symlink = nodeSymlink } = options;
  for (const entry of options.entries) {
    if (!entry || entry === "." || entry === ".." || entry !== path.basename(entry)) {
      throw new Error(`Static entry "${entry}" must be a single file or directory name.`);
    }
  }
  const results: StaticEntryResult[] = [];
  for (const entry of options.entries) {
    const source = path.join(sourceDir, entry);
    const destination = path.join(targetDir, entry);
    const existing = await statIfPresent(destination);
    if (existing) {
      const isOurLink = existing.isSymbolicLink() && (await readlink(destination)) === source;
      results.push({ entry, status: isOurLink ? "already_linked" : "kept_existing" });
      continue;
    }
    const sourceStat = await statIfPresent(source);
    if (!sourceStat) {
      results.push({ entry, status: "missing_source" });
      continue;
    }
    try {
      // Junctions need no privilege on Windows, so directories never hit the permission error.
      await symlink(source, destination, sourceStat.isDirectory() ? "junction" : "file");
    } catch (error) {
      if (SYMLINK_DENIED_CODES.has((error as NodeJS.ErrnoException).code ?? "")) {
        throw new SymlinkUnavailableError({ entry, cause: error });
      }
      throw error;
    }
    results.push({ entry, status: "linked" });
  }
  return results;
}
