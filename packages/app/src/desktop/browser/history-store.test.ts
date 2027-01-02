import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import {
  createBrowserHistoryClient,
  isRecordableBrowserHistoryUrl,
  nextHighlightedSuggestionIndex,
  type BrowserHistoryBridgePort,
} from "./history-store";
import type {
  BrowserBookmarkEntry,
  BrowserHistoryEntry,
  BrowserHistoryRecordInput,
} from "@/desktop/host";

function createFakeBridge() {
  const calls: Array<{ method: string; input: unknown }> = [];
  const history = new Map<string, BrowserHistoryEntry[]>();
  const bookmarks = new Map<string, BrowserBookmarkEntry[]>();
  const bridge: BrowserHistoryBridgePort = {
    recordHistory: async (input: BrowserHistoryRecordInput) => {
      calls.push({ method: "recordHistory", input });
      const entry: BrowserHistoryEntry = {
        profileSlug: input.profileSlug,
        url: input.url,
        title: input.title ?? "",
        visitedAt: input.visitedAt ?? "2026-12-27T10:00:00.000Z",
      };
      history.set(input.profileSlug, [entry, ...(history.get(input.profileSlug) ?? [])]);
      return { ok: true, entry } as const;
    },
    updateHistoryTitle: async (input) => {
      calls.push({ method: "updateHistoryTitle", input });
      return { ok: true, entry: null } as const;
    },
    searchHistory: async (input) => {
      calls.push({ method: "searchHistory", input });
      return (history.get(input.profileSlug) ?? []).filter((entry) =>
        entry.url.toLowerCase().includes(input.query.toLowerCase()),
      );
    },
    listBookmarks: async (input) => {
      calls.push({ method: "listBookmarks", input });
      return bookmarks.get(input.profileSlug) ?? [];
    },
    addBookmark: async (input) => {
      calls.push({ method: "addBookmark", input });
      const bookmark: BrowserBookmarkEntry = {
        profileSlug: input.profileSlug,
        url: input.url,
        title: input.title ?? "",
        createdAt: input.createdAt ?? "2026-12-27T10:00:00.000Z",
      };
      bookmarks.set(input.profileSlug, [bookmark]);
      return { ok: true, bookmark } as const;
    },
    removeBookmark: async (input) => {
      calls.push({ method: "removeBookmark", input });
      bookmarks.set(
        input.profileSlug,
        (bookmarks.get(input.profileSlug) ?? []).filter((row) => row.url !== input.url),
      );
      return { ok: true } as const;
    },
    clearHistory: async (input) => {
      calls.push({ method: "clearHistory", input });
      history.set(input.profileSlug, []);
      return { ok: true } as const;
    },
  };
  return { bridge, calls, history, bookmarks };
}

test("thin client forwards profile-scoped calls to the bridge unchanged", async () => {
  const { bridge, calls } = createFakeBridge();
  const client = createBrowserHistoryClient(bridge);

  await client.recordHistory({
    profileSlug: "work",
    url: "https://example.com/a",
    title: "A",
    visitedAt: "2026-12-27T10:00:00.000Z",
  });
  const found = await client.searchHistory({ profileSlug: "work", query: "example" });
  const foundElsewhere = await client.searchHistory({ profileSlug: "default", query: "example" });
  await client.addBookmark({
    profileSlug: "work",
    url: "https://example.com/a",
    title: "A",
    createdAt: "2026-12-27T10:00:00.000Z",
  });
  const listed = await client.listBookmarks({ profileSlug: "work" });
  await client.removeBookmark({ profileSlug: "work", url: "https://example.com/a" });
  await client.clearHistory({ profileSlug: "work" });

  expect(found.map((entry) => entry.url)).toEqual(["https://example.com/a"]);
  expect(foundElsewhere).toEqual([]);
  expect(listed.map((entry) => entry.url)).toEqual(["https://example.com/a"]);
  expect(calls).toEqual([
    {
      method: "recordHistory",
      input: {
        profileSlug: "work",
        url: "https://example.com/a",
        title: "A",
        visitedAt: "2026-12-27T10:00:00.000Z",
      },
    },
    { method: "searchHistory", input: { profileSlug: "work", query: "example", limit: 8 } },
    { method: "searchHistory", input: { profileSlug: "default", query: "example", limit: 8 } },
    {
      method: "addBookmark",
      input: {
        profileSlug: "work",
        url: "https://example.com/a",
        title: "A",
        createdAt: "2026-12-27T10:00:00.000Z",
      },
    },
    { method: "listBookmarks", input: { profileSlug: "work" } },
    {
      method: "removeBookmark",
      input: { profileSlug: "work", url: "https://example.com/a" },
    },
    { method: "clearHistory", input: { profileSlug: "work" } },
  ]);
});

