import { watch } from "node:fs";
import { isAbsolute } from "node:path";

export interface DirectoryWatcher {
  close(): void;
  on(event: "error", listener: (error: Error) => void): unknown;
}

/**
 * `fs.watch` for a directory, except that removing the directory itself closes
 * the watcher and emits one ENOENT `error`.
 */
export function watchDirectory(
  directory: string,
  options: { recursive: boolean },
  listener: (eventType: string, filename: string | null) => void,
): DirectoryWatcher {
  const watcher = watch(directory, options, (eventType, filename) => {
    // On Windows, Node reports removal of the watched directory as a "rename"
    // named by the directory's own absolute path (children are relative). It
    // never emits "error" and repeats that event in a tight loop, pinning a CPU
    // core, until the watcher is closed (getpaseo/paseo#12675). macOS reports
    // every child of a watch on "/" by absolute path, so the check is Windows-only.
    if (process.platform === "win32" && filename !== null && isAbsolute(filename)) {
      watcher.close();
      watcher.emit("error", watchedDirectoryRemoved(directory));
      return;
    }
    listener(eventType, filename);
  });
  return watcher;
}

function watchedDirectoryRemoved(directory: string): Error {
  return Object.assign(new Error(`Watched directory was removed: ${directory}`), {
    code: "ENOENT",
    path: directory,
  });
}
