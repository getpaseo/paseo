import fs, { promises } from "node:fs";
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