test("client throws a visible error when the desktop bridge is unavailable", async () => {
  const client = createBrowserHistoryClient({});
  await expect(client.searchHistory({ profileSlug: "default", query: "x" })).rejects.toThrow(
    "Browser history bridge is unavailable",
  );
  await expect(client.clearHistory({ profileSlug: "default" })).rejects.toThrow(
    "Browser history bridge is unavailable",
  );
});

test("only http(s) urls are recordable history entries", () => {
  expect(isRecordableBrowserHistoryUrl("https://example.com/page")).toBe(true);
  expect(isRecordableBrowserHistoryUrl("http://localhost:3000/")).toBe(true);
  expect(isRecordableBrowserHistoryUrl("about:blank")).toBe(false);
  expect(isRecordableBrowserHistoryUrl("paseo://app/settings")).toBe(false);
  expect(isRecordableBrowserHistoryUrl("data:text/html,<h1>x</h1>")).toBe(false);
  expect(isRecordableBrowserHistoryUrl("")).toBe(false);
});

test("client drives the real desktop store through a bridge adapter (not a fake)", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "history-client-"));
  try {
    const specifier = new URL(
      "../../../../desktop/src/features/browser-history.ts",
      import.meta.url,
    ).href;
    const mod = (await import(/* @vite-ignore */ specifier)) as {
      createBrowserHistoryStore: (userData: string) => {
        record: (input: unknown) => Promise<unknown>;
        search: (input: unknown) => Promise<never[]>;
        listBookmarks: (input: unknown) => Promise<never[]>;
        addBookmark: (input: unknown) => Promise<unknown>;
        removeBookmark: (input: unknown) => Promise<unknown>;
        clearHistory: (input: unknown) => Promise<unknown>;
      };
    };
    const store = mod.createBrowserHistoryStore(directory);
    const client = createBrowserHistoryClient({
      recordHistory: (input) => store.record(input) as never,
      searchHistory: (input) => store.search(input) as never,
      listBookmarks: (input) => store.listBookmarks(input) as never,
      addBookmark: (input) => store.addBookmark(input) as never,
      removeBookmark: (input) => store.removeBookmark(input) as never,
      clearHistory: (input) => store.clearHistory(input) as never,
    });

    await client.recordHistory({
      profileSlug: "work",
      url: "https://example.com/real",
      title: "Real",
      visitedAt: "2026-12-27T10:00:00.000Z",
    });
    expect(
      (await client.searchHistory({ profileSlug: "work", query: "real" })).map(
        (entry) => entry.url,
      ),
    ).toEqual(["https://example.com/real"]);
    expect(await client.searchHistory({ profileSlug: "default", query: "real" })).toEqual([]);

    await client.addBookmark({
      profileSlug: "work",
      url: "https://example.com/real",
      title: "Real",
      createdAt: "2026-12-27T10:00:00.000Z",
    });
    expect(await client.listBookmarks({ profileSlug: "default" })).toEqual([]);
    expect((await client.listBookmarks({ profileSlug: "work" })).map((entry) => entry.url)).toEqual(
      ["https://example.com/real"],
    );

    expect(await client.clearHistory({ profileSlug: "work" })).toEqual({ ok: true });
    expect(await client.searchHistory({ profileSlug: "work", query: "real" })).toEqual([]);
    expect((await client.listBookmarks({ profileSlug: "work" })).map((entry) => entry.url)).toEqual(
      ["https://example.com/real"],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("suggestion highlight moves deterministically and clamps at the ends", () => {
  expect(nextHighlightedSuggestionIndex(-1, "down", 3)).toBe(0);
  expect(nextHighlightedSuggestionIndex(0, "down", 3)).toBe(1);
  expect(nextHighlightedSuggestionIndex(2, "down", 3)).toBe(2);
  expect(nextHighlightedSuggestionIndex(2, "up", 3)).toBe(1);
  expect(nextHighlightedSuggestionIndex(0, "up", 3)).toBe(-1);
  expect(nextHighlightedSuggestionIndex(-1, "up", 3)).toBe(-1);
  expect(nextHighlightedSuggestionIndex(-1, "down", 0)).toBe(-1);
});
