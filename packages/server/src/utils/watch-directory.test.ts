import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { watchDirectory } from "./watch-directory.js";

const parents: string[] = [];

afterEach(async () => {
  await Promise.all(
    parents.splice(0).map((parent) => rm(parent, { recursive: true, force: true })),
  );
});

async function createWatchedDirectory(): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), "paseo-watch-directory-"));
  parents.push(parent);
  const directory = join(parent, "watched");
  await mkdir(directory);
  return directory;
}

function errorCode(error: Error): unknown {
  return "code" in error ? error.code : undefined;
}

// macOS starts delivering FSEvents asynchronously after the watch opens, so the
// file is rewritten on every poll until an event names it.
async function writeUntilReported(file: string, isReported: () => boolean): Promise<void> {
  await expect
    .poll(async () => {
      await writeFile(file, String(Date.now()));
      return isReported();
    })
    .toBe(true);
}

test.each([false, true])(
  "reports a new child by its relative name (recursive: %s)",
  async (recursive) => {
    const directory = await createWatchedDirectory();
    const filenames: Array<string | null> = [];
    const errors: Error[] = [];
    const watcher = watchDirectory(directory, { recursive }, (_eventType, filename) => {
      filenames.push(filename);
    });
    watcher.on("error", (error) => errors.push(error));
    try {
      await writeUntilReported(join(directory, "created.txt"), () =>
        filenames.includes("created.txt"),
      );

      expect(errors).toEqual([]);
    } finally {
      watcher.close();
    }
  },
);

test.runIf(process.platform === "darwin")(
  "keeps watching the filesystem root, where children are reported by absolute path",
  async () => {
    const parent = await mkdtemp(join(tmpdir(), "paseo-watch-directory-"));
    parents.push(parent);
    const marker = join(parent, "marker.txt");
    const filenames: Array<string | null> = [];
    const errors: Error[] = [];
    const watcher = watchDirectory("/", { recursive: true }, (_eventType, filename) => {
      filenames.push(filename);
    });
    watcher.on("error", (error) => errors.push(error));
    try {
      await writeUntilReported(marker, () =>
        filenames.some(
          (filename) =>
            filename !== null && filename.endsWith(join(basename(parent), "marker.txt")),
        ),
      );

      expect(errors).toEqual([]);
    } finally {
      watcher.close();
    }
  },
);

test.runIf(process.platform === "win32").each([false, true])(
  "reports removal of the watched directory once as a missing path and stops (recursive: %s)",
  async (recursive) => {
    const directory = await createWatchedDirectory();
    const filenames: Array<string | null> = [];
    const errors: Error[] = [];
    const removed = Promise.withResolvers<void>();
    const watcher = watchDirectory(directory, { recursive }, (_eventType, filename) => {
      filenames.push(filename);
    });
    watcher.on("error", (error) => {
      errors.push(error);
      removed.resolve();
    });
    try {
      await rm(directory, { recursive: true });
      await removed.promise;
      const deliveredByRemoval = filenames.length;
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(errors.map(errorCode)).toEqual(["ENOENT"]);
      expect(filenames).toHaveLength(deliveredByRemoval);
      expect(filenames.filter((filename) => filename !== null && isAbsolute(filename))).toEqual([]);
    } finally {
      watcher.close();
    }
  },
);
