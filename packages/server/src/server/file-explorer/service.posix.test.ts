// POSIX-only: symlink fixtures
/* eslint-disable max-nested-callbacks */
import { promises as fs } from "node:fs";
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  getDownloadableFileInfo,
  getExplorerFileVersion,
  listDirectoryEntries,
  readExplorerFile,
  resolveExplorerFilePath,
  streamExplorerFile,
  writeExplorerFile,
} from "./service.js";
import { isPlatform } from "../../test-utils/platform.js";

async function createTempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

async function streamExplorerFileText({
  root,
  relativePath,
}: {
  root: string;
  relativePath: string;
}): Promise<string> {
  let text = "";
  await streamExplorerFile({ root, relativePath }, async (file) => {
    for await (const chunk of file.chunks) {
      text += Buffer.from(chunk).toString("utf-8");
    }
  });
  return text;
}

describe.skipIf(isPlatform("win32"))("service POSIX-only", () => {
  it("resolves the workspace root once while listing children through a symlink", async () => {
    const root = await createTempDir("paseo-file-explorer-");
    const lookups = vi.spyOn(fs, "realpath");
    try {
      await mkdir(path.join(root, "src"));
      await symlink("src", path.join(root, "alias"));
      await writeFile(path.join(root, "src", "notes.txt"), "notes");
      await symlink("notes.txt", path.join(root, "src", "link.txt"));
      await symlink("../..", path.join(root, "src", "outside"));

      const listing = await listDirectoryEntries({ root, relativePath: "alias" });

      expect(listing.path).toBe("alias");
      expect(listing.entries).toMatchObject([
        { path: "alias/link.txt", kind: "file", size: 5 },
        { path: "alias/notes.txt", kind: "file", size: 5 },
      ]);
      expect(lookups.mock.calls.filter(([target]) => target === root)).toHaveLength(1);
    } finally {
      lookups.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("lists a workspace opened through a symlinked root", async () => {
    const temp = await createTempDir("paseo-file-explorer-");
    try {
      await mkdir(path.join(temp, "real", "src"), { recursive: true });
      await writeFile(path.join(temp, "real", "notes.txt"), "notes");
      // The shape of a macOS temporary directory, where /var links to /private/var.
      await symlink("real", path.join(temp, "workspace"));

      const listing = await listDirectoryEntries({ root: path.join(temp, "workspace") });

      expect(listing.entries.map((entry) => entry.path).sort()).toEqual(["notes.txt", "src"]);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

  it("lists directory entries even when a dangling symlink exists", async () => {
    const root = await createTempDir("paseo-file-explorer-");

    try {
      await mkdir(path.join(root, "packages", "server"), { recursive: true });
      const serverDir = path.join(root, "packages", "server");
      await writeFile(path.join(serverDir, "README.md"), "# server\n", "utf-8");
      await symlink("CLAUDE.md", path.join(serverDir, "AGENTS.md"));

      const result = await listDirectoryEntries({
        root,
        relativePath: "packages/server",
      });

      expect(result.path).toBe("packages/server");
      const names = result.entries.map((entry) => entry.name);
      expect(names).toContain("README.md");
      expect(names).not.toContain("AGENTS.md");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads files through a symlinked folder that points outside the workspace", async () => {
    const root = await createTempDir("paseo-file-explorer-");
    const outsideRoot = await createTempDir("paseo-file-explorer-outside-");

    try {
      const externalDir = path.join(outsideRoot, "assets");
      await mkdir(externalDir);
      const externalFile = path.join(externalDir, "image.txt");
      await writeFile(externalFile, "outside payload\n", "utf-8");
      await symlink(externalDir, path.join(root, "assets"));

      const file = await readExplorerFile({ root, relativePath: "assets/image.txt" });
      expect(file.path).toBe("assets/image.txt");
      expect(file.content).toBe("outside payload\n");
      await expect(
        readExplorerFile({ root, relativePath: path.join(root, "assets/image.txt") }),
      ).resolves.toMatchObject({ path: "assets/image.txt", content: "outside payload\n" });
      await expect(
        getExplorerFileVersion({ root, relativePath: "assets/image.txt" }),
      ).resolves.toMatchObject({ status: "ready", path: "assets/image.txt", kind: "text" });
      await expect(
        getDownloadableFileInfo({ root, relativePath: "assets/image.txt" }),
      ).resolves.toMatchObject({ path: "assets/image.txt", fileName: "image.txt" });
      expect(await resolveExplorerFilePath({ root, relativePath: "assets/image.txt" })).toBe(
        await realpath(externalFile),
      );
      const streamed = await streamExplorerFileText({ root, relativePath: "assets/image.txt" });
      expect(streamed).toBe("outside payload\n");

      await expect(
        writeExplorerFile({
          root,
          relativePath: "assets/image.txt",
          content: "changed\n",
          expectedModifiedAt: file.modifiedAt,
        }),
      ).resolves.toEqual({
        status: "error",
        error: "Access outside of workspace is not allowed",
      });
      expect(await readFile(externalFile, "utf-8")).toBe("outside payload\n");
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outsideRoot, { recursive: true, force: true });
    }
  });

  it("skips listed symlink entries that resolve outside the workspace", async () => {
    const root = await createTempDir("paseo-file-explorer-");
    const outsideRoot = await createTempDir("paseo-file-explorer-outside-");

    try {
      await writeFile(path.join(root, "visible.txt"), "visible\n", "utf-8");
      const externalFile = path.join(outsideRoot, "secret.txt");
      await writeFile(externalFile, "top secret\n", "utf-8");
      await symlink(externalFile, path.join(root, "secret-link.txt"));

      const result = await listDirectoryEntries({ root });

      const names = result.entries.map((entry) => entry.name);
      expect(names).toContain("visible.txt");
      expect(names).not.toContain("secret-link.txt");
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outsideRoot, { recursive: true, force: true });
    }
  });

  it("lists symlinks to directories as directories", async () => {
    const root = await createTempDir("paseo-file-explorer-");

    try {
      await mkdir(path.join(root, "private", "tmp"), { recursive: true });
      await writeFile(path.join(root, "private", "tmp", "inside.txt"), "inside\n", "utf-8");
      await writeFile(path.join(root, "notes.txt"), "notes\n", "utf-8");
      await symlink("private/tmp", path.join(root, "tmp"));
      await symlink("notes.txt", path.join(root, "notes-link.txt"));

      const result = await listDirectoryEntries({ root });
      const kinds = Object.fromEntries(result.entries.map((entry) => [entry.name, entry.kind]));

      expect(kinds.tmp).toBe("directory");
      expect(kinds["notes-link.txt"]).toBe("file");
      expect(kinds.private).toBe("directory");

      const nested = await listDirectoryEntries({ root, relativePath: "tmp" });
      expect(nested.entries.map((entry) => entry.name)).toEqual(["inside.txt"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.getuid?.() === 0)(
    "lists readable siblings when a child cannot be resolved",
    async () => {
      const root = await createTempDir("paseo-file-explorer-");
      const locked = path.join(root, "locked");
      try {
        await mkdir(locked);
        await mkdir(path.join(locked, "child"));
        await mkdir(path.join(root, "normal"));
        await writeFile(path.join(root, "visible.txt"), "readable");
        // POSIX realpath can resolve the locked directory itself, but cannot traverse it.
        await symlink("locked/child", path.join(root, "denied"));
        await chmod(locked, 0o000);

        const result = await listDirectoryEntries({ root });

        expect(result.entries.map((entry) => entry.name).sort()).toEqual([
          "locked",
          "normal",
          "visible.txt",
        ]);
        await expect(listDirectoryEntries({ root, relativePath: "locked" })).rejects.toMatchObject({
          code: "EACCES",
        });
      } finally {
        await chmod(locked, 0o700);
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("uses canonical paths for downloadable symlink targets inside the workspace", async () => {
    const root = await createTempDir("paseo-file-explorer-");

    try {
      const target = path.join(root, "safe.txt");
      const link = path.join(root, "safe-link.txt");
      await writeFile(target, "safe\n", "utf-8");
      await symlink("safe.txt", link);

      const file = await readExplorerFile({
        root,
        relativePath: "safe-link.txt",
      });
      const info = await getDownloadableFileInfo({
        root,
        relativePath: "safe-link.txt",
      });

      expect(file.path).toBe("safe-link.txt");
      expect(file.content).toBe("safe\n");
      expect(info.path).toBe("safe-link.txt");
      expect(info.fileName).toBe("safe-link.txt");
      expect(info.absolutePath).toBe(await realpath(target));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
