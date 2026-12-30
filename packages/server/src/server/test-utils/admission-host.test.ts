import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { snapshotSeededHome } from "./admission-host.js";

test("an admission snapshot includes committed WAL rows without copying SQLite sidecars", async () => {
  const root = await createTempDir("admission-snapshot-");
  const source = path.join(root, "source");
  const snapshot = path.join(root, "snapshot");
  await mkdir(path.join(source, "nested"), { recursive: true });
  await writeFile(path.join(source, "nested", "paseo.db-wal"), "unrelated");
  const writer = new DatabaseSync(path.join(source, "paseo.db"));
  try {
    expect(writer.prepare("PRAGMA journal_mode = WAL").get()).toEqual({ journal_mode: "wal" });
    writer.exec(`
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE seed (id INTEGER PRIMARY KEY);
      INSERT INTO seed VALUES (1);
      PRAGMA wal_checkpoint(TRUNCATE);
      INSERT INTO seed VALUES (2);
      BEGIN;
      INSERT INTO seed VALUES (3);
    `);
    await snapshotSeededHome(source, snapshot);
    writer.exec("ROLLBACK");
  } finally {
    writer.close();
  }

  expect((await readdir(snapshot)).sort()).toEqual(["nested", "paseo.db"]);
  expect(await readFile(path.join(snapshot, "nested", "paseo.db-wal"), "utf8")).toBe("unrelated");
  const copy = new DatabaseSync(path.join(snapshot, "paseo.db"), { readOnly: true });
  try {
    expect(copy.prepare("SELECT id FROM seed ORDER BY id").all()).toEqual([{ id: 1 }, { id: 2 }]);
  } finally {
    copy.close();
  }
});

test("a missing seed database fails the snapshot without creating an empty database", async () => {
  const root = await createTempDir("admission-snapshot-");
  const source = path.join(root, "source");
  await mkdir(source);
  await expect(snapshotSeededHome(source, path.join(root, "snapshot"))).rejects.toThrow();
  expect(await readdir(source)).toEqual([]);
});
