import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { findOversizedFiles } from "./check-web-export-size.mjs";

async function withDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "web-export-size-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("reports nested files at or over the ceiling and ignores smaller ones", async () => {
  await withDir(async (dir) => {
    const js = path.join(dir, "_expo", "static", "js", "web");
    await mkdir(js, { recursive: true });
    await writeFile(path.join(js, "index-small.js"), Buffer.alloc(99));
    await writeFile(path.join(js, "index-edge.js"), Buffer.alloc(100));
    await writeFile(path.join(js, "index-big.js"), Buffer.alloc(101));

    const oversized = await findOversizedFiles(dir, 100);

    assert.deepEqual(oversized.map(({ file, size }) => [path.basename(file), size]).sort(), [
      ["index-big.js", 101],
      ["index-edge.js", 100],
    ]);
  });
});

test("passes an export whose files are all under the ceiling", async () => {
  await withDir(async (dir) => {
    await writeFile(path.join(dir, "index.html"), "<html></html>");
    assert.deepEqual(await findOversizedFiles(dir, 100), []);
  });
});
