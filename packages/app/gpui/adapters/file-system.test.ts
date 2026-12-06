import fs, { promises } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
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
