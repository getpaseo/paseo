import { resolve } from "node:path";

import {
  createPathIdentityResolver,
  expandTilde,
  looksLikeDefiniteWindowsPath,
  normalizePathPreservingCase,
} from "../utils/path.js";

/**
 * The index keys a directory lookup asks for. The index holds stored spellings with ASCII case
 * folded, so a spelling that cannot be derived from the directory asked about is remembered here:
 * one that goes through a link, or a Windows path whose case folds beyond ASCII.
 *
 * Stored paths are read once, on the first lookup, and then learned as they are written. A link
 * created or retargeted later is not seen for a record that has not been written since.
 */
export class WorkspaceDirectoryKeys {
  /** Identity of a directory to the stored spellings its own keys miss. Null until first used. */
  private aliases: Map<string, Set<string>> | null = null;

  constructor(private readonly readStoredPaths: () => readonly string[]) {}

  /** Keys that find every record saved at one of `directories`, however it was spelled. */
  keysFor(directories: readonly string[]): string[] {
    const identify = createIdentify();
    if (!this.aliases) {
      // Read before the map exists, so a failed read is retried by the next lookup.
      const stored = this.readStoredPaths();
      this.aliases = new Map();
      this.learn(stored);
    }
    const aliases = this.aliases;
    return directories.flatMap((directory) => {
      const identity = identify(directory);
      return [...spellings(directory), ...spellings(identity), ...(aliases.get(identity) ?? [])];
    });
  }

  learn(paths: readonly string[]): void {
    if (!this.aliases) return;
    const identify = createIdentify();
    for (const path of paths) {
      const identity = identify(path);
      const key = lowerAsciiCase(path);
      if (spellings(identity).includes(key)) continue;
      const known = this.aliases.get(identity);
      if (known) known.add(key);
      else this.aliases.set(identity, new Set([key]));
    }
  }
}

/** The identity of a directory as it may have been saved: relative or under `~`. */
function createIdentify(): (path: string) => string {
  const identify = createPathIdentityResolver();
  return (path) => {
    const expanded = expandTilde(path);
    return identify(looksLikeDefiniteWindowsPath(expanded) ? expanded : resolve(expanded));
  };
}

/** The spellings of `directory` itself, as SQLite `LOWER` leaves them. */
function spellings(directory: string): string[] {
  const windows = looksLikeDefiniteWindowsPath(directory);
  const normalized = normalizePathPreservingCase(directory, windows);
  const forms = [directory, normalized, `${normalized}${windows ? "\\" : "/"}`];
  if (windows) {
    forms.push(...forms.map((form) => form.replaceAll("\\", "/")));
  }
  return [...new Set(forms.map(lowerAsciiCase))];
}

function lowerAsciiCase(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}
