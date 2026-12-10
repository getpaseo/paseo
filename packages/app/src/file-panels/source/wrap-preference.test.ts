import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  defaultWrapLinesForFile,
  loadSourceWrapLinesFromStorage,
  saveSourceWrapLines,
  SOURCE_WRAP_LINES_QUERY_KEY,
  SOURCE_WRAP_LINES_STORAGE_KEY,
  type KeyValueStorage,
} from "./wrap-preference";

function createMemoryStorage(initial: Record<string, string> = {}): KeyValueStorage {
  const map = new Map(Object.entries(initial));
  return {
    async getItem(key) {
      return map.get(key) ?? null;
    },
    async setItem(key, value) {
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
  };
}

describe("source wrap-lines preference", () => {
  it("defaults Markdown to wrapped and code files to horizontal scroll", () => {
    expect(defaultWrapLinesForFile("README.md")).toBe(true);
    expect(defaultWrapLinesForFile("docs/guide.MARKDOWN")).toBe(true);
    expect(defaultWrapLinesForFile("flake.lock")).toBe(false);
    expect(defaultWrapLinesForFile("src/index.ts")).toBe(false);
  });

  it("returns null when unset or invalid so file-type defaults apply", async () => {
    const emptyStorage = createMemoryStorage();
    await expect(loadSourceWrapLinesFromStorage(emptyStorage)).resolves.toBeNull();

    const invalidStorage = createMemoryStorage({ [SOURCE_WRAP_LINES_STORAGE_KEY]: '"not-a-bool"' });
    await expect(loadSourceWrapLinesFromStorage(invalidStorage)).resolves.toBeNull();
  });

  it("reads persisted boolean values", async () => {
    const enabledStorage = createMemoryStorage({ [SOURCE_WRAP_LINES_STORAGE_KEY]: "true" });
    await expect(loadSourceWrapLinesFromStorage(enabledStorage)).resolves.toBe(true);

    const disabledStorage = createMemoryStorage({ [SOURCE_WRAP_LINES_STORAGE_KEY]: "false" });
    await expect(loadSourceWrapLinesFromStorage(disabledStorage)).resolves.toBe(false);
  });

  it("saves updates to both query cache and storage", async () => {
    const queryClient = new QueryClient();
    const storage = createMemoryStorage();

    await saveSourceWrapLines({ queryClient, wrapLines: true, storage });

    expect(queryClient.getQueryData(SOURCE_WRAP_LINES_QUERY_KEY)).toBe(true);
    await expect(storage.getItem(SOURCE_WRAP_LINES_STORAGE_KEY)).resolves.toBe("true");
  });
});
