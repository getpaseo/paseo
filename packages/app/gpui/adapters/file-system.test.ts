import fs, { promises } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { createFileSystem } from "./file-system-ops";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("File.write and writeAsStringAsync create missing cache parent directories on first write", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-fs-"));
  tempDirs.push(root);
  const { Directory, File, Paths, writeAsStringAsync } = createFileSystem({
    fs,
    promises,
    paths: { appCache: path.join(root, "cache"), appData: path.join(root, "data") },
  });

  const file = new File(new Directory(Paths.cache), "report.txt");
  expect(file.exists).toBe(false);
  file.write(new Uint8Array([65, 66, 67]));
  expect(file.exists).toBe(true);
  expect(await file.text()).toBe("ABC");

  const asyncUri = `${Paths.document}nested/note.txt`;
  await writeAsStringAsync(asyncUri, "hello");
  expect(fs.readFileSync(asyncUri.replace(/^file:\/\//, ""), "utf8")).toBe("hello");
});

test("overlapping createDownloadResumable transfers keep distinct targets and clean up failures", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-dl-"));
  tempDirs.push(root);
  const { createDownloadResumable, Directory, File, Paths } = createFileSystem({
    fs,
    promises,
    paths: { appCache: path.join(root, "cache"), appData: path.join(root, "data") },
  });

  let releaseFirst: (() => void) | null = null;
  let firstRequested!: () => void;
  const firstRequestedPromise = new Promise<void>((resolve) => {
    firstRequested = resolve;
  });

  const server = http.createServer((req, res) => {
    if (req.url === "/a/report.txt") {
      firstRequested();
      releaseFirst = () => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("first-report");
      };
      return;
    }
    if (req.url === "/b/report.txt") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("second-report");
      return;
    }
    res.writeHead(500);
    res.end("boom");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected ephemeral IPv4 server address");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const resolveSlot = (name: string) => {
      const dir = new Directory(Paths.cache);
      let candidate = new File(dir, name);
      let index = 1;
      while (candidate.exists) {
        candidate = new File(dir, `report (${index}).txt`);
        index += 1;
      }
      return candidate.uri;
    };

    const firstUri = resolveSlot("report.txt");
    const first = createDownloadResumable(`${baseUrl}/a/report.txt`, firstUri);
    const firstDone = first.downloadAsync();
    await firstRequestedPromise;

    const secondUri = resolveSlot("report.txt");
    expect(secondUri).not.toBe(firstUri);
    const second = createDownloadResumable(`${baseUrl}/b/report.txt`, secondUri);
    const secondResult = await second.downloadAsync();

    releaseFirst?.();
    const firstResult = await firstDone;

    expect(firstResult.uri).toBe(firstUri);
    expect(secondResult.uri).toBe(secondUri);
    expect(fs.readFileSync(firstResult.uri.replace(/^file:\/\//, ""), "utf8")).toBe("first-report");
    expect(fs.readFileSync(secondResult.uri.replace(/^file:\/\//, ""), "utf8")).toBe(
      "second-report",
    );

    const failedUri = resolveSlot("report.txt");
    const failed = createDownloadResumable(`${baseUrl}/error`, failedUri);
    await expect(failed.downloadAsync()).rejects.toThrow("Download failed: 500");
    expect(new File(failedUri).exists).toBe(false);

    // Staging in a private directory must neither collide with `.part` filenames nor exceed 255B.
    const partNamedUri = resolveSlot("report.txt.2.part");
    const partNamedResult = await createDownloadResumable(
      `${baseUrl}/b/report.txt`,
      partNamedUri,
    ).downloadAsync();
    const adjacentResult = await createDownloadResumable(
      `${baseUrl}/b/report.txt`,
      resolveSlot("adjacent.txt"),
    ).downloadAsync();
    expect(fs.readFileSync(partNamedResult.uri.replace(/^file:\/\//, ""), "utf8")).toBe(
      "second-report",
    );
    expect(fs.readFileSync(adjacentResult.uri.replace(/^file:\/\//, ""), "utf8")).toBe(
      "second-report",
    );

    const maxName = `${"x".repeat(251)}.txt`;
    const maxNameResult = await createDownloadResumable(
      `${baseUrl}/b/report.txt`,
      resolveSlot(maxName),
    ).downloadAsync();
    expect(fs.readFileSync(maxNameResult.uri.replace(/^file:\/\//, ""), "utf8")).toBe(
      "second-report",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// Reading through this file system returns the OS path the adapter would open.
const { readAsStringAsync: openedPath } = createFileSystem({
  fs,
  promises: { ...promises, readFile: async (target: string) => target },
  paths: { appCache: "/cache", appData: "/data" },
});

test.each([
  [
    "file:///Users/moboudra/Desktop/Screenshot%202026-12-22%20at%2019.32.24.png",
    "/Users/moboudra/Desktop/Screenshot 2026-12-22 at 19.32.24.png",
  ],
  ["file:///tmp/100%25%20caf%C3%A9.png", "/tmp/100% café.png"],
  ["file:///tmp/issue%20%231%3F.png", "/tmp/issue #1?.png"],
  ["file://localhost/Users/me/my%20pic.png", "/Users/me/my pic.png"],
  ["file:///C:/Users/me/my%20pic.png", "C:/Users/me/my pic.png"],
  ["file:///tmp/100%%20real.png", "/tmp/100%%20real.png"],
  ["file:///tmp/broken%E9.png", "/tmp/broken%E9.png"],
  ["/tmp/100% real.png", "/tmp/100% real.png"],
  ["/tmp/report%20final.pdf", "/tmp/report%20final.pdf"],
])("opens %s as %s", async (uri, expected) => {
  expect(await openedPath(uri)).toBe(expected);
});

test("files with URI-reserved characters in their names keep those names", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-names-"));
  tempDirs.push(root);
  const { Directory, File } = createFileSystem({
    fs,
    promises,
    paths: { appCache: path.join(root, "cache"), appData: path.join(root, "data") },
  });

  for (const name of ["report%20final.txt", "100%25.txt", "issue #1.txt"]) {
    const file = new File(new Directory(root), name);
    file.write(name);

    expect(file.name).toBe(name);
    expect(fs.readFileSync(path.join(root, name), "utf8")).toBe(name);
    // Other consumers, such as the renderer, parse `uri` as a standard file URL.
    expect(fileURLToPath(file.uri)).toBe(path.join(root, name));
  }
  // Windows cannot create a name with `?`, so only its URI is checked.
  expect(fileURLToPath(new File(root, "why?.txt").uri)).toBe(path.join(root, "why?.txt"));
});

test("opens the named file when its encoded-looking name has a decoded neighbor", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-gpui-neighbor-"));
  tempDirs.push(root);
  const { File, getInfoAsync } = createFileSystem({
    fs,
    promises,
    paths: { appCache: path.join(root, "cache"), appData: path.join(root, "data") },
  });
  fs.writeFileSync(path.join(root, "My%20Report.pdf"), "attached");
  fs.writeFileSync(path.join(root, "My Report.pdf"), "neighbor file");
  // The URI the app's `pathToFileUri` builds for the first file.
  const uri = `file://${root}/My%2520Report.pdf`;

  expect(await getInfoAsync(uri)).toMatchObject({ exists: true, size: "attached".length });
  expect(Buffer.from(await new File(uri).bytes()).toString()).toBe("attached");
});
