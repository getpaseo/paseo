import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getAsyncStorageFilePath,
  parseAsyncStorageRecord,
} from "../../../gpui/adapters/async-storage-path";
import { resolveInitialAppSettings } from "./initial-settings.gpui";
import { APP_SETTINGS_KEY } from "./keys";
import { DEFAULT_CLIENT_SETTINGS } from "./storage";

const tempDirs: string[] = [];

function createTempAppDataDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-initial-settings-"));
  tempDirs.push(dir);
  return dir;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function readFromTempStorage(appDataDir: string) {
  return resolveInitialAppSettings((key) => {
    try {
      const filePath = getAsyncStorageFilePath(appDataDir, sha256(key));
      return parseAsyncStorageRecord(readFileSync(filePath, "utf8"));
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return null;
      throw error;
    }
  });
}

function writeStorageRecord(appDataDir: string, key: string, value: string): void {
  const filePath = getAsyncStorageFilePath(appDataDir, sha256(key));
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify({ key, value }), "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("initial-settings.gpui", () => {
  it("falls back to DEFAULT_CLIENT_SETTINGS when storage file or reader is missing", () => {
    const appDataDir = createTempAppDataDir();

    expect(readFromTempStorage(appDataDir)).toEqual(DEFAULT_CLIENT_SETTINGS);
    expect(resolveInitialAppSettings(null)).toEqual(DEFAULT_CLIENT_SETTINGS);
  });

  it("normalizes persisted settings from the GPUI storage envelope", () => {
    const appDataDir = createTempAppDataDir();
    writeStorageRecord(
      appDataDir,
      APP_SETTINGS_KEY,
      JSON.stringify({ theme: "claude", uiBaseFontSize: 16, codeFontSize: 14 }),
    );

    expect(readFromTempStorage(appDataDir)).toMatchObject({
      theme: "claude",
      uiBaseFontSize: 16,
      codeFontSize: 14,
    });
  });

  it("preserves legacy auto theme when a persisted settings object omits theme", () => {
    const appDataDir = createTempAppDataDir();
    writeStorageRecord(appDataDir, APP_SETTINGS_KEY, JSON.stringify({ uiBaseFontSize: 15 }));

    expect(readFromTempStorage(appDataDir).theme).toBe("auto");
  });

  it("falls back gracefully on corrupt outer or inner JSON or read failure", () => {
    const outerCorruptDir = createTempAppDataDir();
    const outerPath = getAsyncStorageFilePath(outerCorruptDir, sha256(APP_SETTINGS_KEY));
    mkdirSync(path.dirname(outerPath), { recursive: true });
    writeFileSync(outerPath, "{not-json", "utf8");
    expect(readFromTempStorage(outerCorruptDir)).toEqual(DEFAULT_CLIENT_SETTINGS);

    const innerCorruptDir = createTempAppDataDir();
    writeStorageRecord(innerCorruptDir, APP_SETTINGS_KEY, "{not-json");
    expect(readFromTempStorage(innerCorruptDir)).toEqual(DEFAULT_CLIENT_SETTINGS);

    expect(
      resolveInitialAppSettings(() => {
        throw new Error("disk error");
      }),
    ).toEqual(DEFAULT_CLIENT_SETTINGS);
  });
});
