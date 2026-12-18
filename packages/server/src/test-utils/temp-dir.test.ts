import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { createTempDir, createTempDirSync, removeTempDir, removeTempDirSync } from "./temp-dir.js";

describe("temp-dir", () => {
  test("createTempDir and createTempDirSync return existing directories resolved to native realpaths", async () => {
    const asyncDir = await createTempDir("paseo-temp-async-");
    const syncDir = createTempDirSync("paseo-temp-sync-");

    expect(existsSync(asyncDir)).toBe(true);
    expect(statSync(asyncDir).isDirectory()).toBe(true);
    expect(path.basename(asyncDir).startsWith("paseo-temp-async-")).toBe(true);
    expect(asyncDir).toBe(realpathSync.native(asyncDir));

    expect(existsSync(syncDir)).toBe(true);
    expect(statSync(syncDir).isDirectory()).toBe(true);
    expect(path.basename(syncDir).startsWith("paseo-temp-sync-")).toBe(true);
    expect(syncDir).toBe(realpathSync.native(syncDir));
    expect(asyncDir).not.toBe(syncDir);
  });

  test("resolves symlinked temp roots through realpathSync.native", async () => {
    const scratchRoot = await createTempDir("paseo-temp-symlink-root-");
    const realTarget = path.join(scratchRoot, "real-tmp");
    const symlinkTmp = path.join(scratchRoot, "link-tmp");
    mkdirSync(realTarget, { recursive: true });
    symlinkSync(realTarget, symlinkTmp, process.platform === "win32" ? "junction" : "dir");

    const previousEnv = {
      TMPDIR: process.env.TMPDIR,
      TMP: process.env.TMP,
      TEMP: process.env.TEMP,
    };

    try {
      process.env.TMPDIR = symlinkTmp;
      process.env.TMP = symlinkTmp;
      process.env.TEMP = symlinkTmp;

      const asyncDir = await createTempDir("paseo-symlink-async-");
      const syncDir = createTempDirSync("paseo-symlink-sync-");
      const expectedParent = realpathSync.native(realTarget);

      expect(path.dirname(asyncDir)).toBe(expectedParent);
      expect(path.dirname(syncDir)).toBe(expectedParent);
    } finally {
      restoreEnv("TMPDIR", previousEnv.TMPDIR);
      restoreEnv("TMP", previousEnv.TMP);
      restoreEnv("TEMP", previousEnv.TEMP);
    }
  });

  describe("automatic cleanup (default cleanup: test)", () => {
    const createdDirs: string[] = [];

    afterAll(() => {
      expect(createdDirs).toHaveLength(2);
      for (const dir of createdDirs) {
        expect(existsSync(dir)).toBe(false);
      }
    });

    test("registers onTestFinished removal for both async and sync directories", async () => {
      const asyncDir = await createTempDir("paseo-auto-async-");
      const syncDir = createTempDirSync("paseo-auto-sync-");

      mkdirSync(path.join(asyncDir, "nested"), { recursive: true });
      writeFileSync(path.join(asyncDir, "nested", "file.txt"), "async");
      mkdirSync(path.join(syncDir, "nested"), { recursive: true });
      writeFileSync(path.join(syncDir, "nested", "file.txt"), "sync");

      createdDirs.push(asyncDir, syncDir);
      expect(existsSync(asyncDir)).toBe(true);
      expect(existsSync(syncDir)).toBe(true);
    });
  });

  describe("manual cleanup (cleanup: manual)", () => {
    let manualAsyncDir: string | undefined;
    let manualSyncDir: string | undefined;

    afterAll(async () => {
      expect(manualAsyncDir).toBeDefined();
      expect(manualSyncDir).toBeDefined();
      if (!manualAsyncDir || !manualSyncDir) {
        return;
      }

      expect(existsSync(manualAsyncDir)).toBe(true);
      expect(existsSync(manualSyncDir)).toBe(true);

      await removeTempDir(manualAsyncDir);
      removeTempDirSync(manualSyncDir);

      expect(existsSync(manualAsyncDir)).toBe(false);
      expect(existsSync(manualSyncDir)).toBe(false);
    });

    test("preserves directories across test completion until explicitly removed", async () => {
      manualAsyncDir = await createTempDir("paseo-manual-async-", { cleanup: "manual" });
      manualSyncDir = createTempDirSync("paseo-manual-sync-", { cleanup: "manual" });

      writeFileSync(path.join(manualAsyncDir, "keep.txt"), "keep-async");
      writeFileSync(path.join(manualSyncDir, "keep.txt"), "keep-sync");

      expect(existsSync(manualAsyncDir)).toBe(true);
      expect(existsSync(manualSyncDir)).toBe(true);
    });
  });

  test("removeTempDir removes nested trees and is idempotent on missing paths", async () => {
    const dir = await createTempDir("paseo-remove-async-", { cleanup: "manual" });
    const nestedFile = path.join(dir, "a", "b", "c.txt");
    mkdirSync(path.dirname(nestedFile), { recursive: true });
    writeFileSync(nestedFile, "payload");

    await removeTempDir(dir);
    expect(existsSync(dir)).toBe(false);

    await expect(removeTempDir(dir)).resolves.toBeUndefined();
    await expect(removeTempDir(path.join(dir, "never-existed"))).resolves.toBeUndefined();
  });

  test("removeTempDirSync removes nested trees and is idempotent on missing paths", () => {
    const dir = createTempDirSync("paseo-remove-sync-", { cleanup: "manual" });
    const nestedFile = path.join(dir, "a", "b", "c.txt");
    mkdirSync(path.dirname(nestedFile), { recursive: true });
    writeFileSync(nestedFile, "payload");

    removeTempDirSync(dir);
    expect(existsSync(dir)).toBe(false);

    expect(() => removeTempDirSync(dir)).not.toThrow();
    expect(() => removeTempDirSync(path.join(dir, "never-existed"))).not.toThrow();
  });

  describe("cleanup when onTestFinished registration fails", () => {
    const leakPrefix = `paseo-leak-check-${randomUUID()}-`;
    let asyncError: unknown;
    let syncError: unknown;

    beforeAll(async () => {
      try {
        await createTempDir(leakPrefix);
      } catch (error) {
        asyncError = error;
      }

      try {
        createTempDirSync(leakPrefix);
      } catch (error) {
        syncError = error;
      }
    });

    test("removes newly created directories before rethrowing when called outside a test", () => {
      expect(asyncError).toBeInstanceOf(Error);
      expect(syncError).toBeInstanceOf(Error);

      expect(listTempEntriesWithPrefix(leakPrefix)).toEqual([]);
    });
  });
});

function listTempEntriesWithPrefix(prefix: string): string[] {
  return readdirSync(realpathSync.native(os.tmpdir())).filter((entry) => entry.startsWith(prefix));
}

function restoreEnv(name: string, previousValue: string | undefined): void {
  if (previousValue === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = previousValue;
}
