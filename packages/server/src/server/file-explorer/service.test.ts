import fs from "node:fs";
import {
  appendFile,
  chmod,
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTempDir as createTestTempDir } from "../../test-utils/temp-dir.js";
import { runGitCommand, snapshotGitCommandRuntimeMetrics } from "../../utils/run-git-command.js";
import {
  createExplorerEntry,
  deleteExplorerEntry,
  duplicateExplorerEntry,
  getExplorerFileVersion,
  getDownloadableFileInfo,
  listDirectoryEntries,
  MAX_EXPLORER_INLINE_FILE_BYTES,
  readExplorerFileBytes,
  readExplorerFile,
  renameExplorerEntry,
  streamExplorerFile,
  writeExplorerFile,
  type EntryFileSystem,
} from "./service.js";

async function createHomeTempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.homedir(), prefix));
}

async function createTempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

async function createCrowdedDir(entryCount: number): Promise<string> {
  const root = await createTestTempDir("paseo-file-explorer-crowded-");
  await Promise.all(
    Array.from({ length: entryCount }, (_, index) => writeFile(path.join(root, `${index}`), "")),
  );
  return root;
}

describe("file explorer service", () => {
  it("looks up at most 16 entries of a directory at once", async () => {
    const root = await createCrowdedDir(50);
    let running = 0;
    let peak = 0;
    async function count<T>(lookup: Promise<T>): Promise<T> {
      running += 1;
      peak = Math.max(peak, running);
      try {
        return await lookup;
      } finally {
        running -= 1;
      }
    }
    const entryFileSystem: EntryFileSystem = {
      realpath: (target) => count(realpath(target)),
      stat: (target) => count(stat(target)),
    };
    const listing = await listDirectoryEntries({ root, entryFileSystem });

    expect(listing.entries).toHaveLength(50);
    expect(peak).toBe(16);
  });

  it("fails the listing when entry lookups run out of file descriptors", async () => {
    const root = await createCrowdedDir(50);
    // Neither lookup reads the disk, so no queued entry is still running at cleanup.
    const entryFileSystem: EntryFileSystem = {
      realpath: async (target) => target,
      stat: () =>
        Promise.reject(Object.assign(new Error("too many open files"), { code: "EMFILE" })),
    };
    await expect(listDirectoryEntries({ root, entryFileSystem })).rejects.toMatchObject({
      code: "EMFILE",
    });
  });

  it("atomically writes an existing text file at the expected revision", async () => {
    const root = await createTempDir("paseo-file-write-");
    try {
      const filePath = path.join(root, "notes.txt");
      await writeFile(filePath, "before", "utf8");
      const current = await getExplorerFileVersion({ root, relativePath: "notes.txt" });
      expect(current.status).toBe("ready");
      if (current.status !== "ready") return;

      const result = await writeExplorerFile({
        root,
        relativePath: "notes.txt",
        content: "after",
        expectedModifiedAt: current.modifiedAt,
        expectedRevision: current.revision,
      });

      expect(result.status).toBe("written");
      expect((await readExplorerFile({ root, relativePath: "notes.txt" })).content).toBe("after");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "preserves the original file permissions across atomic replacement",
    async () => {
      const root = await createTempDir("paseo-file-mode-");
      try {
        const filePath = path.join(root, "script.sh");
        await writeFile(filePath, "before", "utf8");
        await chmod(filePath, 0o764);
        const current = await getExplorerFileVersion({ root, relativePath: "script.sh" });
        expect(current.status).toBe("ready");
        if (current.status !== "ready") return;

        const result = await writeExplorerFile({
          root,
          relativePath: "script.sh",
          content: "after",
          expectedModifiedAt: current.modifiedAt,
          expectedRevision: current.revision,
        });

        expect(result.status).toBe("written");
        expect((await stat(filePath)).mode & 0o7777).toBe(0o764);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("preserves a newer disk revision instead of overwriting it", async () => {
    const root = await createTempDir("paseo-file-conflict-");
    try {
      const filePath = path.join(root, "notes.txt");
      await writeFile(filePath, "newer on disk", "utf8");

      const result = await writeExplorerFile({
        root,
        relativePath: "notes.txt",
        content: "stale local edit",
        expectedModifiedAt: "2020-01-01T00:00:00.000Z",
      });

      expect(result).toMatchObject({ status: "conflict", version: { status: "ready" } });
      expect((await readExplorerFile({ root, relativePath: "notes.txt" })).content).toBe(
        "newer on disk",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("prefers the high-precision revision token over the display timestamp", async () => {
    const root = await createTempDir("paseo-file-revision-");
    try {
      const filePath = path.join(root, "notes.txt");
      await writeFile(filePath, "on disk", "utf8");
      const current = await getExplorerFileVersion({ root, relativePath: "notes.txt" });
      expect(current.status).toBe("ready");
      if (current.status !== "ready") return;

      const result = await writeExplorerFile({
        root,
        relativePath: "notes.txt",
        content: "stale local edit",
        expectedModifiedAt: current.modifiedAt,
        expectedRevision: `${current.revision}-stale`,
      });

      expect(result.status).toBe("conflict");
      expect((await readExplorerFile({ root, relativePath: "notes.txt" })).content).toBe("on disk");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("classifies a file version from its extension and first bytes", async () => {
    const root = await createTempDir("paseo-file-version-kind-");
    try {
      await writeFile(path.join(root, "notes.md"), "# Notes\n", "utf8");
      await writeFile(path.join(root, "pixel.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      await writeFile(path.join(root, "report.pdf"), "%PDF-1.4\n", "utf8");
      await writeFile(path.join(root, "blob.dat"), Buffer.from([0x00, 0x01, 0x02]));
      // A multi-byte character split by the sample boundary is still text.
      await writeFile(path.join(root, "wide.txt"), `${"a".repeat(8191)}é tail`, "utf8");

      const kinds = await Promise.all(
        ["notes.md", "pixel.png", "report.pdf", "blob.dat", "wide.txt"].map(
          async (relativePath) => {
            const version = await getExplorerFileVersion({ root, relativePath });
            return version.status === "ready" ? [version.kind, version.mimeType] : version.status;
          },
        ),
      );

      expect(kinds).toEqual([
        ["text", "text/plain"],
        ["image", "image/png"],
        ["binary", "application/pdf"],
        ["binary", "application/octet-stream"],
        ["text", "text/plain"],
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("writes base64 content as bytes, including over a binary file", async () => {
    const root = await createTempDir("paseo-file-write-bytes-");
    try {
      const filePath = path.join(root, "blob.dat");
      await writeFile(filePath, Buffer.from([0x00, 0x01, 0x02]));
      const current = await getExplorerFileVersion({ root, relativePath: "blob.dat" });
      expect(current.status).toBe("ready");
      if (current.status !== "ready") return;

      const result = await writeExplorerFile({
        root,
        relativePath: "blob.dat",
        content: Buffer.from([0xff, 0x00, 0xfe]).toString("base64"),
        contentEncoding: "base64",
        expectedModifiedAt: current.modifiedAt,
        expectedRevision: current.revision,
      });

      expect(result).toMatchObject({ status: "written", size: 3 });
      expect([...(await readFile(filePath))]).toEqual([0xff, 0x00, 0xfe]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("never creates a missing file through the write API", async () => {
    const root = await createTempDir("paseo-file-missing-");
    try {
      const result = await writeExplorerFile({
        root,
        relativePath: "missing.txt",
        content: "new file",
        expectedModifiedAt: "2020-01-01T00:00:00.000Z",
      });

      expect(result).toMatchObject({ status: "conflict", version: { status: "missing" } });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads .ex files as text", async () => {
    const root = await createTempDir("paseo-file-explorer-");

    try {
      const filePath = path.join(root, "sample.ex");
      const content = "defmodule Sample do\nend\n";
      await writeFile(filePath, content, "utf-8");

      const result = await readExplorerFile({
        root,
        relativePath: "sample.ex",
      });

      expect(result.kind).toBe("text");
      expect(result.encoding).toBe("utf-8");
      expect(result.mimeType).toBe("text/plain");
      expect(result.content).toBe(content);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads unknown extension text files as text", async () => {
    const root = await createTempDir("paseo-file-explorer-");

    try {
      const filePath = path.join(root, "notes.customext");
      const content = "hello from a custom text file\n";
      await writeFile(filePath, content, "utf-8");

      const result = await readExplorerFile({
        root,
        relativePath: "notes.customext",
      });

      expect(result.kind).toBe("text");
      expect(result.encoding).toBe("utf-8");
      expect(result.mimeType).toBe("text/plain");
      expect(result.content).toBe(content);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["report.pdf", Buffer.from("%PDF-1.4\n%\x00\xff\n%%EOF", "binary")],
    ["report.PDF", Buffer.from("%PDF-1.4\n%%EOF")],
  ])("reports application/pdf for %s across file reads and downloads", async (name, bytes) => {
    const root = await createTempDir("paseo-file-pdf-");
    try {
      await writeFile(path.join(root, name), bytes);
      const target = { root, relativePath: name };
      expect(await readExplorerFile(target)).toMatchObject({
        kind: "binary",
        mimeType: "application/pdf",
      });
      expect(await readExplorerFileBytes(target)).toMatchObject({
        kind: "binary",
        mimeType: "application/pdf",
        bytes,
      });
      await streamExplorerFile(target, async (file) => {
        expect(file.kind).toBe("binary");
        expect(file.mimeType).toBe("application/pdf");
        const chunks: Uint8Array[] = [];
        for await (const chunk of file.chunks) chunks.push(chunk);
        expect(Buffer.concat(chunks)).toEqual(bytes);
      });
      expect(await getDownloadableFileInfo(target)).toMatchObject({ mimeType: "application/pdf" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("classifies files with null bytes as binary", async () => {
    const root = await createTempDir("paseo-file-explorer-");

    try {
      const filePath = path.join(root, "blob.weird");
      await writeFile(filePath, Buffer.from([0x48, 0x65, 0x00, 0x6c, 0x6f]));

      const result = await readExplorerFile({
        root,
        relativePath: "blob.weird",
      });

      expect(result.kind).toBe("binary");
      expect(result.encoding).toBe("none");
      expect(result.content).toBeUndefined();
      expect(result.mimeType).toBe("application/octet-stream");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails a stream when the file grows after its revision is advertised", async () => {
    const root = await createTempDir("paseo-file-stream-growth-");

    try {
      const filePath = path.join(root, "growing.log");
      const initial = Buffer.alloc(300 * 1024, 0x61);
      await writeFile(filePath, initial);
      await expect(
        streamExplorerFile({ root, relativePath: "growing.log" }, async (file) => {
          await appendFile(filePath, Buffer.alloc(300 * 1024, 0x62));
          for await (const _chunk of file.chunks) {
            // Consume through the advertised prefix before validating the revision.
          }
        }),
      ).rejects.toThrow("File changed during transfer");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails a stream when the file shrinks below its advertised size", async () => {
    const root = await createTempDir("paseo-file-stream-truncate-");

    try {
      const filePath = path.join(root, "shrinking.log");
      await writeFile(filePath, Buffer.alloc(300 * 1024, 0x61));

      await expect(
        streamExplorerFile({ root, relativePath: "shrinking.log" }, async (file) => {
          await truncate(filePath, 100 * 1024);
          for await (const _chunk of file.chunks) {
            // Consume until the stream detects the premature EOF.
          }
        }),
      ).rejects.toThrow("File changed during transfer");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails a stream when the file is overwritten in place", async () => {
    const root = await createTempDir("paseo-file-stream-overwrite-");

    try {
      const filePath = path.join(root, "changing.log");
      const initial = Buffer.alloc(600 * 1024, 0x61);
      await writeFile(filePath, initial);

      await expect(
        streamExplorerFile({ root, relativePath: "changing.log" }, async (file) => {
          let chunkIndex = 0;
          for await (const _chunk of file.chunks) {
            chunkIndex += 1;
            if (chunkIndex === 1) {
              const replacement = Buffer.alloc(initial.byteLength, 0x62);
              await writeFile(filePath, replacement);
            }
          }
        }),
      ).rejects.toThrow("File changed during transfer");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("classifies sampled text when UTF-8 crosses the sample boundary", async () => {
    const root = await createTempDir("paseo-file-stream-utf8-");

    try {
      const content = Buffer.concat([Buffer.alloc(8191, 0x61), Buffer.from("€"), Buffer.from("z")]);
      await writeFile(path.join(root, "sample.txt"), content);
      let kind: string | undefined;
      let encoding: string | undefined;

      await streamExplorerFile({ root, relativePath: "sample.txt" }, async (file) => {
        kind = file.kind;
        encoding = file.encoding;
      });

      expect(kind).toBe("text");
      expect(encoding).toBe("utf-8");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects incomplete UTF-8 when the whole file was sampled", async () => {
    const root = await createTempDir("paseo-file-stream-invalid-utf8-");

    try {
      await writeFile(path.join(root, "invalid.txt"), Buffer.from([0x61, 0xe2, 0x82]));
      let kind: string | undefined;

      await streamExplorerFile({ root, relativePath: "invalid.txt" }, async (file) => {
        kind = file.kind;
      });

      expect(kind).toBe("binary");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("detects binary bytes beyond the initial classification block", async () => {
    const root = await createTempDir("paseo-file-stream-late-binary-");

    try {
      const content = Buffer.concat([Buffer.alloc(8192, 0x61), Buffer.from([0xff])]);
      await writeFile(path.join(root, "late-binary.unknown"), content);
      let kind: string | undefined;

      await streamExplorerFile({ root, relativePath: "late-binary.unknown" }, async (file) => {
        kind = file.kind;
      });

      expect(kind).toBe("binary");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("expands a ~ prefix in relative paths against the user home directory", async () => {
    const root = await createHomeTempDir(".paseo-file-explorer-home-");

    try {
      const filePath = path.join(root, "sample.txt");
      await writeFile(filePath, "hello from home\n", "utf-8");

      const tildePath = `~/${path.relative(os.homedir(), filePath)}`;
      const result = await readExplorerFile({
        root,
        relativePath: tildePath,
      });

      expect(result.kind).toBe("text");
      expect(result.content).toBe("hello from home\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("allows home to be the scoped root for tilde file previews", async () => {
    const root = await createHomeTempDir(".paseo-file-explorer-home-root-");

    try {
      const filePath = path.join(root, "sample.txt");
      await writeFile(filePath, "hello from home root\n", "utf-8");

      const tildePath = `~/${path.relative(os.homedir(), filePath)}`;
      const result = await readExplorerFile({
        root: "~",
        relativePath: tildePath,
      });

      expect(result.kind).toBe("text");
      expect(result.path).toBe(path.relative(os.homedir(), filePath).split(path.sep).join("/"));
      expect(result.content).toBe("hello from home root\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects ~-prefixed paths that resolve outside the workspace", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-file-explorer-outside-home-"));

    try {
      await expect(
        readExplorerFile({
          root,
          relativePath: "~/some/file.txt",
        }),
      ).rejects.toThrow("Access outside of workspace is not allowed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("omits a literal ~ entry, whose listed path means the home directory", async () => {
    const root = await createTempDir("paseo-file-explorer-");
    try {
      await mkdir(path.join(root, "~"));
      await writeFile(path.join(root, "notes.txt"), "notes");

      const listing = await listDirectoryEntries({ root });

      expect(listing.entries.map((entry) => entry.path)).toEqual(["notes.txt"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("creates files and directories, refusing duplicates and separator names", async () => {
    const root = await createTempDir("paseo-entry-create-");
    try {
      const file = await createExplorerEntry({
        root,
        parentPath: ".",
        name: "notes.txt",
        kind: "file",
      });
      expect(file).toEqual({ status: "ok", path: "notes.txt" });
      expect((await stat(path.join(root, "notes.txt"))).isFile()).toBe(true);

      const dir = await createExplorerEntry({
        root,
        parentPath: ".",
        name: "docs",
        kind: "directory",
      });
      expect(dir).toEqual({ status: "ok", path: "docs" });
      const nested = await createExplorerEntry({
        root,
        parentPath: "docs",
        name: "guide.md",
        kind: "file",
      });
      expect(nested).toEqual({ status: "ok", path: "docs/guide.md" });

      const duplicate = await createExplorerEntry({
        root,
        parentPath: ".",
        name: "notes.txt",
        kind: "file",
      });
      expect(duplicate.status).toBe("error");

      const traversal = await createExplorerEntry({
        root,
        parentPath: ".",
        name: "../escape",
        kind: "directory",
      });
      expect(traversal.status).toBe("error");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("duplicates files and folders with collision-free sibling names", async () => {
    const root = await createTempDir("paseo-entry-duplicate-");
    try {
      await writeFile(path.join(root, "notes.txt"), "original", "utf8");
      const firstFileCopy = await duplicateExplorerEntry({
        root,
        relativePath: "notes.txt",
      });
      expect(firstFileCopy).toEqual({ status: "ok", path: "notes copy.txt" });
      expect(await readFile(path.join(root, "notes copy.txt"), "utf8")).toBe("original");

      const secondFileCopy = await duplicateExplorerEntry({
        root,
        relativePath: "notes.txt",
      });
      expect(secondFileCopy).toEqual({ status: "ok", path: "notes copy 2.txt" });

      await mkdir(path.join(root, "docs"));
      await writeFile(path.join(root, "docs", "guide.md"), "guide", "utf8");
      const folderCopy = await duplicateExplorerEntry({ root, relativePath: "docs" });
      expect(folderCopy).toEqual({ status: "ok", path: "docs copy" });
      expect(await readFile(path.join(root, "docs copy", "guide.md"), "utf8")).toBe("guide");

      await expect(duplicateExplorerEntry({ root, relativePath: "." })).resolves.toMatchObject({
        status: "error",
      });
      await expect(duplicateExplorerEntry({ root, relativePath: "missing.txt" })).resolves.toEqual({
        status: "error",
        error: "File or folder no longer exists",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("renames tracked entries with Git and untracked entries on the filesystem", async () => {
    const root = await createTempDir("paseo-entry-rename-");
    try {
      await runGitCommand(["init"], { cwd: root });
      await writeFile(path.join(root, "tracked.txt"), "tracked", "utf8");
      await mkdir(path.join(root, "tracked-folder"));
      await writeFile(path.join(root, "tracked-folder", "inside.txt"), "tracked", "utf8");
      await runGitCommand(["add", "."], { cwd: root });
      await runGitCommand(
        ["-c", "user.name=Paseo Test", "-c", "user.email=test@paseo.local", "commit", "-m", "base"],
        { cwd: root },
      );

      const tracked = await renameExplorerEntry({
        root,
        relativePath: "tracked.txt",
        name: "renamed.txt",
      });
      expect(tracked).toEqual({ status: "ok", path: "renamed.txt" });
      expect((await runGitCommand(["status", "--short"], { cwd: root })).stdout.trim()).toBe(
        "R  tracked.txt -> renamed.txt",
      );

      const trackedFolder = await renameExplorerEntry({
        root,
        relativePath: "tracked-folder",
        name: "renamed-folder",
      });
      expect(trackedFolder).toEqual({ status: "ok", path: "renamed-folder" });
      const gitStatus = (await runGitCommand(["status", "--short"], { cwd: root })).stdout;
      expect(gitStatus).toContain("tracked-folder/inside.txt -> renamed-folder/inside.txt");

      await writeFile(path.join(root, "untracked.txt"), "untracked", "utf8");
      const untracked = await renameExplorerEntry({
        root,
        relativePath: "untracked.txt",
        name: "moved.txt",
      });
      expect(untracked).toEqual({ status: "ok", path: "moved.txt" });
      expect((await stat(path.join(root, "moved.txt"))).isFile()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("renames an untracked bracketed filename without matching a tracked sibling", async () => {
    const root = await createTempDir("paseo-entry-literal-rename-");
    try {
      await runGitCommand(["init"], { cwd: root });
      await writeFile(path.join(root, "i.tsx"), "tracked\n", "utf8");
      await runGitCommand(["add", "i.tsx"], { cwd: root });
      await writeFile(path.join(root, "[id].tsx"), "untracked\n", "utf8");

      snapshotGitCommandRuntimeMetrics();
      const result = await renameExplorerEntry({
        root,
        relativePath: "[id].tsx",
        name: "renamed.tsx",
      });

      expect(result).toEqual({ status: "ok", path: "renamed.tsx" });
      expect(snapshotGitCommandRuntimeMetrics().operationsTop).toEqual([
        ["ls-files", 1],
        ["rev-parse", 1],
      ]);
      expect(await readFile(path.join(root, "renamed.tsx"), "utf8")).toBe("untracked\n");
      await expect(stat(path.join(root, "[id].tsx"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(path.join(root, "i.tsx"), "utf8")).toBe("tracked\n");
      expect((await runGitCommand(["ls-files", "-z"], { cwd: root })).stdout).toBe("i.tsx\0");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("renames an untracked bracketed folder without matching a tracked sibling", async () => {
    const root = await createTempDir("paseo-folder-literal-rename-");
    try {
      await runGitCommand(["init"], { cwd: root });
      await mkdir(path.join(root, "i"));
      await writeFile(path.join(root, "i", "route.tsx"), "tracked\n", "utf8");
      await runGitCommand(["add", "i"], { cwd: root });
      await mkdir(path.join(root, "[id]"));
      await writeFile(path.join(root, "[id]", "route.tsx"), "untracked\n", "utf8");

      const result = await renameExplorerEntry({ root, relativePath: "[id]", name: "route" });

      expect(result).toEqual({ status: "ok", path: "route" });
      expect(await readFile(path.join(root, "route", "route.tsx"), "utf8")).toBe("untracked\n");
      await expect(stat(path.join(root, "[id]"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(path.join(root, "i", "route.tsx"), "utf8")).toBe("tracked\n");
      expect((await runGitCommand(["ls-files", "-z"], { cwd: root })).stdout).toBe("i/route.tsx\0");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses Git to rename a tracked bracketed filename and preserves its tracked sibling", async () => {
    const root = await createTempDir("paseo-tracked-literal-rename-");
    try {
      await runGitCommand(["init"], { cwd: root });
      await writeFile(path.join(root, "[id].tsx"), "tracked route\n", "utf8");
      await writeFile(path.join(root, "i.tsx"), "tracked sibling\n", "utf8");
      await runGitCommand(["add", "--", "[id].tsx", "i.tsx"], { cwd: root });

      const result = await renameExplorerEntry({
        root,
        relativePath: "[id].tsx",
        name: "renamed.tsx",
      });

      expect(result).toEqual({ status: "ok", path: "renamed.tsx" });
      expect(await readFile(path.join(root, "renamed.tsx"), "utf8")).toBe("tracked route\n");
      await expect(stat(path.join(root, "[id].tsx"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(path.join(root, "i.tsx"), "utf8")).toBe("tracked sibling\n");
      expect((await runGitCommand(["ls-files", "-z"], { cwd: root })).stdout).toBe(
        "i.tsx\0renamed.tsx\0",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    {
      sourcePath: "[id].tsx",
      sourceFile: "[id].tsx",
      targetName: "renamed.tsx",
      targetFile: "renamed.tsx",
    },
    {
      sourcePath: "[id]",
      sourceFile: "[id]/route.tsx",
      targetName: "route",
      targetFile: "route/route.tsx",
    },
  ])(
    "keeps tracked renames in the index with inherited literal pathspecs ($sourcePath)",
    async ({ sourcePath, sourceFile, targetName, targetFile }) => {
      const root = await createTempDir("paseo-inherited-literal-rename-");
      try {
        vi.stubEnv("GIT_LITERAL_PATHSPECS", "1");
        await runGitCommand(["init"], { cwd: root });
        await mkdir(path.dirname(path.join(root, sourceFile)), { recursive: true });
        await writeFile(path.join(root, sourceFile), "tracked route\n", "utf8");
        await writeFile(path.join(root, "i.tsx"), "tracked sibling\n", "utf8");
        await runGitCommand(["add", "."], { cwd: root });

        const result = await renameExplorerEntry({
          root,
          relativePath: sourcePath,
          name: targetName,
        });

        expect(result).toEqual({ status: "ok", path: targetName });
        expect(await readFile(path.join(root, targetFile), "utf8")).toBe("tracked route\n");
        await expect(stat(path.join(root, sourcePath))).rejects.toMatchObject({ code: "ENOENT" });
        expect(await readFile(path.join(root, "i.tsx"), "utf8")).toBe("tracked sibling\n");
        expect((await runGitCommand(["ls-files", "-z"], { cwd: root })).stdout).toBe(
          `i.tsx\0${targetFile}\0`,
        );
        expect(process.env.GIT_LITERAL_PATHSPECS).toBe("1");
      } finally {
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("supports case-only renames for tracked and untracked files", async () => {
    const root = await createTempDir("paseo-entry-case-rename-");
    try {
      await runGitCommand(["init"], { cwd: root });
      await writeFile(path.join(root, "Tracked.txt"), "tracked", "utf8");
      await writeFile(path.join(root, "Loose.txt"), "untracked", "utf8");
      await runGitCommand(["add", "Tracked.txt"], { cwd: root });
      await runGitCommand(
        ["-c", "user.name=Paseo Test", "-c", "user.email=test@paseo.local", "commit", "-m", "base"],
        { cwd: root },
      );

      await expect(
        renameExplorerEntry({ root, relativePath: "Tracked.txt", name: "tracked.txt" }),
      ).resolves.toEqual({ status: "ok", path: "tracked.txt" });
      expect((await stat(path.join(root, "tracked.txt"))).isFile()).toBe(true);

      await expect(
        renameExplorerEntry({ root, relativePath: "Loose.txt", name: "loose.txt" }),
      ).resolves.toEqual({ status: "ok", path: "loose.txt" });
      expect((await stat(path.join(root, "loose.txt"))).isFile()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses invalid renames, existing targets, and the workspace root", async () => {
    const root = await createTempDir("paseo-entry-rename-errors-");
    try {
      await writeFile(path.join(root, "source.txt"), "source", "utf8");
      await writeFile(path.join(root, "existing.txt"), "existing", "utf8");
      await link(path.join(root, "source.txt"), path.join(root, "source-link.txt"));

      await expect(
        renameExplorerEntry({ root, relativePath: "source.txt", name: "existing.txt" }),
      ).resolves.toEqual({ status: "error", error: '"existing.txt" already exists' });
      await expect(
        renameExplorerEntry({ root, relativePath: "source.txt", name: "source-link.txt" }),
      ).resolves.toEqual({ status: "error", error: '"source-link.txt" already exists' });
      await expect(
        renameExplorerEntry({ root, relativePath: "source.txt", name: "../outside.txt" }),
      ).resolves.toEqual({ status: "error", error: "Name cannot contain path separators" });
      await expect(
        renameExplorerEntry({ root, relativePath: ".", name: "renamed-root" }),
      ).resolves.toEqual({ status: "error", error: "Cannot rename the workspace root" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("deletes files and directories but never the workspace root or outside paths", async () => {
    const root = await createTempDir("paseo-entry-delete-");
    try {
      await writeFile(path.join(root, "doomed.txt"), "bye", "utf8");
      const removedFile = await deleteExplorerEntry({ root, relativePath: "doomed.txt" });
      expect(removedFile).toEqual({ status: "ok", path: "doomed.txt" });
      await expect(stat(path.join(root, "doomed.txt"))).rejects.toThrow();

      await createExplorerEntry({ root, parentPath: ".", name: "nested", kind: "directory" });
      await writeFile(path.join(root, "nested", "inner.txt"), "hi", "utf8");
      const removedDir = await deleteExplorerEntry({ root, relativePath: "nested" });
      expect(removedDir).toEqual({ status: "ok", path: "nested" });
      await expect(stat(path.join(root, "nested"))).rejects.toThrow();

      const rootDelete = await deleteExplorerEntry({ root, relativePath: "." });
      expect(rootDelete.status).toBe("error");

      await expect(
        deleteExplorerEntry({ root, relativePath: "../outside" }),
      ).resolves.toMatchObject({ status: "error" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // The inline (non-streaming) read cap is applied server-side regardless of
  // any client-supplied maxBytes, so a huge file cannot OOM the daemon over JSON.

  it("rejects a file larger than the inline cap without reading it", async () => {
    expect(MAX_EXPLORER_INLINE_FILE_BYTES).toBe(10 * 1024 * 1024);
    const root = await createTempDir("paseo-file-inline-cap-");
    try {
      const filePath = path.join(root, "huge.txt");
      await writeFile(filePath, "");
      // Sparse file one byte over the cap: no bulk allocation needed to create it.
      await truncate(filePath, MAX_EXPLORER_INLINE_FILE_BYTES + 1);

      await expect(readExplorerFileBytes({ root, relativePath: "huge.txt" })).rejects.toThrow(
        "File is too large to display",
      );
      await expect(readExplorerFile({ root, relativePath: "huge.txt" })).rejects.toThrow(
        "File is too large to display",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads a file exactly at the inline cap unchanged", async () => {
    const root = await createTempDir("paseo-file-inline-cap-exact-");
    try {
      const filePath = path.join(root, "exact.txt");
      await writeFile(filePath, "");
      await truncate(filePath, MAX_EXPLORER_INLINE_FILE_BYTES);

      const result = await readExplorerFileBytes({ root, relativePath: "exact.txt" });

      expect(result.size).toBe(MAX_EXPLORER_INLINE_FILE_BYTES);
      expect(result.bytes.byteLength).toBe(MAX_EXPLORER_INLINE_FILE_BYTES);
      // Sparse zeros classify as binary, as before the cap existed.
      expect(result.kind).toBe("binary");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a file that grows past the inline cap between stat and read", async () => {
    const root = await createTempDir("paseo-file-inline-cap-growth-");
    try {
      const filePath = path.join(root, "growing.txt");
      await writeFile(filePath, "small at stat time", "utf8");

      // Force the stat->read interleaving deterministically: the first read
      // grows the file past the cap before any byte is consumed. Patching
      // FileHandle.prototype.read is the seam (the ESM fs namespace itself is
      // not configurable); every other operation stays on the real filesystem.
      const probeHandle = await open(filePath, "r");
      const handlePrototype = Object.getPrototypeOf(probeHandle) as typeof probeHandle;
      await probeHandle.close();
      const originalRead = handlePrototype.read;
      let grown = false;
      const readSpy = vi.spyOn(handlePrototype, "read").mockImplementation(async function (
        this: unknown,
        ...readArgs: unknown[]
      ) {
        if (!grown) {
          grown = true;
          await appendFile(filePath, Buffer.alloc(MAX_EXPLORER_INLINE_FILE_BYTES + 1));
        }
        return (originalRead as (...a: unknown[]) => Promise<unknown>).apply(this, readArgs);
      });

      try {
        await expect(readExplorerFileBytes({ root, relativePath: "growing.txt" })).rejects.toThrow(
          "File is too large to display",
        );
      } finally {
        readSpy.mockRestore();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("serializes concurrent writes at the same revision: exactly one written, one conflict", async () => {
    const root = await createTempDir("paseo-file-write-race-");
    try {
      const filePath = path.join(root, "notes.txt");
      await writeFile(filePath, "before", "utf8");
      const current = await getExplorerFileVersion({ root, relativePath: "notes.txt" });
      expect(current.status).toBe("ready");
      if (current.status !== "ready") return;

      // Barrier on rename: hold the first writer at its rename (after its
      // revision re-check passed, while it holds the per-path write lock).
      // Without per-path serialization both re-checks pass against the old
      // revision and both renames land (lost update). With it, the second
      // writer queues on the lock, so when released it re-checks against
      // the winner's revision and conflicts.
      // The rename spy goes on the CJS `fs.promises` object (the ESM
      // namespace exports are not configurable); the service looks `rename`
      // up on that same object at call time. All other renames stay real.
      const realRename = fs.promises.rename;
      let targetRenameAttempts = 0;
      let releaseFirstRename: () => void = () => undefined;
      const firstRenameRelease = new Promise<void>((resolve) => {
        releaseFirstRename = resolve;
      });
      let signalFirstRename: () => void = () => undefined;
      const firstRenameReached = new Promise<void>((resolve) => {
        signalFirstRename = resolve;
      });
      // The service renames onto the canonical (realpath) target, which on
      // macOS differs from the tmpdir path by the /private prefix.
      const canonicalFilePath = await realpath(filePath);
      const renameSpy = vi
        .spyOn(fs.promises, "rename")
        .mockImplementation(async (oldPath, newPath) => {
          if (String(newPath) !== canonicalFilePath) {
            return realRename(oldPath, newPath);
          }
          targetRenameAttempts += 1;
          if (targetRenameAttempts === 1) {
            signalFirstRename();
            await firstRenameRelease;
          }
          return realRename(oldPath, newPath);
        });

      // Deterministic contention signal, no wall clock: each writer closes
      // exactly two handles before it tries to acquire the write lock — the
      // initial read handle and the temporary-file handle (the temp close is
      // the last step before the lock). The fourth close overall therefore
      // means the second writer has finished its temp phase and is entering
      // the lock queue while the first writer is held at the rename barrier
      // inside the lock, at any CI speed. `close` is an own property of each
      // FileHandle (not on its prototype), so handles are wrapped as they
      // are opened through the CJS `fs.promises` object, same seam as rename.
      let handleCloseCount = 0;
      let signalSecondWriterAtLock: () => void = () => undefined;
      const secondWriterAtLock = new Promise<void>((resolve) => {
        signalSecondWriterAtLock = resolve;
      });
      const realOpen = fs.promises.open;
      fs.promises.open = (async (...args: unknown[]) => {
        const handle = await (realOpen as (...a: unknown[]) => Promise<unknown>)(...args);
        const fileHandle = handle as { close: () => Promise<void> };
        const originalClose = fileHandle.close.bind(fileHandle);
        fileHandle.close = async () => {
          handleCloseCount += 1;
          if (handleCloseCount === 4) {
            signalSecondWriterAtLock();
          }
          await originalClose();
        };
        return handle;
      }) as typeof fs.promises.open;

      try {
        const writeA = writeExplorerFile({
          root,
          relativePath: "notes.txt",
          content: "edit A",
          expectedModifiedAt: current.modifiedAt,
          expectedRevision: current.revision,
        });
        const writeB = writeExplorerFile({
          root,
          relativePath: "notes.txt",
          content: "edit B",
          expectedModifiedAt: current.modifiedAt,
          expectedRevision: current.revision,
        });

        await firstRenameReached;
        await secondWriterAtLock;
        releaseFirstRename();

        const [resultA, resultB] = await Promise.all([writeA, writeB]);
        expect([resultA.status, resultB.status].sort()).toEqual(["conflict", "written"]);
        const winnerContent = resultA.status === "written" ? "edit A" : "edit B";
        expect(await readFile(filePath, "utf8")).toBe(winnerContent);
        const loser = resultA.status === "written" ? resultB : resultA;
        expect(loser.status).toBe("conflict");
        if (loser.status === "conflict") {
          expect(loser.version.status).toBe("ready");
        }
        // No temporary files left behind by either writer.
        expect(await readdir(root)).toEqual(["notes.txt"]);
      } finally {
        renameSpy.mockRestore();
        fs.promises.open = realOpen;
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
